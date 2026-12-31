/**
 * 项目受限操作统一分发入口：运行在后台 Runtime 进程。
 * 聚合项目访问注册表、目录与文件读写、受控增改、符号检索、索引搜索与 Git 读写子模块，
 * 在边界处统一校验操作白名单、参数体积与字段允许列表后再委派具体实现；本身不持有持久资源。
 */
import { isRecord, type UnknownRecord } from '../../shared/validation.ts'
import type { ProjectCallResult } from './contracts.ts'
import {
  ProjectAccessRegistry,
  PROJECT_OPERATIONS,
  validateProjectOperation,
  type DesktopProject,
  type ProjectOperation,
  type ProjectRecord,
} from './project-access.ts'
import {
  createProjectDirectory,
  createProjectFile,
  renameProjectPath,
} from './project-file-mutations.ts'
import {
  listProjectDirectory,
  readProjectFile,
  writeProjectFile,
  type ProjectDirectoryEntry,
  type ProjectFile,
  type ProjectFileWriteResult,
  type ProjectImageFile,
  type ProjectTextFile,
} from './project-files.ts'
import {
  createProjectGitCommit,
  readProjectGitCommit,
  readProjectGitCommitFileDiff,
  readProjectGitDiff,
  readProjectGitGraph,
  readProjectGitSummary,
  stageProjectGitChanges,
  unstageProjectGitChanges,
} from './project-git-ops.ts'
import type {
  GitChangedFile,
  GitCommitDetail,
  GitCommitFileDiff,
  GitGraphCommit,
  GitProjectSummary,
} from './project-git-parsers.ts'
import { findProjectSymbolDefinitions } from './project-symbol-search.ts'
import type { WorkspaceIndexService } from './workspace-index-service.ts'

export { PROJECT_OPERATIONS, ProjectAccessRegistry }
export type {
  DesktopProject,
  GitChangedFile,
  GitCommitDetail,
  GitCommitFileDiff,
  GitGraphCommit,
  GitProjectSummary,
  ProjectDirectoryEntry,
  ProjectFile,
  ProjectFileWriteResult,
  ProjectImageFile,
  ProjectOperation,
  ProjectTextFile,
}

const MAX_CALL_PAYLOAD_CHARS = 64 * 1024
const WRITE_FILE_ALLOWED_KEYS = new Set([
  'projectId',
  'relativePath',
  'content',
  'expectedRevision',
  'overwriteRevision',
])

interface ProjectServiceActions {
  readonly revealInFileManager?: (absolutePath: string) => void | Promise<void>
  readonly workspaceIndex?: WorkspaceIndexService
}

function validatePayloadEnvelope(
  operation: ProjectOperation,
  payloadInput: unknown,
): UnknownRecord {
  if (!isRecord(payloadInput)) throw new Error('项目操作参数必须是对象')
  if (operation === 'writeFile') {
    for (const key of Object.keys(payloadInput)) {
      if (!WRITE_FILE_ALLOWED_KEYS.has(key)) throw new Error('文件保存请求包含不支持的字段')
    }
  }
  const serialized = JSON.stringify(
    operation === 'writeFile' ? { ...payloadInput, content: undefined } : payloadInput,
  )
  if (serialized.length > MAX_CALL_PAYLOAD_CHARS) throw new Error('项目操作参数超过大小上限')
  return payloadInput
}

