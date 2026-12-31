/**
 * 主进程已授权项目缓存与项目工作区 IPC 控制器。
 *
 * 主进程仅维护已授权项目的只读目录快照供系统动作（如在文件管理器中定位）与拖入文件校验使用；
 * 真实文件读写与 Git 状态全部委托给后台 Runtime，窗口退出时由 `dispose()` 移除全部 IPC 处理器。
 */

import { realpath as fsRealpath } from 'node:fs'
import { lstat, stat } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { PROJECT_OPERATIONS, type DesktopProject } from '../../runtime/workspace/project-service.ts'
import { DESKTOP_FILE_REFERENCE_CHANNELS } from '../../shared/file-references.ts'
import { isGitAiOperation } from '../../shared/git-ai-validation.ts'
import { MAX_PROJECT_PATHS, type DesktopDroppedDirectoriesResult } from '../../shared/projects.ts'
import { asRecord } from '../../shared/validation.ts'
import { createGitAiController } from '../runtime/git-ai-controller.ts'

const realpath = promisify(fsRealpath.native)
const MAX_DROPPED_DIRECTORY_CANDIDATES = 64

/** 项目工作区 IPC 通道名。 */
export const PROJECT_CHANNELS = Object.freeze({
  list: 'dsh-desktop:project:list',
  call: 'dsh-desktop:project:call',
  resolveDroppedDirectories: 'dsh-desktop:project:resolve-dropped-directories',
})

/** 安装项目工作区 IPC 控制器的输入依赖。 */
export interface ProjectIpcControllerOptions {
  readonly window: BrowserWindow
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly runtimeCall: (endpoint: string, args: Record<string, unknown>) => Promise<unknown>
  readonly extraRoots?: () => readonly string[]
}

/** 已安装的项目工作区 IPC 控制器实例。 */
export interface ProjectIpcController {
  getProjects(): readonly DesktopProject[]
  resolveProjectDirectory(id: unknown): string
  syncFromWorkspaceBaseline(value: unknown): Promise<void>
  syncFromManagedProjects(value: unknown): Promise<void>
  syncFromSessionsList(value: unknown): Promise<void>
  clearCache(): void
  dispose(): void
}

function extractSessionSyncItems(
  projectSessions: unknown,
): Array<{ cwd?: string; updatedAt?: number }> {
  const baseline = asRecord(projectSessions)
  if (!Array.isArray(baseline?.items)) return []
  return baseline.items.map(raw => {
    const item = asRecord(raw)
    const entry: { cwd?: string; updatedAt?: number } = {}
    if (typeof item?.cwd === 'string') entry.cwd = item.cwd
    if (typeof item?.updatedAt === 'number') entry.updatedAt = item.updatedAt
    return entry
  })
}

async function resolveRevealTargetPath(
  projectRoot: string,
  relativePath: unknown,
): Promise<string> {
  if (relativePath === undefined || relativePath === '') return realpath(projectRoot)
  if (
    typeof relativePath !== 'string' ||
    relativePath.includes('\0') ||
    /^[A-Za-z]:/u.test(relativePath) ||
    isAbsolute(relativePath)
  ) {
    throw new Error('目标文件路径无效')
  }
  const normalizedSegments = relativePath.replaceAll('\\', '/').split('/').filter(Boolean)
  if (normalizedSegments.some(segment => segment === '.' || segment === '..')) {
    throw new Error('目标路径不能越过项目目录边界')
  }
  const realRoot = await realpath(projectRoot)
  const candidate = resolve(realRoot, ...normalizedSegments)
  const meta = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error('目标文件或目录已不存在')
    throw error
  })
  if (meta.isSymbolicLink()) {
    throw new Error('为避免越过项目边界，暂不支持在文件管理器中定位符号链接')
  }
  const realTarget = await realpath(candidate)
  const comparableRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot
  const comparableTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget
  const rootPrefix = comparableRoot.endsWith(sep) ? comparableRoot : `${comparableRoot}${sep}`
  if (comparableTarget !== comparableRoot && !comparableTarget.startsWith(rootPrefix)) {
    throw new Error('目标路径超出了已授权项目目录')
  }
  return realTarget
}

