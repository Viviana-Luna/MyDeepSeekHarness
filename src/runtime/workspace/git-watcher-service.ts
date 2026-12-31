/**
 * 项目 Git 仓库与工作区文件监听器：运行在后台 Runtime 进程。
 * 统一监听已授权项目（含普通目录与 Git worktree）的工作区文件变化和 Git 元数据变化，
 * 经防抖合并、路径上限保护与 `index.lock` 退避后向订阅方推送轻量事件；
 * 拥有全部 `FSWatcher` 句柄、定时器与探针 `AbortController`，退出或切换基线时由 `reset()` / `dispose()` 统一释放。
 */
import type { FSWatcher } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  MAX_PROJECT_CHANGED_PATHS,
  type DesktopProjectEvent,
  type DesktopProjectGitChangeReason,
  type DesktopProjectGitChangeScope,
} from '../../shared/project-events.ts'
import {
  classifyGitMetadataPath,
  doesPathExist,
  isGitDirectoryMarkerPath,
  mergeFilesChangeReason,
  mergeGitChangeScope,
  normalizeWatchedRelativePath,
  openSafeWatcher,
  probeGitDirectories,
  resolveNativeRealpath,
  samePlatformPath,
  shouldIgnoreWorkingTreePath,
  type ResolvedGitDirectories,
} from './git-watcher-rules.ts'

export {
  classifyGitMetadataPath,
  mergeGitChangeScope,
  normalizeWatchedRelativePath,
  shouldIgnoreWorkingTreePath,
}

const DEFAULT_MAX_WATCHED_PROJECTS = 16
const DEFAULT_DEBOUNCE_MS = 400
const DEFAULT_LOCK_BACKOFF_MS = 350
const DEFAULT_RECOVER_BACKOFF_MS = 1_000
const MAX_LOCK_BACKOFF_RETRIES = 4
const MAX_WATCHER_RECOVER_RETRIES = 3

/** 纳入监听范围的项目描述符。 */
export interface WatchedProjectDescriptor {
  readonly id: string
  readonly cwd: string
}

/** 监听器可选调优参数，用于控制最大活跃项目数以及防抖/退避窗口。 */
export interface GitWatcherOptions {
  readonly debounceMs?: number
  readonly lockBackoffMs?: number
  readonly recoverBackoffMs?: number
  readonly maxProjects?: number
}

interface ProjectWatchSession {
  readonly projectId: string
  readonly cwd: string
  readonly abortController: AbortController
  gitDir: string | null
  commonDir: string | null
  watchers: FSWatcher[]
  pendingGitScope: DesktopProjectGitChangeScope | null
  pendingGitReason: DesktopProjectGitChangeReason
  hasPendingFiles: boolean
  pendingFilePaths: Set<string>
  pendingPathsOverflow: boolean
  pendingFilesReason: DesktopProjectGitChangeReason | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  recoverTimer: ReturnType<typeof setTimeout> | null
  recoverRetries: number
  isUpgradingGit: boolean
  flushGeneration: number
  lockRetries: number
  disposed: boolean
}

function supportsRecursiveFsWatch(): boolean {
  // macOS 与 Windows 原生支持递归目录监听，Linux 或受限环境回退为单层监听。
  return process.platform === 'darwin' || process.platform === 'win32'
}

/**
 * 管理多个已授权项目的文件与 Git 监听生命周期，并向订阅方广播防抖合并后的变更事件。
 */
