/**
 * 文件工作区状态持久化与 IPC 控制器：运行在 Electron 主进程，按项目保存固定标签、预览文件、
 * 展开目录及文件树滚动位置，拒绝越界路径并采用队列化临时文件原子落盘。
 * 控制器拥有读取与保存两个主进程 IPC 处理器，由 `dispose()` 统一卸载。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { renameWithRetry } from '../../runtime/filesystem/file-operations.ts'
import {
  DESKTOP_FILE_WORKSPACE_CHANNELS,
  DESKTOP_FILE_WORKSPACE_LIMITS,
  type DesktopFileWorkspaceState,
} from '../../shared/file-workspace-state.ts'
import { asRecord } from '../../shared/validation.ts'

const STORAGE_VERSION = 1 as const
const MAX_STORAGE_BYTES = 2 * 1024 * 1024
const MAX_ACTIVE_LINE = 10_000_000
const PROJECT_ID_PATTERN = /^[a-f0-9]{24}$/u
const WINDOWS_DRIVE_PREFIX = /^[a-z]:/iu

interface PersistedWorkspaceDocument {
  readonly version: typeof STORAGE_VERSION
  readonly projects: Record<string, DesktopFileWorkspaceState>
}

/** 文件工作区状态 IPC 控制器的生命周期句柄。 */
export interface FileWorkspaceStateController {
  dispose(): void
}

/** 安装文件工作区状态控制器所需的存储路径与权限校验依赖。 */
export interface FileWorkspaceStateControllerOptions {
  readonly storagePath: string
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly resolveProjectDirectory: (projectId: unknown) => string
}

function validateProjectId(value: unknown): string {
  if (typeof value !== 'string' || !PROJECT_ID_PATTERN.test(value)) {
    throw new Error('文件工作区的项目标识无效')
  }
  return value
}

function normalizeProjectRelativePath(value: unknown, allowEmptyRoot = false): string {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    value.length > DESKTOP_FILE_WORKSPACE_LIMITS.maxRelativePathLength
  ) {
    throw new Error('文件工作区包含无效相对路径')
  }
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/$/u, '')
  const isEmptyDisallowed = !allowEmptyRoot && normalized === ''
  const escapesProject =
    isAbsolute(normalized) ||
    WINDOWS_DRIVE_PREFIX.test(normalized) ||
    normalized.split('/').includes('..')
  if (isEmptyDisallowed || escapesProject) {
    throw new Error('文件工作区路径必须位于项目内')
  }
  return normalized
}

function validateUniqueRelativePaths(
  value: unknown,
  maxItems: number,
  allowEmptyRoot = false,
): string[] {
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new Error('文件工作区路径列表无效')
  }
  const normalized = value.map(item => normalizeProjectRelativePath(item, allowEmptyRoot))
  if (new Set(normalized).size !== normalized.length) {
    throw new Error('文件工作区路径列表不能重复')
  }
  return normalized
}

function validateScrollOffset(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > DESKTOP_FILE_WORKSPACE_LIMITS.maxScrollOffset
  ) {
    throw new Error('文件树滚动位置无效')
  }
  return Math.round(value)
}

function validateOptionalLineNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > MAX_ACTIVE_LINE
  ) {
    throw new Error('文件工作区行号无效')
  }
  return value
}

function validateWorkspaceState(
  raw: unknown,
  expectedProjectId?: string,
): DesktopFileWorkspaceState {
  const record = asRecord(raw)
  if (record === null) throw new Error('文件工作区状态无效')
  const projectId = validateProjectId(record.projectId)
  if (expectedProjectId !== undefined && projectId !== expectedProjectId) {
    throw new Error('文件工作区项目标识不一致')
  }
  const pinnedFiles = validateUniqueRelativePaths(
    record.pinnedFiles,
    DESKTOP_FILE_WORKSPACE_LIMITS.maxPinnedFiles,
  )
  const previewFile =
    record.previewFile === undefined ? undefined : normalizeProjectRelativePath(record.previewFile)
  const activeFile =
    record.activeFile === undefined ? undefined : normalizeProjectRelativePath(record.activeFile)
  const activeLine = validateOptionalLineNumber(record.activeLine)
  if (previewFile !== undefined && pinnedFiles.includes(previewFile)) {
    throw new Error('预览文件不能同时作为固定标签')
  }
  if (activeFile !== undefined && activeFile !== previewFile && !pinnedFiles.includes(activeFile)) {
    throw new Error('当前文件必须属于已保存标签')
  }
  return {
    projectId,
    pinnedFiles,
    ...(previewFile === undefined ? {} : { previewFile }),
    ...(activeFile === undefined ? {} : { activeFile }),
    ...(activeLine === undefined ? {} : { activeLine }),
    expandedDirectories: validateUniqueRelativePaths(
      record.expandedDirectories,
      DESKTOP_FILE_WORKSPACE_LIMITS.maxExpandedDirectories,
      true,
    ),
    recentFiles: validateUniqueRelativePaths(
      record.recentFiles,
      DESKTOP_FILE_WORKSPACE_LIMITS.maxRecentFiles,
    ),
    treeScrollLeft: validateScrollOffset(record.treeScrollLeft),
    treeScrollTop: validateScrollOffset(record.treeScrollTop),
  }
}