async function resolveTrashTargetPath(
  projectRoot: string,
  relativePath: unknown,
): Promise<{ readonly relativePath: string; readonly absolutePath: string }> {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    throw new Error('必须指定要移入回收站的项目内文件或目录')
  }
  const normalized = relativePath.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  const segments = normalized.split('/')
  if (segments.some(segment => segment.toLowerCase() === '.git')) {
    throw new Error('不支持删除 .git 目录及其内容')
  }
  const targetPath = await resolveRevealTargetPath(projectRoot, normalized)
  const realRoot = await realpath(projectRoot)
  if (
    process.platform === 'win32'
      ? targetPath.toLowerCase() === realRoot.toLowerCase()
      : targetPath === realRoot
  ) {
    throw new Error('不能删除项目根目录本身')
  }
  return { relativePath: normalized, absolutePath: targetPath }
}

async function executeProjectOperation(options: {
  readonly operation: unknown
  readonly payload: unknown
  readonly resolveProjectDirectory: (id: unknown) => string
  readonly callGitAi: ReturnType<typeof createGitAiController>
  readonly runtimeCall: ProjectIpcControllerOptions['runtimeCall']
}): Promise<unknown> {
  const { operation, payload, resolveProjectDirectory, callGitAi, runtimeCall } = options
  try {
    const request = asRecord(payload)
    if (!request || typeof request.projectId !== 'string') throw new Error('项目操作参数无效')
    if (operation !== 'gitAiRelease' && operation !== 'gitAiCancel') {
      resolveProjectDirectory(request.projectId)
    }
    if (
      typeof operation !== 'string' ||
      !(PROJECT_OPERATIONS as readonly string[]).includes(operation)
    ) {
      throw new Error('不支持的项目操作')
    }
    if (operation === 'revealInFinder') {
      const rootDirectory = resolveProjectDirectory(request.projectId)
      const targetPath = await resolveRevealTargetPath(rootDirectory, request.relativePath)
      shell.showItemInFolder(targetPath)
      return { revealed: true }
    }
    if (operation === 'trashPath') {
      const rootDirectory = resolveProjectDirectory(request.projectId)
      const target = await resolveTrashTargetPath(rootDirectory, request.relativePath)
      await shell.trashItem(target.absolutePath)
      return { relativePath: target.relativePath, trashed: true }
    }
    const { projectId, ...argumentsOnly } = request
    if (isGitAiOperation(operation)) return await callGitAi(projectId, operation, argumentsOnly)
    return await runtimeCall('mydshWorkspace/call', {
      projectId,
      operation,
      payload: argumentsOnly,
    })
  } catch (error) {
    if (!isGitAiOperation(operation)) console.warn('项目桌面操作失败：', error)
    throw new Error(error instanceof Error ? error.message : '项目桌面操作失败', { cause: error })
  }
}

function extractWorkspaceBaselineRoots(value: unknown): string[] | null {
  const baseline = asRecord(value)
  if (!Array.isArray(baseline?.items)) return null
  return baseline.items
    .map(asRecord)
    .flatMap(item => (typeof item?.path === 'string' ? [item.path] : []))
}

function extractManagedProjectRoots(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  return value.flatMap(raw => {
    const item = asRecord(raw)
    if (!Array.isArray(item?.paths)) return []
    return item.paths.filter((path): path is string => typeof path === 'string')
  })
}

async function resolveDroppedFilesRequest(
  runtimeCall: ProjectIpcControllerOptions['runtimeCall'],
  request: unknown,
): Promise<unknown> {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    throw new Error('拖入文件引用请求无效')
  }
  const value = request as Record<string, unknown>
  return runtimeCall('mydshWorkspace/resolveDroppedFiles', {
    projectId: value.projectId,
    paths: value.absolutePaths,
  })
}

async function resolveSingleDroppedDirectory(candidate: unknown): Promise<string | null> {
  if (
    typeof candidate !== 'string' ||
    candidate.trim() === '' ||
    candidate.length > 4_096 ||
    candidate.includes('\0') ||
    !isAbsolute(candidate)
  ) {
    return null
  }
  try {
    const canonical = await realpath(candidate)
    return (await stat(canonical)).isDirectory() ? canonical : null
  } catch {
    return null
  }
}

/** 校验并提取拖入本机路径中的有效目录，过滤普通文件、无效路径与重复项。 */
export async function resolveDroppedDirectoriesRequest(
  request: unknown,
): Promise<DesktopDroppedDirectoriesResult> {
  const value = asRecord(request)
  if (!value || !Array.isArray(value.absolutePaths)) {
    throw new Error('拖入目录解析请求无效')
  }
  const bounded = value.absolutePaths.slice(0, MAX_DROPPED_DIRECTORY_CANDIDATES)
  const resolved = await Promise.all(bounded.map(resolveSingleDroppedDirectory))
  const seen = new Set<string>()
  const directories: string[] = []
  let skippedCount = Math.max(0, value.absolutePaths.length - bounded.length)
  for (const canonical of resolved) {
    if (canonical === null) {
      skippedCount += 1
      continue
    }
    const key =
      process.platform === 'win32' || process.platform === 'darwin'
        ? canonical.toLowerCase()
        : canonical
    if (seen.has(key)) continue
    if (directories.length >= MAX_PROJECT_PATHS) {
      skippedCount += 1
      continue
    }
    seen.add(key)
    directories.push(canonical)
  }
  return { directories, skippedCount }
}

