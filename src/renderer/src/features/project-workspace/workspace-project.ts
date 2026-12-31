/**
 * 文件工作区纯函数与文档状态契约：运行在 renderer。
 * 统一解析当前项目归属（对齐 WorkspaceStore.selectedProject）、路径祖先计算、行尾检测与脏文档判定，
 * 不持有副作用资源或跨进程句柄。
 */
import {
  sessionsForProject,
  UNGROUPED_PROJECT_ID,
  WORK_PROJECT_ID,
  type ProjectSummary,
} from '../../domain/project.ts'
import type { SessionSummary } from '../../domain/session.ts'
import type { OutlineItem, ProjectFile, ProjectFileWriteResult } from './project-types.ts'

/** 一次性代码行跳转指令；通过递增 token 避免光标移动回流触发重复跳转。 */
export interface FileNavigationTarget {
  readonly line: number
  readonly token: number
}

/** 单个已打开文件标签的内存文档状态。 */
export interface FileDocument {
  selectedFile: ProjectFile
  fileDraft: string | null
  fileSaving: boolean
  fileConflict: Extract<ProjectFileWriteResult, { status: 'conflict' }> | null
  externalStatus: 'ok' | 'deleted'
  externalSyncToken: number
  autoSavePausedDraft: string | null
  outlineItems: readonly OutlineItem[]
  cursorLine: number | null
  navigationTarget: FileNavigationTarget | null
}

/** 项目归属推导所需的最小工作台快照切片。 */
export interface WorkspaceProjectSnapshot {
  readonly selectedProjectId: string | null
  readonly selectedSessionId: string | null
  readonly fileModeWorkExplicit?: boolean | undefined
  readonly lastCodeProjectId?: string | null | undefined
  readonly newSessionProjectId?: string | null
  readonly activeView?: string
  readonly navigationView?: string
  readonly activeAcpProjectId?: string | null
  readonly projects: readonly ProjectSummary[]
  readonly workProject?: ProjectSummary | null
  readonly sessions: readonly SessionSummary[]
}

function resolveFallbackCodeProject(
  snapshot: WorkspaceProjectSnapshot,
): ProjectSummary | undefined {
  if (snapshot.lastCodeProjectId) {
    const remembered = snapshot.projects.find(project => project.id === snapshot.lastCodeProjectId)
    if (remembered !== undefined) return remembered
  }
  return snapshot.projects.find(project => project.id !== UNGROUPED_PROJECT_ID)
}

/**
 * 解析文件工作区对应的项目摘要：
 * 未在文件模式显式点选 Work 时，绝不把 `project:work` 暴露给文件工作区，统一回落到最近代码项目或空项目态。
 */
export function resolveWorkspaceProject(
  snapshot: WorkspaceProjectSnapshot,
): ProjectSummary | undefined {
  const allowWork = snapshot.fileModeWorkExplicit === true
  if (snapshot.selectedProjectId === WORK_PROJECT_ID) {
    return allowWork ? (snapshot.workProject ?? undefined) : resolveFallbackCodeProject(snapshot)
  }
  if (snapshot.selectedProjectId !== null) {
    return snapshot.projects.find(project => project.id === snapshot.selectedProjectId)
  }
  if (snapshot.activeView === 'acp' && snapshot.activeAcpProjectId) {
    const acpOwner = snapshot.projects.find(project => project.id === snapshot.activeAcpProjectId)
    if (acpOwner !== undefined) return acpOwner
  }
  const session = snapshot.sessions.find(item => item.sessionId === snapshot.selectedSessionId)
  if (session === undefined) {
    const draftProjectId = snapshot.newSessionProjectId ?? null
    if (draftProjectId === null) return undefined
    if (draftProjectId === snapshot.workProject?.id) {
      return allowWork ? (snapshot.workProject ?? undefined) : resolveFallbackCodeProject(snapshot)
    }
    return snapshot.projects.find(project => project.id === draftProjectId)
  }
  if (snapshot.workProject && sessionsForProject([session], snapshot.workProject).length > 0) {
    return allowWork ? snapshot.workProject : resolveFallbackCodeProject(snapshot)
  }
  const owner = snapshot.projects.find(
    project =>
      project.id !== UNGROUPED_PROJECT_ID && sessionsForProject([session], project).length > 0,
  )
  if (owner !== undefined) return owner
  return session.cwd === undefined
    ? undefined
    : snapshot.projects.find(project => project.cwd === session.cwd)
}

/** 解析指定会话所属的项目标识；无法归属到具体工作区时返回 null。 */
export function resolveSessionProjectId(
  snapshot: Pick<WorkspaceProjectSnapshot, 'projects' | 'workProject' | 'sessions'>,
  sessionId: string,
): string | null {
  const session = snapshot.sessions.find(item => item.sessionId === sessionId)
  if (session === undefined) return null
  if (snapshot.workProject && sessionsForProject([session], snapshot.workProject).length > 0) {
    return snapshot.workProject.id
  }
  const owner = snapshot.projects.find(
    project =>
      project.id !== UNGROUPED_PROJECT_ID && sessionsForProject([session], project).length > 0,
  )
  if (owner !== undefined) return owner.id
  if (session.cwd === undefined) return null
  return snapshot.projects.find(project => project.cwd === session.cwd)?.id ?? null
}

/** 返回项目内相对路径的父目录（根目录文件返回空字符串）。 */
export function parentDirectory(relativePath: string): string {
  const separator = relativePath.lastIndexOf('/')
  return separator < 0 ? '' : relativePath.slice(0, separator)
}

/** 返回从项目根目录到目标目录的完整祖先目录列表。 */
export function directoryAncestors(relativePath: string): string[] {
  if (relativePath === '') return ['']
  const segments = relativePath.split('/').filter(Boolean)
  return ['', ...segments.map((_segment, index) => segments.slice(0, index + 1).join('/'))]
}

/** 判断指定文档是否存在尚未落盘的文本修改。 */
export function isDocumentDirty(doc: FileDocument | undefined): boolean {
  if (doc === undefined || doc.selectedFile.kind !== 'text') return false
  return doc.fileDraft !== null && doc.fileDraft !== doc.selectedFile.content
}

/** 检测文本文件的行尾分隔符，保真保留 CRLF 文件而不误转为 LF。 */
export function detectLineSeparator(content: string): '\r\n' | '\n' {
  return /\r\n/u.test(content) ? '\r\n' : '\n'
}

/** 判断读取或写入错误是否表明目标文件/目录已从磁盘被外部删除。 */
export function isMissingFileError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error)
  return /ENOENT|ENOTDIR|不存在|已从磁盘删除|已被外部删除|no such file/iu.test(text)
}

/** 创建新打开文件的初始内存文档快照。 */
export function createFileDocument(
  file: ProjectFile,
  navigationTarget: FileNavigationTarget | null,
): FileDocument {
  return {
    selectedFile: file,
    fileDraft: file.kind === 'text' ? file.content : null,
    fileSaving: false,
    fileConflict: null,
    externalStatus: 'ok',
    externalSyncToken: 0,
    autoSavePausedDraft: null,
    outlineItems: [],
    cursorLine: navigationTarget?.line ?? null,
    navigationTarget,
  }
}