export class GitWatcherService {
  private readonly knownProjectCwds = new Map<string, string>()
  private readonly sessions = new Map<string, ProjectWatchSession>()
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
    this.maxProjects = options.maxProjects ?? DEFAULT_MAX_WATCHED_PROJECTS
  }

  /** 注册项目变更事件订阅回调，返回对应的退订函数。 */
  onEvent(listener: (event: DesktopProjectEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 根据最新已授权项目清单同步监听会话，并按上限保持活跃监听句柄数。 */
  syncProjects(projects: readonly WatchedProjectDescriptor[]): void {
    if (this.disposed) return
    this.knownProjectCwds.clear()
    for (const project of projects) this.knownProjectCwds.set(project.id, project.cwd)

    for (const [id, session] of this.sessions) {
      const nextCwd = this.knownProjectCwds.get(id)
      if (nextCwd === undefined || !samePlatformPath(session.cwd, nextCwd)) {
        this.teardownSession(session)
        this.sessions.delete(id)
      }
    }

    for (const project of projects) {
      if (this.sessions.size >= this.maxProjects) break
      if (!this.sessions.has(project.id)) this.mountSession(project.id, project.cwd)
    }
  }

  /** 将指定活跃项目提升为最近使用，超出上限时淘汰最久未活跃的项目监听器。 */
  prioritizeProject(projectId: string): void {
    if (this.disposed) return
    const existing = this.sessions.get(projectId)
    if (existing !== undefined) {
      this.sessions.delete(projectId)
      this.sessions.set(projectId, existing)
      return
    }
    const cwd = this.knownProjectCwds.get(projectId)
    if (cwd === undefined) return
    while (this.sessions.size >= this.maxProjects) {
      const oldestId = this.sessions.keys().next().value
      if (oldestId === undefined) break
      const evicted = this.sessions.get(oldestId)
      if (evicted !== undefined) this.teardownSession(evicted)
      this.sessions.delete(oldestId)
    }
    this.mountSession(projectId, cwd)
  }

  /** 编辑器保存成功后主动调度工作区 Git 刷新，作为底层监听遗漏时的兜底。 */
  notifyWorkingChange(projectId: string): void {
    const session = this.sessions.get(projectId)
    if (session !== undefined) this.enqueueGitChange(session, 'working', 'editor-save')
  }

  /** Agent 轮次结束后按工作目录匹配已监听项目并调度 `refs` 与全量文件复核通知。 */
  notifyAgentTurn(cwd: string): void {
    if (this.disposed) return
    const triggerByCwd = (targetPath: string): boolean => {
      for (const session of this.sessions.values()) {
        if (samePlatformPath(session.cwd, targetPath)) {
          this.enqueueGitChange(session, 'refs', 'agent-turn')
          this.enqueueFileChange(session, null, 'agent-turn')
          return true
        }
      }
      return false
    }
    if (triggerByCwd(resolve(cwd))) return
    // macOS 上会话 cwd 可能是 /var 等符号链接，而项目注册表保存 realpath 规范路径。
    void resolveNativeRealpath(cwd)
      .then(canonical => {
        if (!this.disposed) triggerByCwd(canonical)
      })
      .catch(() => undefined)
  }

  /** 释放全部项目的监听句柄与定时器，保留事件订阅方以便后续重新同步基线。 */
  reset(): void {
    for (const session of this.sessions.values()) this.teardownSession(session)
    this.sessions.clear()
    this.knownProjectCwds.clear()
  }

  /** 永久停止监听器、关闭全部系统句柄并清空事件订阅；调用后不再产生事件。 */
  dispose(): void {
    this.disposed = true
    this.reset()
    this.listeners.clear()
  }

  private mountSession(projectId: string, cwd: string): void {
    const session: ProjectWatchSession = {
      projectId,
      cwd,
      abortController: new AbortController(),
      gitDir: null,
      commonDir: null,
      watchers: [],
      pendingGitScope: null,
      pendingGitReason: 'watcher',
      hasPendingFiles: false,
      pendingFilePaths: new Set(),
      pendingPathsOverflow: false,
      pendingFilesReason: null,
      debounceTimer: null,
      recoverTimer: null,
      recoverRetries: 0,
      isUpgradingGit: false,
      flushGeneration: 0,
      lockRetries: 0,
      disposed: false,
    }
    this.sessions.set(projectId, session)
    void this.attachSessionWatchers(session)
  }

  private teardownSession(session: ProjectWatchSession): void {
    session.disposed = true
    session.flushGeneration += 1
    // 立即中止在途 git rev-parse 探针，防止 Windows 退出清理临时目录时遇到句柄占用。
    session.abortController.abort()
    if (session.debounceTimer !== null) {
      clearTimeout(session.debounceTimer)
      session.debounceTimer = null
    }
    if (session.recoverTimer !== null) {
      clearTimeout(session.recoverTimer)
      session.recoverTimer = null
    }
    this.closeSessionWatchers(session)
  }

  private closeSessionWatchers(session: ProjectWatchSession): void {
    for (const watcher of session.watchers) watcher.close()
    session.watchers = []
  }

  private async attachSessionWatchers(session: ProjectWatchSession): Promise<void> {
    this.closeSessionWatchers(session)
    const dirs = await probeGitDirectories(session.cwd, session.abortController.signal)
    if (session.disposed || this.disposed) return
    if (dirs !== null) {
      session.gitDir = dirs.gitDir
      session.commonDir = dirs.commonDir
      this.attachGitWatchers(session, dirs)
    } else {
      session.gitDir = null
      session.commonDir = null
    }
    this.attachWorktreeWatcher(session)
  }

  private registerSessionWatcher(
    session: ProjectWatchSession,
    target: string,
    recursive: boolean,
    onEvent: (filename: string | null) => void,
  ): FSWatcher | null {
    let handle: FSWatcher | null = null
    handle = openSafeWatcher({
      target,
      recursive,
      onEvent: filename => {
        session.recoverRetries = 0
        onEvent(filename)
      },
      onError: () => {
        if (handle !== null) this.scheduleWatcherRecovery(session, handle)
      },
    })
    if (handle !== null) session.watchers.push(handle)
    return handle
  }

  private scheduleWatcherRecovery(session: ProjectWatchSession, broken: FSWatcher): void {
    session.watchers = session.watchers.filter(item => item !== broken)
    if (session.disposed || this.disposed || session.recoverTimer !== null) return
    if (session.recoverRetries >= MAX_WATCHER_RECOVER_RETRIES) return
    const delayMs = this.recoverBackoffMs * 2 ** session.recoverRetries
    session.recoverRetries += 1
    session.recoverTimer = setTimeout(() => {
      session.recoverTimer = null
      void doesPathExist(session.cwd).then(exists => {
        if (exists && !session.disposed && !this.disposed) {
          void this.attachSessionWatchers(session)
        }
      })
    }, delayMs)
    session.recoverTimer.unref()
  }

  private attachGitWatchers(session: ProjectWatchSession, dirs: ResolvedGitDirectories): void {
    const notifyRefsAndFiles = () => {
      this.enqueueGitChange(session, 'refs', 'watcher')
      this.enqueueFileChange(session, null, 'watcher')
    }

    this.registerSessionWatcher(session, dirs.gitDir, false, filename => {
      const scope = classifyGitMetadataPath(filename)
      if (scope === null) return
      this.enqueueGitChange(session, scope, 'watcher')
      if (scope === 'refs') this.enqueueFileChange(session, null, 'watcher')
    })

    if (!samePlatformPath(dirs.commonDir, dirs.gitDir)) {
      this.registerSessionWatcher(session, dirs.commonDir, false, filename => {
        if (filename === null || filename === 'packed-refs' || filename === 'refs') {
          notifyRefsAndFiles()
        }
      })
    }

    const refsDir = join(dirs.commonDir, 'refs')
    const handleRefEvent = (filename: string | null) => {
      if (filename !== null && filename.endsWith('.lock')) return
      notifyRefsAndFiles()
    }
    const refsWatcher = this.registerSessionWatcher(
      session,
      refsDir,
      supportsRecursiveFsWatch(),
      handleRefEvent,
    )
    if (refsWatcher !== null) return
    for (const subDir of ['heads', 'remotes', 'tags']) {
      this.registerSessionWatcher(session, join(refsDir, subDir), false, handleRefEvent)
    }
  }

  private attachWorktreeWatcher(session: ProjectWatchSession): void {
    this.registerSessionWatcher(session, session.cwd, supportsRecursiveFsWatch(), filename => {
      if (session.gitDir === null && isGitDirectoryMarkerPath(filename)) {
        this.upgradeToGitSession(session)
        return
      }
      if (shouldIgnoreWorkingTreePath(filename)) return
      this.enqueueFileChange(session, normalizeWatchedRelativePath(filename), 'watcher')
      if (session.gitDir !== null) this.enqueueGitChange(session, 'working', 'watcher')
    })
  }

  private upgradeToGitSession(session: ProjectWatchSession): void {
    if (session.isUpgradingGit || session.disposed || this.disposed) return
    session.isUpgradingGit = true
    void this.attachSessionWatchers(session)
      .then(() => {
        if (!session.disposed && session.gitDir !== null) {
          this.enqueueGitChange(session, 'refs', 'watcher')
        }
      })
      .finally(() => {
        session.isUpgradingGit = false
      })
  }

  private enqueueGitChange(
    session: ProjectWatchSession,
    scope: DesktopProjectGitChangeScope,
    reason: DesktopProjectGitChangeReason,
  ): void {
    if (session.disposed || this.disposed) return
    session.pendingGitScope = mergeGitChangeScope(session.pendingGitScope, scope)
    if (reason !== 'watcher' || session.pendingGitReason === 'watcher') {
      session.pendingGitReason = reason
    }
    this.armFlushTimer(session)
  }

  private enqueueFileChange(
    session: ProjectWatchSession,
    relativePath: string | null,
    reason: DesktopProjectGitChangeReason,
  ): void {
    if (session.disposed || this.disposed) return
    session.hasPendingFiles = true
    session.pendingFilesReason = mergeFilesChangeReason(session.pendingFilesReason, reason)
    if (relativePath === null) {
      session.pendingPathsOverflow = true
      session.pendingFilePaths.clear()
    } else if (!session.pendingPathsOverflow) {
      if (
        session.pendingFilePaths.size >= MAX_PROJECT_CHANGED_PATHS &&
        !session.pendingFilePaths.has(relativePath)
      ) {
        session.pendingPathsOverflow = true
        session.pendingFilePaths.clear()
      } else {
        session.pendingFilePaths.add(relativePath)
      }
    }
    this.armFlushTimer(session)
  }

  private armFlushTimer(session: ProjectWatchSession): void {
    session.lockRetries = 0
    // 递增刷新代次，使正在异步等待 index.lock 检测的旧 flush 自动作废，防止双重广播。
    session.flushGeneration += 1
    const generation = session.flushGeneration
    if (session.debounceTimer !== null) clearTimeout(session.debounceTimer)
    session.debounceTimer = setTimeout(() => {
      session.debounceTimer = null
      void this.flushSession(session, generation)
    }, this.debounceMs)
    session.debounceTimer.unref()
  }

  private async shouldBackoffForIndexLock(
    session: ProjectWatchSession,
    generation: number,
  ): Promise<boolean> {
    if (
      session.pendingGitScope === null ||
      session.gitDir === null ||
      session.lockRetries >= MAX_LOCK_BACKOFF_RETRIES
    ) {
      return false
    }
    const isLocked = await doesPathExist(join(session.gitDir, 'index.lock'))
    if (session.disposed || this.disposed || session.flushGeneration !== generation) return true
    if (!isLocked) return false
    session.lockRetries += 1
    if (session.debounceTimer !== null) clearTimeout(session.debounceTimer)
    session.debounceTimer = setTimeout(() => {
      session.debounceTimer = null
      void this.flushSession(session, generation)
    }, this.lockBackoffMs)
    session.debounceTimer.unref()
    return true
  }

  private async flushSession(session: ProjectWatchSession, generation: number): Promise<void> {
    if (
      session.disposed ||
      this.disposed ||
      (session.pendingGitScope === null && !session.hasPendingFiles) ||
      session.flushGeneration !== generation
    ) {
      return
    }
    if (await this.shouldBackoffForIndexLock(session, generation)) return

    const gitScope = session.pendingGitScope
    const gitReason = session.pendingGitReason
    const hasFiles = session.hasPendingFiles
    const changedPaths = [...session.pendingFilePaths]
    const overflow = session.pendingPathsOverflow
    const filesReason = session.pendingFilesReason ?? 'watcher'

    session.pendingGitScope = null
    session.pendingGitReason = 'watcher'
    session.hasPendingFiles = false
    session.pendingFilePaths.clear()
    session.pendingPathsOverflow = false
    session.pendingFilesReason = null
    session.lockRetries = 0

    const timestamp = Date.now()
    if (gitScope !== null) {
      this.broadcast({
        type: 'git-changed',
        projectId: session.projectId,
        scope: gitScope,
        reason: gitReason,
        timestamp,
      })
    }
    if (hasFiles) {
      this.broadcast({
        type: 'files-changed',
        projectId: session.projectId,
        paths: changedPaths,
        overflow,
        reason: filesReason,
        timestamp,
      })
    }
  }

  private broadcast(event: DesktopProjectEvent): void {
    for (const listener of this.listeners) listener(event)
  }
}