function registerProjectIpcHandlers(params: {
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly getProjects: () => readonly DesktopProject[]
  readonly resolveProjectDirectory: (id: unknown) => string
  readonly callGitAi: ReturnType<typeof createGitAiController>
  readonly runtimeCall: ProjectIpcControllerOptions['runtimeCall']
}): void {
  const { assertSender, getProjects, resolveProjectDirectory, callGitAi, runtimeCall } = params
  ipcMain.handle(PROJECT_CHANNELS.list, event => {
    assertSender(event)
    return getProjects()
  })
  ipcMain.handle(PROJECT_CHANNELS.call, async (event, operation: unknown, payload: unknown) => {
    assertSender(event)
    return executeProjectOperation({
      operation,
      payload,
      resolveProjectDirectory,
      callGitAi,
      runtimeCall,
    })
  })
  ipcMain.handle(PROJECT_CHANNELS.resolveDroppedDirectories, async (event, request: unknown) => {
    assertSender(event)
    return resolveDroppedDirectoriesRequest(request)
  })
  ipcMain.handle(
    DESKTOP_FILE_REFERENCE_CHANNELS.resolveDroppedFiles,
    async (event, request: unknown) => {
      assertSender(event)
      return resolveDroppedFilesRequest(runtimeCall, request)
    },
  )
}

/** 安装项目目录缓存与工作区 IPC 处理器。 */
export function installProjectIpcController(
  options: ProjectIpcControllerOptions,
): ProjectIpcController {
  const { window, assertSender, runtimeCall } = options
  let projects: readonly DesktopProject[] = []
  let projectSessions: unknown = { items: [] }
  let projectRoots: string[] = []
  let managedProjectRoots: string[] = []
  let syncGeneration = 0

  const resolveProjectDirectory = (id: unknown): string => {
    const project = projects.find(item => item.id === id)
    if (!project) throw new Error('项目不存在或尚未取得访问授权')
    return project.cwd
  }

  const synchronizeProjects = async (): Promise<void> => {
    const generation = ++syncGeneration
    const mergedRoots = [
      ...new Set([...projectRoots, ...managedProjectRoots, ...(options.extraRoots?.() ?? [])]),
    ]
    const next = (await runtimeCall('mydshWorkspace/sync', {
      sessions: { items: extractSessionSyncItems(projectSessions) },
      roots: mergedRoots,
    })) as DesktopProject[]
    if (generation !== syncGeneration) return
    projects = next
  }

  const callGitAi = createGitAiController({
    window,
    call: (projectId, operation, payload) =>
      runtimeCall('mydshWorkspace/call', { projectId, operation, payload }),
  })

  registerProjectIpcHandlers({
    assertSender,
    getProjects: () => projects,
    resolveProjectDirectory,
    callGitAi,
    runtimeCall,
  })

  return {
    getProjects: () => projects,
    resolveProjectDirectory,
    async syncFromWorkspaceBaseline(value: unknown) {
      const next = extractWorkspaceBaselineRoots(value)
      if (next !== null) projectRoots = next
      await synchronizeProjects()
    },
    async syncFromManagedProjects(value: unknown) {
      const next = extractManagedProjectRoots(value)
      if (next !== null) managedProjectRoots = next
      await synchronizeProjects()
    },
    async syncFromSessionsList(value: unknown) {
      projectSessions = value
      await synchronizeProjects()
    },
    clearCache() {
      syncGeneration += 1
      projects = []
      projectSessions = { items: [] }
      projectRoots = []
      managedProjectRoots = []
    },
    dispose() {
      ipcMain.removeHandler(PROJECT_CHANNELS.list)
      ipcMain.removeHandler(PROJECT_CHANNELS.call)
      ipcMain.removeHandler(PROJECT_CHANNELS.resolveDroppedDirectories)
      ipcMain.removeHandler(DESKTOP_FILE_REFERENCE_CHANNELS.resolveDroppedFiles)
    },
  }
}
