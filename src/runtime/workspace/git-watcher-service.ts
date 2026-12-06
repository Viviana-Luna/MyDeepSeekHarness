/**
 * 项目 Git 仓库与工作区文件监听器：运行在后台 Runtime 进程。
 * 统一监听全部已授权项目（含非 Git 目录）的工作区文件变化与 Git 元数据（HEAD/index/refs，兼容 worktree），
 * 经防抖合并、路径去重与 index.lock 避让后发出轻量通知；拥有全部 FSWatcher 与定时器，退出或切换基线时统一释放。
 */
import { execFile } from 'node:child_process'
import { realpath as fsRealpath, watch, type FSWatcher } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  MAX_PROJECT_CHANGED_PATHS,
  type DesktopProjectEvent,
  type DesktopProjectGitChangeReason,
  type DesktopProjectGitChangeScope,
} from '../../shared/project-events.ts'

const execFileAsync = promisify(execFile)
const realpath = promisify(fsRealpath.native)

function samePath(first: string, second: string): boolean {
  return process.platform === 'win32'
    ? first.toLowerCase() === second.toLowerCase()
    : first === second
}

const MAX_WATCHED_PROJECTS = 16
const DEFAULT_DEBOUNCE_MS = 400
const DEFAULT_LOCK_BACKOFF_MS = 350
const DEFAULT_RECOVER_BACKOFF_MS = 1_000
const MAX_LOCK_RETRIES = 4
const MAX_RECOVER_RETRIES = 3

const IGNORED_DIRECTORY_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.pnpm-store',
  '.next',
  '.nuxt',
  '.umi',
  '.umi-production',
  '.turbo',
  '.vite',
  '.parcel-cache',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.gradle',
  '.idea',
  'DerivedData',
  '.swiftpm',
  '__MACOSX',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.tmp',
  '.cache',
])

const GIT_REFS_FILES = new Set([
  'HEAD',
  'packed-refs',
  'FETCH_HEAD',
  'ORIG_HEAD',
  'MERGE_HEAD',
  'REBASE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
  'refs',
])

/** 纳入监听的项目描述符。 */
export interface WatchedProjectDescriptor {
  readonly id: string
  readonly cwd: string
}

/** 工作区监听器可选调优参数，便于单测缩短防抖与退避耗时。 */
export interface GitWatcherOptions {
  readonly debounceMs?: number
  readonly lockBackoffMs?: number
  readonly recoverBackoffMs?: number
  readonly maxProjects?: number
}

interface GitDirectories {
  readonly gitDir: string
  readonly commonDir: string
}

interface ProjectWatchState {
  readonly projectId: string
  readonly cwd: string
  readonly abortController: AbortController
  gitDir: string | null
  commonDir: string | null
  watchers: FSWatcher[]
  pendingScope: DesktopProjectGitChangeScope | null
  pendingReason: DesktopProjectGitChangeReason
  pendingFiles: boolean
  pendingPaths: Set<string>
  pendingPathsOverflow: boolean
  pendingFilesReason: DesktopProjectGitChangeReason | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  recoverTimer: ReturnType<typeof setTimeout> | null
  recoverRetries: number
  gitUpgradePending: boolean
  scheduleGeneration: number
  lockRetries: number
  disposed: boolean
}

/** 合并两次 Git 变更范围：一旦包含 refs 级别变化，即升级为 refs，避免遗漏提交图刷新。 */
export function mergeGitChangeScope(
  current: DesktopProjectGitChangeScope | null,
  incoming: DesktopProjectGitChangeScope,
): DesktopProjectGitChangeScope {
  return current === 'refs' || incoming === 'refs' ? 'refs' : 'working'
}

function mergeFilesChangeReason(
  current: DesktopProjectGitChangeReason | null,
  incoming: DesktopProjectGitChangeReason,
): DesktopProjectGitChangeReason {
  if (current === null) return incoming
  if (current === 'agent-turn' || incoming === 'agent-turn') return 'agent-turn'
  if (current === 'watcher' || incoming === 'watcher') return 'watcher'
  return 'editor-save'
}

/** 规范化 FSWatcher 上报的工作区相对路径；无法安全归一为项目内相对路径时返回 null。 */
export function normalizeWatchedRelativePath(filename: string | null): string | null {
  if (!filename) return null
  const normalized = filename.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '')
  if (
    normalized === '' ||
    normalized.length > 4_096 ||
    normalized.includes('\0') ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/u.test(normalized) ||
    normalized.split('/').includes('..')
  ) {
    return null
  }
  return normalized
}