/**
 * 按项目持久化文件工作区 UI 状态的磁盘存储：
 * 延迟加载既有 JSON，按最近保存顺序淘汰超出上限的项目记录，并将并发写盘串行化为原子替换。
 */
export class FileWorkspaceStateStore {
  private readonly statesByProject = new Map<string, DesktopFileWorkspaceState>()
  private loadPromise?: Promise<void>
  private flushQueue: Promise<void> = Promise.resolve()

  constructor(private readonly storagePath: string) {}

  /** 读取指定项目的已保存文件工作区状态；不存在时返回 null。 */
  async read(projectIdInput: unknown): Promise<DesktopFileWorkspaceState | null> {
    await this.ensureHydrated()
    const id = validateProjectId(projectIdInput)
    const entry = this.statesByProject.get(id)
    return entry === undefined ? null : structuredClone(entry)
  }

  /** 校验并保存项目文件工作区状态，以串行原子写盘持久化后返回深拷贝结果。 */
  async save(value: unknown): Promise<DesktopFileWorkspaceState> {
    await this.ensureHydrated()
    const validated = validateWorkspaceState(value)
    this.upsertWithEviction(validated)
    const writeTask = this.flushQueue.then(() => this.persistSnapshot())
    // 单次写盘失败不得阻塞后续写盘队列，错误仍按原样返回给本次调用方。
    this.flushQueue = writeTask.catch(() => undefined)
    await writeTask
    return structuredClone(validated)
  }

  private upsertWithEviction(state: DesktopFileWorkspaceState): void {
    const isNewEntry = !this.statesByProject.has(state.projectId)
    if (isNewEntry && this.statesByProject.size >= DESKTOP_FILE_WORKSPACE_LIMITS.maxProjects) {
      const oldestKey = this.statesByProject.keys().next().value as string | undefined
      if (oldestKey !== undefined) this.statesByProject.delete(oldestKey)
    }
    // 重新插入以刷新 Map 迭代序，使最近保存的项目排在末尾免于优先淘汰。
    this.statesByProject.delete(state.projectId)
    this.statesByProject.set(state.projectId, state)
  }

  private ensureHydrated(): Promise<void> {
    this.loadPromise ??= this.hydrateFromDisk()
    return this.loadPromise
  }

  private async hydrateFromDisk(): Promise<void> {
    let parsedJson: unknown
    try {
      const raw = await readFile(this.storagePath)
      if (raw.byteLength > MAX_STORAGE_BYTES) {
        throw new Error('文件工作区配置超过 2 MiB 上限')
      }
      parsedJson = JSON.parse(raw.toString('utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('无法读取文件工作区状态，将使用空状态：', error)
      }
      return
    }
    const document = asRecord(parsedJson)
    const projects = asRecord(document?.projects)
    if (document?.version !== STORAGE_VERSION || projects === null) return
    const boundedEntries = Object.entries(projects).slice(
      -DESKTOP_FILE_WORKSPACE_LIMITS.maxProjects,
    )
    for (const [id, candidate] of boundedEntries) {
      try {
        this.statesByProject.set(id, validateWorkspaceState(candidate, id))
      } catch {
        // 单个项目条目损坏时仅跳过该条目，保证其他项目的工作区状态正常恢复。
      }
    }
  }

  private async persistSnapshot(): Promise<void> {
    const payload: PersistedWorkspaceDocument = {
      version: STORAGE_VERSION,
      projects: Object.fromEntries(this.statesByProject),
    }
    const temporaryPath = `${this.storagePath}.${randomUUID()}.tmp`
    await mkdir(dirname(this.storagePath), { recursive: true, mode: 0o700 })
    try {
      await writeFile(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, {
        mode: 0o600,
        flag: 'wx',
      })
      await renameWithRetry(temporaryPath, this.storagePath)
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
    }
  }
}

/**
 * 安装文件工作区状态读取与保存 IPC 处理器；每次调用均先复核渲染器发送方及项目目录授权。
 */
export function installFileWorkspaceStateController(
  options: FileWorkspaceStateControllerOptions,
): FileWorkspaceStateController {
  const { storagePath, assertSender, resolveProjectDirectory } = options
  const store = new FileWorkspaceStateStore(storagePath)

  ipcMain.handle(DESKTOP_FILE_WORKSPACE_CHANNELS.read, (event, projectId: unknown) => {
    assertSender(event)
    resolveProjectDirectory(projectId)
    return store.read(projectId)
  })

  ipcMain.handle(DESKTOP_FILE_WORKSPACE_CHANNELS.save, (event, stateInput: unknown) => {
    assertSender(event)
    resolveProjectDirectory(asRecord(stateInput)?.projectId)
    return store.save(stateInput)
  })

  return {
    dispose() {
      ipcMain.removeHandler(DESKTOP_FILE_WORKSPACE_CHANNELS.read)
      ipcMain.removeHandler(DESKTOP_FILE_WORKSPACE_CHANNELS.save)
    },
  }
}