async function dispatchFileOrIndexOperation(
  operation: ProjectOperation,
  project: ProjectRecord,
  payload: UnknownRecord,
  actions: ProjectServiceActions,
): Promise<ProjectCallResult | undefined> {
  switch (operation) {
    case 'listDirectory':
      return listProjectDirectory(project, payload.relativePath ?? '')
    case 'readFile': {
      if (payload.trackRecent !== undefined && typeof payload.trackRecent !== 'boolean') {
        throw new Error('最近文件记录标记无效')
      }
      const file = await readProjectFile(project, payload.relativePath)
      if (payload.trackRecent === true) {
        actions.workspaceIndex?.recordAccess(project.id, file.relativePath)
      }
      return file
    }
    case 'writeFile':
      return writeProjectFile(project, payload)
    case 'createFile': {
      const created = await createProjectFile(
        project.realCwd,
        payload.relativePath,
        payload.content,
      )
      actions.workspaceIndex?.markStale(project.id)
      return created
    }
    case 'createDirectory': {
      const created = await createProjectDirectory(project.realCwd, payload.relativePath)
      actions.workspaceIndex?.markStale(project.id)
      return created
    }
    case 'renamePath': {
      const renamed = await renameProjectPath(
        project.realCwd,
        payload.relativePath,
        payload.targetRelativePath,
      )
      actions.workspaceIndex?.markStale(project.id)
      return renamed
    }
    case 'trashPath':
      throw new Error('删除操作需通过主进程回收站能力执行')
    case 'findSymbolDefinitions':
      if (actions.workspaceIndex === undefined) throw new Error('项目符号检索服务尚未初始化')
      return findProjectSymbolDefinitions(
        actions.workspaceIndex.ripgrepExecutable,
        project.realCwd,
        payload.symbol,
        payload.currentRelativePath,
      )
    case 'buildFileIndex': {
      if (actions.workspaceIndex === undefined) throw new Error('当前运行环境不支持项目文件索引')
      if (payload.force !== undefined && typeof payload.force !== 'boolean') {
        throw new Error('文件索引刷新标记无效')
      }
      return actions.workspaceIndex.build(project.id, project.realCwd, payload.force === true)
    }
    case 'queryFiles':
      if (actions.workspaceIndex === undefined) throw new Error('当前运行环境不支持项目文件索引')
      return actions.workspaceIndex.query(project.id, project.realCwd, payload.query)
    case 'searchContent':
      if (actions.workspaceIndex === undefined) throw new Error('当前运行环境不支持项目内容搜索')
      return actions.workspaceIndex.searchContent(
        project.id,
        project.realCwd,
        payload.query,
        payload.caseSensitive,
      )
    case 'cancelContentSearch':
      if (actions.workspaceIndex === undefined) throw new Error('当前运行环境不支持项目内容搜索')
      actions.workspaceIndex.cancelContentSearch()
      return null
    default:
      return undefined
  }
}

async function dispatchGitOrSystemOperation(
  operation: ProjectOperation,
  project: ProjectRecord,
  payload: UnknownRecord,
  actions: ProjectServiceActions,
): Promise<ProjectCallResult> {
  switch (operation) {
    case 'gitAiAnalyze':
    case 'gitAiCancel':
    case 'gitAiRelease':
    case 'gitAiDiff':
    case 'gitAiValidate':
    case 'gitAiExecute':
      throw new Error('AI 提交必须经由运行时工作区服务调用')
    case 'gitBranches':
    case 'gitReview':
      throw new Error('Git 审阅必须经由运行时工作区服务调用')
    case 'gitSummary':
      return readProjectGitSummary(project)
    case 'gitDiff':
      return readProjectGitDiff(project, payload)
    case 'gitGraph':
      return readProjectGitGraph(project)
    case 'gitCommit':
      return readProjectGitCommit(project, payload)
    case 'gitCommitFileDiff':
      return readProjectGitCommitFileDiff(project, payload)
    case 'gitStage':
      return stageProjectGitChanges(project, payload)
    case 'gitUnstage':
      return unstageProjectGitChanges(project, payload)
    case 'gitCreateCommit':
      return createProjectGitCommit(project, payload)
    case 'revealInFinder':
      if (actions.revealInFileManager === undefined) {
        throw new Error('当前运行环境不支持在 Finder 中显示项目')
      }
      await actions.revealInFileManager(project.realCwd)
      return { revealed: true }
    default:
      throw new Error('不支持的项目操作')
  }
}

/**
 * 校验并执行单次受限项目操作。
 * 强制核对操作名白名单、载荷体积（`writeFile` 排除正文后限 64 KiB）与项目授权边界。
 * @throws 操作不受支持、参数越界、项目未授权或底层文件/Git 校验失败时抛出中文错误。
 */
export async function callProjectService(
  registry: ProjectAccessRegistry,
  operationInput: unknown,
  payloadInput: unknown,
  actions: ProjectServiceActions = {},
): Promise<ProjectCallResult> {
  const operation = validateProjectOperation(operationInput)
  const payload = validatePayloadEnvelope(operation, payloadInput)
  const project = registry.require(payload.projectId)
  const fileOrIndexResult = await dispatchFileOrIndexOperation(operation, project, payload, actions)
  if (fileOrIndexResult !== undefined) return fileOrIndexResult
  return dispatchGitOrSystemOperation(operation, project, payload, actions)
}