/**
 * 分类 .git 根目录下的单层文件变化；忽略 *.lock 与无关对象日志，仅响应 HEAD/index/refs 等状态文件。
 */
export function classifyGitMetadataPath(
  filename: string | null,
): DesktopProjectGitChangeScope | null {
  if (!filename) return 'refs'
  const normalized = filename.replaceAll('\\', '/').replace(/^\.\//u, '')
  const top = normalized.split('/')[0] ?? ''
  if (top === '' || normalized.endsWith('.lock') || top === 'objects' || top === 'logs') return null
  if (top === 'index') return 'working'
  if (GIT_REFS_FILES.has(top)) return 'refs'
  return null
}

/**
 * 判断工作区相对路径是否应被忽略，避免构建产物、依赖目录与编辑器临时文件触发无效刷新风暴。
 */
export function shouldIgnoreWorkingTreePath(filename: string | null): boolean {
  if (!filename) return false
  const normalized = filename.replaceAll('\\', '/').replace(/^\.\//u, '')
  if (normalized === '') return false
  const segments = normalized.split('/').filter(Boolean)
  if (segments.some(segment => IGNORED_DIRECTORY_SEGMENTS.has(segment))) return true
  const base = segments.at(-1) ?? ''
  if (base === '.DS_Store' || base === 'Thumbs.db') return true
  if (base.endsWith('.swp') || base.endsWith('.swo') || base.endsWith('~')) return true
  // 忽略 MyDSH 自身原子写文件产生的临时文件，但保留 package-lock.json/pnpm-lock.yaml 等真实锁文件。
  return /\.mydsh-[0-9a-f-]+\.tmp$/iu.test(base)
}

function isGitDirectoryTrigger(filename: string | null): boolean {
  if (!filename) return false
  const normalized = filename.replaceAll('\\', '/').replace(/^\.\//u, '')
  return normalized === '.git' || normalized.startsWith('.git/')
}

async function resolveGitDirectories(
  cwd: string,
  signal: AbortSignal,
): Promise<GitDirectories | null> {
  try {
    const result = await execFileAsync(
      process.env.MYDSH_GIT_EXECUTABLE ?? 'git',
      ['rev-parse', '--git-dir', '--git-common-dir'],
      {
        cwd,
        encoding: 'utf8',
        timeout: 5_000,
        signal,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      },
    )
    const lines = result.stdout
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(Boolean)
    const rawGitDir = lines[0]
    if (!rawGitDir) return null
    const rawCommonDir = lines[1] ?? rawGitDir
    const gitDir = await realpath(resolve(cwd, rawGitDir)).catch(() => resolve(cwd, rawGitDir))
    const commonDir = await realpath(resolve(cwd, rawCommonDir)).catch(() =>
      resolve(cwd, rawCommonDir),
    )
    return { gitDir, commonDir }
  } catch {
    return null
  }
}

async function pathExists(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    () => false,
  )
}

function safeWatch(
  target: string,
  options: { recursive?: boolean },
  onEvent: (filename: string | null) => void,
  onError?: () => void,
): FSWatcher | null {
  try {
    const watcher = watch(target, options, (_eventType, rawName) => {
      onEvent(rawName === null || rawName === undefined ? null : String(rawName))
    })
    watcher.on('error', () => {
      watcher.close()
      onError?.()
    })
    return watcher
  } catch {
    return null
  }
}

/**
 * 管理已授权项目的 Git 与工作区文件监听生命周期，并在事件合并后向订阅方广播变更通知。
 */
export class GitWatcherService {
  private readonly knownProjects = new Map<string, string>()
  private readonly entries = new Map<string, ProjectWatchState>()
  private readonly listeners = new Set<(event: DesktopProjectEvent) => void>()
  private readonly debounceMs: number
  private readonly lockBackoffMs: number
  private readonly recoverBackoffMs: number
  private readonly maxProjects: number
  private disposed = false

  constructor(options: GitWatcherOptions = {}) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.lockBackoffMs = options.lockBackoffMs ?? DEFAULT_LOCK_BACKOFF_MS
    this.recoverBackoffMs = options.recoverBackoffMs ?? DEFAULT_RECOVER_BACKOFF_MS
    this.maxProjects = options.maxProjects ?? MAX_WATCHED_PROJECTS
  }

  /** 注册项目变更事件监听器，返回对应的退订函数。 */
  onEvent(listener: (event: DesktopProjectEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 按最新的项目基线增删监听器，最多保持 maxProjects 个最近活跃项目的系统监听句柄。 */
  syncProjects(projects: readonly WatchedProjectDescriptor[]): void {
    if (this.disposed) return
    this.knownProjects.clear()
    for (const project of projects) this.knownProjects.set(project.id, project.cwd)
    for (const [id, entry] of this.entries) {
      const nextCwd = this.knownProjects.get(id)
      if (nextCwd === undefined || !samePath(entry.cwd, nextCwd)) {
        this.disposeEntry(entry)
        this.entries.delete(id)
      }
    }
    for (const project of projects) {
      if (this.entries.size >= this.maxProjects) break
      if (this.entries.has(project.id)) continue
      this.mountEntry(project.id, project.cwd)
    }
  }

  /** 将用户当前活跃操作的项目提升进监听集合，避免超出 maxProjects 上限时失去实时同步。 */
  prioritizeProject(projectId: string): void {
    if (this.disposed) return
    const existing = this.entries.get(projectId)
    if (existing !== undefined) {
      this.entries.delete(projectId)
      this.entries.set(projectId, existing)
      return
    }
    const cwd = this.knownProjects.get(projectId)
    if (cwd === undefined) return
    while (this.entries.size >= this.maxProjects) {
      const oldest = this.entries.keys().next().value as string | undefined
      if (oldest === undefined) break
      const evicted = this.entries.get(oldest)
      if (evicted !== undefined) this.disposeEntry(evicted)
      this.entries.delete(oldest)
    }
    this.mountEntry(projectId, cwd)
  }

  /** 内置编辑器保存成功后立即调度工作区 Git 刷新，作为文件监听不可用时的兜底。 */
  notifyWorkingChange(projectId: string): void {
    const entry = this.entries.get(projectId)
    if (entry !== undefined) this.scheduleGit(entry, 'working', 'editor-save')
  }

  /** Agent 轮次结束后按工作目录匹配项目并调度含 refs 与文件复核的刷新，及时反映 Agent 的提交或改文件。 */
  notifyAgentTurn(cwd: string): void {
    if (this.disposed) return
    const scheduleByPath = (target: string): boolean => {
      for (const entry of this.entries.values()) {
        if (samePath(entry.cwd, target)) {
          this.scheduleGit(entry, 'refs', 'agent-turn')
          this.scheduleFiles(entry, null, 'agent-turn')
          return true
        }
      }
      return false
    }
    if (scheduleByPath(resolve(cwd))) return
    // macOS 上会话 cwd 可能是 /var 符号链接，而项目注册表保存 realpath 规范路径。
    void realpath(cwd)
      .then(canonical => {
        if (!this.disposed) scheduleByPath(canonical)
      })
      .catch(() => undefined)
  }

  /** 清除全部项目的系统监听句柄和定时器，保留已注册的事件订阅以便后续重新同步基线。 */
  reset(): void {
    for (const entry of this.entries.values()) this.disposeEntry(entry)
    this.entries.clear()
    this.knownProjects.clear()
  }

  /** 释放全部系统监听句柄和定时器；调用后不再发出任何事件。 */
  dispose(): void {
    this.disposed = true
    this.reset()
    this.listeners.clear()
  }

  private mountEntry(projectId: string, cwd: string): void {
    const entry = this.createEntry(projectId, cwd)
    this.entries.set(projectId, entry)
    void this.attachWatchers(entry)
  }

  private createEntry(projectId: string, cwd: string): ProjectWatchState {
    return {
      projectId,
      cwd,
      abortController: new AbortController(),
      gitDir: null,
      commonDir: null,
      watchers: [],
      pendingScope: null,
      pendingReason: 'watcher',
      pendingFiles: false,
      pendingPaths: new Set(),
      pendingPathsOverflow: false,
      pendingFilesReason: null,
      debounceTimer: null,
      recoverTimer: null,
      recoverRetries: 0,
      gitUpgradePending: false,
      scheduleGeneration: 0,
      lockRetries: 0,
      disposed: false,
    }
  }

  private disposeEntry(entry: ProjectWatchState): void {
    entry.disposed = true
    entry.scheduleGeneration += 1
    // 立即中止在途 git rev-parse 探测子进程，避免 Windows 退出清理目录时撞上 EBUSY。
    entry.abortController.abort()
    if (entry.debounceTimer !== null) {
      clearTimeout(entry.debounceTimer)
      entry.debounceTimer = null
    }
    if (entry.recoverTimer !== null) {
      clearTimeout(entry.recoverTimer)
      entry.recoverTimer = null
    }
    this.closeWatchersOnly(entry)
  }

  private async attachWatchers(entry: ProjectWatchState): Promise<void> {
    this.closeWatchersOnly(entry)
    const directories = await resolveGitDirectories(entry.cwd, entry.abortController.signal)
    if (entry.disposed || this.disposed) return
    if (directories !== null) {
      entry.gitDir = directories.gitDir
      entry.commonDir = directories.commonDir
      this.attachGitMetadataWatchers(entry, directories)
    } else {
      entry.gitDir = null
      entry.commonDir = null
    }
    this.attachWorkingTreeWatcher(entry)
  }

  private handleWatcherError(entry: ProjectWatchState, failedWatcher: FSWatcher): void {
    entry.watchers = entry.watchers.filter(item => item !== failedWatcher)
    if (entry.disposed || this.disposed || entry.recoverTimer !== null) return
    if (entry.recoverRetries >= MAX_RECOVER_RETRIES) return
    const attempt = entry.recoverRetries
    entry.recoverRetries += 1
    const delay = this.recoverBackoffMs * 2 ** attempt
    entry.recoverTimer = setTimeout(() => {
      entry.recoverTimer = null
      void pathExists(entry.cwd).then(exists => {
        if (!exists || entry.disposed || this.disposed) return
        void this.attachWatchers(entry)
      })
    }, delay)
    entry.recoverTimer.unref()
  }

  private registerWatcher(
    entry: ProjectWatchState,
    target: string,
    options: { recursive?: boolean },
    onEvent: (filename: string | null) => void,
  ): FSWatcher | null {
    let created: FSWatcher | null = null
    created = safeWatch(
      target,
      options,
      filename => {
        entry.recoverRetries = 0
        onEvent(filename)
      },
      () => {
        if (created !== null) this.handleWatcherError(entry, created)
      },
    )
    if (created !== null) entry.watchers.push(created)
    return created
  }

  private attachGitMetadataWatchers(entry: ProjectWatchState, dirs: GitDirectories): void {
    this.registerWatcher(entry, dirs.gitDir, {}, filename => {
      const scope = classifyGitMetadataPath(filename)
      if (scope === null) return
      this.scheduleGit(entry, scope, 'watcher')
      if (scope === 'refs') this.scheduleFiles(entry, null, 'watcher')
    })

    if (!samePath(dirs.commonDir, dirs.gitDir)) {
      this.registerWatcher(entry, dirs.commonDir, {}, filename => {
        if (filename === null || filename === 'packed-refs' || filename === 'refs') {
          this.scheduleGit(entry, 'refs', 'watcher')
          this.scheduleFiles(entry, null, 'watcher')
        }
      })
    }

    const refsDir = join(dirs.commonDir, 'refs')
    // macOS 与 Windows 原生支持递归目录监听，Linux 或降级环境回退到常见 refs 子目录。
    const recursive = process.platform === 'darwin' || process.platform === 'win32'
    const refsWatcher = this.registerWatcher(entry, refsDir, { recursive }, filename => {
      if (filename !== null && filename.endsWith('.lock')) return
      this.scheduleGit(entry, 'refs', 'watcher')
      this.scheduleFiles(entry, null, 'watcher')
    })
    if (refsWatcher !== null) return
    for (const sub of ['heads', 'remotes', 'tags']) {
      this.registerWatcher(entry, join(refsDir, sub), {}, filename => {
        if (filename !== null && filename.endsWith('.lock')) return
        this.scheduleGit(entry, 'refs', 'watcher')
        this.scheduleFiles(entry, null, 'watcher')
      })
    }
  }

  private attachWorkingTreeWatcher(entry: ProjectWatchState): void {
    const recursive = process.platform === 'darwin' || process.platform === 'win32'
    this.registerWatcher(entry, entry.cwd, { recursive }, filename => {
      if (entry.gitDir === null && isGitDirectoryTrigger(filename)) {
        this.upgradeGitRepository(entry)
        return
      }
      if (shouldIgnoreWorkingTreePath(filename)) return
      const relativePath = normalizeWatchedRelativePath(filename)
      this.scheduleFiles(entry, relativePath, 'watcher')
      if (entry.gitDir !== null) this.scheduleGit(entry, 'working', 'watcher')
    })
  }

  private upgradeGitRepository(entry: ProjectWatchState): void {
    if (entry.gitUpgradePending || entry.disposed || this.disposed) return
    entry.gitUpgradePending = true
    void this.attachWatchers(entry)
      .then(() => {
        if (!entry.disposed && entry.gitDir !== null) this.scheduleGit(entry, 'refs', 'watcher')
      })
      .finally(() => {
        entry.gitUpgradePending = false
      })
  }

  private closeWatchersOnly(entry: ProjectWatchState): void {
    for (const watcher of entry.watchers) watcher.close()
    entry.watchers = []
  }

  private scheduleGit(
    entry: ProjectWatchState,
    scope: DesktopProjectGitChangeScope,
    reason: DesktopProjectGitChangeReason,
  ): void {
    if (entry.disposed || this.disposed) return
    entry.pendingScope = mergeGitChangeScope(entry.pendingScope, scope)
    if (reason !== 'watcher' || entry.pendingReason === 'watcher') entry.pendingReason = reason
    this.armDebounce(entry)
  }

  private scheduleFiles(
    entry: ProjectWatchState,
    relativePath: string | null,
    reason: DesktopProjectGitChangeReason,
  ): void {
    if (entry.disposed || this.disposed) return
    entry.pendingFiles = true
    entry.pendingFilesReason = mergeFilesChangeReason(entry.pendingFilesReason, reason)
    if (relativePath === null) {
      entry.pendingPathsOverflow = true
      entry.pendingPaths.clear()
    } else if (!entry.pendingPathsOverflow) {
      if (
        entry.pendingPaths.size >= MAX_PROJECT_CHANGED_PATHS &&
        !entry.pendingPaths.has(relativePath)
      ) {
        entry.pendingPathsOverflow = true
        entry.pendingPaths.clear()
      } else {
        entry.pendingPaths.add(relativePath)
      }
    }
    this.armDebounce(entry)
  }

  private armDebounce(entry: ProjectWatchState): void {
    entry.lockRetries = 0
    // 递增调度代次，让正在异步检查 index.lock 的旧 flush 退出，避免破坏新防抖窗口或覆盖定时器。
    entry.scheduleGeneration += 1
    const generation = entry.scheduleGeneration
    if (entry.debounceTimer !== null) clearTimeout(entry.debounceTimer)
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = null
      void this.flush(entry, generation)
    }, this.debounceMs)
    entry.debounceTimer.unref()
  }

  private async flush(entry: ProjectWatchState, generation: number): Promise<void> {
    if (
      entry.disposed ||
      this.disposed ||
      (entry.pendingScope === null && !entry.pendingFiles) ||
      entry.scheduleGeneration !== generation
    ) {
      return
    }
    // 检测到外部 Git 进程正在持有 index.lock 时短暂退避，避免与外部提交或变基并发碰撞。
    if (
      entry.pendingScope !== null &&
      entry.gitDir !== null &&
      entry.lockRetries < MAX_LOCK_RETRIES
    ) {
      const locked = await pathExists(join(entry.gitDir, 'index.lock'))
      if (entry.disposed || this.disposed || entry.scheduleGeneration !== generation) return
      if (locked) {
        entry.lockRetries += 1
        if (entry.debounceTimer !== null) clearTimeout(entry.debounceTimer)
        entry.debounceTimer = setTimeout(() => {
          entry.debounceTimer = null
          void this.flush(entry, generation)
        }, this.lockBackoffMs)
        entry.debounceTimer.unref()
        return
      }
    }
    const scope = entry.pendingScope
    const reason = entry.pendingReason
    const hasFiles = entry.pendingFiles
    const changedPaths = [...entry.pendingPaths]
    const overflow = entry.pendingPathsOverflow
    const filesReason = entry.pendingFilesReason ?? 'watcher'
    entry.pendingScope = null
    entry.pendingReason = 'watcher'
    entry.pendingFiles = false
    entry.pendingPaths.clear()
    entry.pendingPathsOverflow = false
    entry.pendingFilesReason = null
    entry.lockRetries = 0
    const timestamp = Date.now()
    if (scope !== null) {
      const event: DesktopProjectEvent = {
        type: 'git-changed',
        projectId: entry.projectId,
        scope,
        reason,
        timestamp,
      }
      for (const listener of this.listeners) listener(event)
    }
    if (hasFiles) {
      const event: DesktopProjectEvent = {
        type: 'files-changed',
        projectId: entry.projectId,
        paths: changedPaths,
        overflow,
        reason: filesReason,
        timestamp,
      }
      for (const listener of this.listeners) listener(event)
    }
  }
}
