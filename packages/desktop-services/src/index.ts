import { Service, type Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId } from '@deepseek-ai/dsh-session'
import '@deepseek-ai/dsh-api-session-controller'
import '@deepseek-ai/dsh-sandbox-policy'
import '@deepseek-ai/dsh-session-persistence'
import { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { ManagedProjectRegistry } from '../../../src/runtime/workspace/project-registry.ts'
import type {
  DesktopManagedProject,
  DesktopProjectDeleteResult,
  DesktopProjectDeleteSessionAction,
} from '../../../src/shared/projects.ts'
import type {
  ProjectCallPayload,
  ProjectCallResult,
  WorkspaceSessionBaseline,
} from '../../../src/runtime/workspace/contracts.ts'
import type { ProjectAccessRegistry } from '../../../src/runtime/workspace/project-service.ts'
import {
  MydshWorkspace,
  type DesktopProject,
  type ProjectOperation,
} from '../../../src/runtime/workspace/index.ts'
import { managedTerminalFactory } from '../../../src/runtime/terminal/managed-terminal.ts'
import { GitAiService } from './git-ai-service.ts'
import { createGitAiRunner } from '../../../src/runtime/workspace/git-ai-process.ts'
import { isGitAiOperation } from '../../../src/shared/git-ai-validation.ts'
import '@deepseek-ai/dsh-subprocess'
import {
  createTerminalService,
  type TerminalService,
} from '../../../src/runtime/terminal/terminal-service.ts'
import { MydshJobsRemote } from './jobs-remote.ts'
import { MydshActivityRemote } from './activity-remote.ts'
import { MydshSessionHandoffRemote } from './session-handoff-remote.ts'
import { MydshWorktreeRemote } from './worktree-remote.ts'
import { MydshOrchestrationRemote } from './orchestration-remote.ts'
import { MydshGitHubRemote } from './github-remote.ts'
import type {
  DesktopJobChunk,
  DesktopJobKillResult,
  DesktopJobOutputRead,
  DesktopJobStreamEvent,
  DesktopJobSummary,
} from '../../../src/shared/command-jobs.ts'
import type { DesktopSessionActivity } from '../../../src/shared/notifications.ts'
import type {
  DesktopHandoffBuildRequest,
  DesktopHandoffBuildResult,
  DesktopSessionReadOptions,
  DesktopSessionRefCandidate,
  DesktopSessionSnapshotRead,
} from '../../../src/shared/session-handoff.ts'
import type { DesktopFileReferenceCandidate } from '../../../src/shared/file-references.ts'
import {
  MAX_PROJECT_CHANGED_PATHS,
  type DesktopProjectEvent,
  type DesktopProjectFilesChangedEvent,
} from '../../../src/shared/project-events.ts'
import type {
  DesktopTerminalCreateRequest,
  DesktopTerminalDescriptor,
  DesktopTerminalEvent,
} from '../../../src/shared/terminal.ts'
import type { ProjectTaskLaunch } from '../../../src/shared/project-tasks.ts'

export type {
  ProjectCallPayload,
  ProjectCallResult,
  WorkspaceSessionBaseline,
  DesktopProject,
  ProjectOperation,
  DesktopFileReferenceCandidate,
  DesktopProjectEvent,
  DesktopTerminalCreateRequest,
  DesktopTerminalDescriptor,
  DesktopTerminalEvent,
  ProjectTaskLaunch,
  DesktopManagedProject,
  DesktopProjectDeleteResult,
  DesktopProjectDeleteSessionAction,
  DesktopJobChunk,
  DesktopJobKillResult,
  DesktopJobOutputRead,
  DesktopJobStreamEvent,
  DesktopJobSummary,
  DesktopSessionActivity,
  DesktopHandoffBuildRequest,
  DesktopHandoffBuildResult,
  DesktopSessionReadOptions,
  DesktopSessionRefCandidate,
  DesktopSessionSnapshotRead,
}
export {
  MydshJobsRemote,
  MydshActivityRemote,
  MydshSessionHandoffRemote,
  MydshWorktreeRemote,
  MydshOrchestrationRemote,
  MydshGitHubRemote,
}

export interface Config {
  ripgrepPath: string
  dataDirectory: string
  workDirectory: string
}

/** 归档会话的破坏性操作仅经主进程白名单进入，不直接访问运行时内部索引。 */
export class MydshSessionsRemote extends TypertRemoteService {
  static inject = ['typert', 'sessionController', 'workspaceRegistry']
  constructor(ctx: Context) {
    super(ctx, 'mydshSessions')
  }
  @Remote
  async archiveSession(sessionId: string): Promise<{ archivedSessionIds: string[] }> {
    if (!sessionId || sessionId.length > 512) throw new Error('会话标识无效')
    await this.ctx.sessionController.archiveSession(SessionId(sessionId))
    return { archivedSessionIds: [...this.ctx.workspaceRegistry.archivedSessionIds] }
  }
  @Remote
  async deleteArchivedSession(sessionId: string): Promise<{ archivedSessionIds: string[] }> {
    if (!sessionId || sessionId.length > 512) throw new Error('会话标识无效')
    await this.ctx.sessionController.deleteArchivedSession(SessionId(sessionId))
    return { archivedSessionIds: [...this.ctx.workspaceRegistry.archivedSessionIds] }
  }
}

/** 受管多路径项目注册远程服务：仅经主进程白名单调用，同步维护多路径项目沙箱边界。 */
export class MydshProjectsRemote extends TypertRemoteService {
  static inject = [
    'typert',
    'workspaceRegistry',
    'sessionController',
    'sessionPersistence',
    'sandboxPolicy',
  ]
  private readonly registry: ManagedProjectRegistry
  private readonly workDirectory: string
  constructor(ctx: Context, config: Config) {
    super(ctx, 'mydshProjects')
    this.workDirectory = config.workDirectory
    this.registry = new ManagedProjectRegistry({
      dataDirectory: config.dataDirectory,
      workspaceHost: {
        get archivedSessionIds() {
          return ctx.workspaceRegistry.archivedSessionIds
        },
        list: () => ctx.workspaceRegistry.list(),
        create: (path, title) => ctx.workspaceRegistry.create(path, title),
        delete: id => ctx.workspaceRegistry.delete(WorkspaceId(id)),
      },
      sessionHost: {
        listStoredHeaders: async () =>
          (await ctx.sessionPersistence.list()).map(snapshot => snapshot.header),
        deleteSession: sessionId => ctx.sessionController.deleteSession(SessionId(sessionId)),
        relocateSessionToWorkspace: (sessionId, targetWorkspaceId, targetCwd) =>
          ctx.sessionController.relocateSessionToWorkspace(
            SessionId(sessionId),
            WorkspaceId(targetWorkspaceId),
            targetCwd,
          ),
      },
      onProjectPathsUpdated: async updated => {
        const acp = ctx.get('mydshAcp' as never) as
          | {
              notifyProjectPathsChanged?: (
                target: string | { readonly id: string; readonly paths: readonly string[] },
              ) => Promise<void>
            }
          | undefined
        await acp?.notifyProjectPathsChanged?.({ id: updated.id, paths: updated.paths })
      },
      onProjectDeleted: async (projectId, sessionAction, unsharedPaths) => {
        const acp = ctx.get('mydshAcp' as never) as
          | {
              handleProjectDeleted?: (
                projectId: string,
                action: DesktopProjectDeleteSessionAction,
                unsharedPaths?: readonly string[],
              ) => Promise<void>
            }
          | undefined
        await acp?.handleProjectDeleted?.(projectId, sessionAction, unsharedPaths)
      },
    })
    const unregisterSandboxRoots = ctx.sandboxPolicy.registerWorkspaceRootsProvider(
      (cwd, sessionId) => this.registry.resolveSiblingPaths(cwd, sessionId),
    )
    const unregisterSandboxContext = ctx.sandboxPolicy.registerWorkspaceContextProvider(
      (cwd, sessionId) => this.registry.resolveWorkspaceMountContext(cwd, sessionId),
    )
    const unregisterSessionHook = ctx.sessionController.registerWorkspaceSessionHook(
      async event => {
        if (event.kind === 'delete') {
          await this.registry.detachSession(event.sessionId)
          return
        }
        await this.registry.attachSessionForWorkspacePath({
          workspacePath: event.workspacePath,
          sessionId: event.sessionId,
          sourceSessionId: event.sourceSessionId,
          workDirectory: this.workDirectory,
        })
      },
    )
    ctx.effect(() => () => {
      unregisterSessionHook()
      unregisterSandboxContext()
      unregisterSandboxRoots()
    })
  }
  protected async [Service.init](): Promise<void> {
    // 在 Cordis 服务启动阶段完成项目注册表预热，避免构造函数悬空异步并与 workspaceRegistry 就绪时序对齐。
    await this.registry.list(this.workDirectory).catch(() => undefined)
  }
  @Remote
  list(): Promise<readonly DesktopManagedProject[]> {
    return this.registry.list(this.workDirectory)
  }
  @Remote
  create(name: string, paths: readonly string[]): Promise<DesktopManagedProject> {
    return this.registry.create({
      name: name || undefined,
      paths,
      workDirectory: this.workDirectory,
    })
  }
  @Remote
  update(
    projectId: string,
    name: string | null,
    paths: readonly string[] | null,
  ): Promise<DesktopManagedProject> {
    return this.registry.update({
      projectId,
      name: name ?? undefined,
      paths: paths ?? undefined,
      workDirectory: this.workDirectory,
    })
  }
  @Remote
  reorder(
    projectId: string,
    beforeProjectId: string | null,
  ): Promise<readonly DesktopManagedProject[]> {
    return this.registry.reorder(projectId, beforeProjectId, this.workDirectory)
  }
  @Remote
  setOrder(projectIds: readonly string[]): Promise<readonly DesktopManagedProject[]> {
    return this.registry.setOrder(projectIds, this.workDirectory)
  }
  @Remote
  reorderSession(
    projectId: string,
    sessionId: string,
    beforeSessionId: string | null,
  ): Promise<DesktopManagedProject> {
    return this.registry.reorderSession({
      projectId,
      sessionId,
      beforeSessionId,
      workDirectory: this.workDirectory,
    })
  }
  @Remote
  attachSession(projectId: string, sessionId: string): Promise<DesktopManagedProject> {
    return this.registry.attachSession({
      projectId,
      sessionId,
      workDirectory: this.workDirectory,
    })
  }
  @Remote
  delete(
    projectId: string,
    sessionAction: DesktopProjectDeleteSessionAction,
  ): Promise<DesktopProjectDeleteResult> {
    return this.registry.delete({
      projectId,
      sessionAction,
      workDirectory: this.workDirectory,
    })
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mydshWorkspace: MydshWorkspaceRemote
    mydshTerminal: MydshTerminalRemote
    mydshSessions: MydshSessionsRemote
    mydshProjects: MydshProjectsRemote
    mydshJobs: MydshJobsRemote
    mydshActivity: MydshActivityRemote
    mydshSessionHandoff: MydshSessionHandoffRemote
    mydshWorktree: MydshWorktreeRemote
    mydshOrchestration: MydshOrchestrationRemote
    mydshGitHub: MydshGitHubRemote
  }
}

interface ProjectEventSubscription {
  pending: Map<string, DesktopProjectEvent>
  closed: boolean
  wake: () => void
}

/**
 * 既有桌面文件与 Git 行为由同一个 Runtime 服务实现。
 * sync/clear 只供可信主进程协调，公开 renderer Remote 桥不得放行这两个管理方法。
 */
export class MydshWorkspaceRemote extends TypertRemoteService {
  static inject = ['typert', 'subprocess']
  private readonly workspace: MydshWorkspace
  private readonly gitAi: GitAiService
  private readonly eventSubscriptions = new Set<ProjectEventSubscription>()
  private stopped = false
  get registry(): ProjectAccessRegistry {
    return this.workspace.registry
  }
  constructor(ctx: Context, config: Config) {
    super(ctx, 'mydshWorkspace')
    this.workspace = new MydshWorkspace(config.ripgrepPath)
    const unsubscribeEvents = this.workspace.onEvent(event => this.publishProjectEvent(event))
    this.gitAi = new GitAiService({
      registry: this.registry,
      run: createGitAiRunner(ctx.subprocess),
      llm: () => {
        const llm = ctx.get('llm')
        if (!llm) throw new Error('模型服务不可用')
        return llm
      },
    })
    ctx.on('agent/pre-step', async ({ agent, turn }, next) => {
      const cwd = agent.session.header.cwd
      if (cwd) await this.workspace.reviews.begin(cwd, agent.session.id, turn)
      return next()
    })
    ctx.on('agent/turn-settled', async ({ agent, turn }) => {
      const cwd = agent.session.header.cwd
      if (cwd) {
        await this.workspace.reviews.end(cwd, agent.session.id, turn)
        this.workspace.notifyAgentTurn(cwd)
      }
    })
    ctx.effect(() => async () => {
      this.stopped = true
      unsubscribeEvents()
      for (const subscription of this.eventSubscriptions) {
        subscription.closed = true
        subscription.pending.clear()
        subscription.wake()
      }
      this.eventSubscriptions.clear()
      await this.gitAi.dispose()
      this.workspace.dispose()
    })
  }
  private mergeFilesEvent(
    existing: DesktopProjectFilesChangedEvent | undefined,
    incoming: DesktopProjectFilesChangedEvent,
  ): DesktopProjectFilesChangedEvent {
    if (existing === undefined) return incoming
    let reason: DesktopProjectFilesChangedEvent['reason'] = 'editor-save'
    if (existing.reason === 'agent-turn' || incoming.reason === 'agent-turn') reason = 'agent-turn'
    else if (existing.reason === 'watcher' || incoming.reason === 'watcher') reason = 'watcher'
    if (existing.overflow || incoming.overflow) {
      return { ...incoming, paths: [], overflow: true, reason }
    }
    const merged = new Set([...existing.paths, ...incoming.paths])
    if (merged.size > MAX_PROJECT_CHANGED_PATHS) {
      return { ...incoming, paths: [], overflow: true, reason }
    }
    return { ...incoming, paths: [...merged], overflow: false, reason }
  }
  private publishProjectEvent(event: DesktopProjectEvent): void {
    const key = `${event.type}:${event.projectId}`
    for (const subscription of this.eventSubscriptions) {
      const existing = subscription.pending.get(key)
      if (event.type === 'git-changed') {
        const previousScope = existing?.type === 'git-changed' ? existing.scope : null
        const scope = previousScope === 'refs' || event.scope === 'refs' ? 'refs' : event.scope
        subscription.pending.set(key, { ...event, scope })
      } else {
        const previous = existing?.type === 'files-changed' ? existing : undefined
        subscription.pending.set(key, this.mergeFilesEvent(previous, event))
      }
      subscription.wake()
    }
  }
  @Remote
  sync(
    sessions: WorkspaceSessionBaseline,
    roots: readonly string[],
  ): Promise<readonly DesktopProject[]> {
    return this.workspace.sync(sessions, roots)
  }
  @Remote
  call(
    projectId: string,
    operation: ProjectOperation,
    payload: ProjectCallPayload,
    signal: AbortSignal,
  ): Promise<ProjectCallResult> {
    if (isGitAiOperation(operation)) return this.gitAi.call(projectId, operation, payload, signal)
    return this.workspace.call(projectId, operation, payload)
  }
  @Remote
  resolveDroppedFiles(
    projectId: string,
    paths: readonly string[],
  ): Promise<readonly DesktopFileReferenceCandidate[]> {
    return this.workspace.resolveDroppedFiles(projectId, paths)
  }
  @Remote
  async clear(): Promise<boolean> {
    await this.gitAi.dispose()
    this.workspace.clear()
    return true
  }

  /** 订阅项目 Git 变更流；按 projectId 合并高频事件，避免构建风暴导致队列积压或断流。 */
  @Remote({ mode: 'stream' })
  async *events(signal: AbortSignal): AsyncIterable<DesktopProjectEvent> {
    signal.throwIfAborted()
    if (this.stopped || this.eventSubscriptions.size >= 8)
      throw new Error('项目事件服务已停止或订阅数超过上限')
    const subscription: ProjectEventSubscription = {
      pending: new Map(),
      closed: false,
      wake: () => {},
    }
    const abort = () => {
      subscription.closed = true
      subscription.wake()
    }
    this.eventSubscriptions.add(subscription)
    signal.addEventListener('abort', abort, { once: true })
    try {
      while (!signal.aborted && !subscription.closed) {
        const next = subscription.pending.entries().next()
        if (!next.done) {
          const [projectId, event] = next.value
          subscription.pending.delete(projectId)
          yield event
        } else {
          // 同一订阅逐项消费，队列为空时等待下次项目变更或取消信号。
          // oxlint-disable-next-line no-await-in-loop
          await new Promise<void>(resolve => {
            subscription.wake = resolve
          })
        }
      }
    } finally {
      signal.removeEventListener('abort', abort)
      this.eventSubscriptions.delete(subscription)
      subscription.pending.clear()
    }
  }
}

interface EventSubscription {
  queue: DesktopTerminalEvent[]
  head: number
  characters: number
  failure?: Error
  closed: boolean
  wake: () => void
}

/** PTY 输出按订阅分别排队；超过积压上限明确终止流，避免无声截断终端内容。 */
export class MydshTerminalRemote extends TypertRemoteService {
  static inject = ['typert', 'mydshWorkspace', 'subprocess']
  private readonly service: TerminalService
  private readonly subscriptions = new Set<EventSubscription>()
  private stopped = false
  constructor(ctx: Context) {
    super(ctx, 'mydshTerminal')
    this.service = createTerminalService({
      processFactory: managedTerminalFactory(ctx.subprocess),
      resolveProjectDirectory: projectId =>
        ctx.mydshWorkspace.registry.resolveProjectDirectory(projectId),
      onEvent: event => this.publish(event),
    })
    ctx.effect(() => async () => {
      this.stopped = true
      for (const subscription of this.subscriptions) {
        subscription.closed = true
        subscription.wake()
      }
      this.subscriptions.clear()
      await this.service.dispose()
    })
  }
  private requireOwner(ownerId: number): void {
    if (!Number.isSafeInteger(ownerId) || ownerId <= 0) throw new Error('终端窗口标识无效')
    if (this.stopped) throw new Error('终端服务已经停止')
  }
  private publish(event: DesktopTerminalEvent): void {
    for (const subscription of this.subscriptions) {
      const characters = event.type === 'data' ? event.data.length : 0
      const pendingLength = subscription.queue.length - subscription.head
      if (pendingLength >= 1024 || subscription.characters + characters > 2 * 1024 * 1024) {
        subscription.failure = new Error('终端输出积压超过上限，请重新连接终端视图')
        subscription.queue.length = 0
        subscription.head = 0
        subscription.closed = true
        this.subscriptions.delete(subscription)
      } else {
        subscription.queue.push(event)
        subscription.characters += characters
      }
      subscription.wake()
    }
  }
  @Remote
  create(
    ownerId: number,
    request: DesktopTerminalCreateRequest,
    task: ProjectTaskLaunch | null,
  ): Promise<DesktopTerminalDescriptor> {
    this.requireOwner(ownerId)
    return this.service.create(ownerId, request, task ?? undefined)
  }
  @Remote
  ready(ownerId: number, id: string): boolean {
    this.requireOwner(ownerId)
    this.service.ready(ownerId, id)
    return true
  }
  @Remote
  async write(ownerId: number, id: string, input: string): Promise<boolean> {
    this.requireOwner(ownerId)
    await this.service.write(ownerId, id, input)
    return true
  }
  @Remote
  async resize(ownerId: number, id: string, columns: number, rows: number): Promise<boolean> {
    this.requireOwner(ownerId)
    await this.service.resize(ownerId, id, columns, rows)
    return true
  }
  @Remote
  async close(ownerId: number, id: string): Promise<boolean> {
    this.requireOwner(ownerId)
    await this.service.close(ownerId, id)
    return true
  }

  /** 取消只释放本次订阅；PTY 的创建与关闭仍由明确操作控制。 */
  @Remote({ mode: 'stream' })
  async *events(signal: AbortSignal): AsyncIterable<DesktopTerminalEvent> {
    signal.throwIfAborted()
    if (this.stopped || this.subscriptions.size >= 8)
      throw new Error('终端事件服务已停止或订阅数超过上限')
    const subscription: EventSubscription = {
      queue: [],
      head: 0,
      characters: 0,
      closed: false,
      wake: () => {},
    }
    const abort = () => {
      subscription.closed = true
      subscription.wake()
    }
    this.subscriptions.add(subscription)
    signal.addEventListener('abort', abort, { once: true })
    try {
      while (!signal.aborted && !subscription.closed) {
        if (subscription.head < subscription.queue.length) {
          const event = subscription.queue[subscription.head++]!
          if (subscription.head >= 64 && subscription.head * 2 >= subscription.queue.length) {
            subscription.queue = subscription.queue.slice(subscription.head)
            subscription.head = 0
          }
          if (event.type === 'data') subscription.characters -= event.data.length
          yield event
        } else {
          // 同一订阅逐项消费，空队列需要等待下一次输出或取消。
          // oxlint-disable-next-line no-await-in-loop
          await new Promise<void>(resolve => {
            subscription.wake = resolve
          })
        }
      }
      if (subscription.failure) throw subscription.failure
    } finally {
      signal.removeEventListener('abort', abort)
      this.subscriptions.delete(subscription)
      subscription.queue.length = 0
      subscription.head = 0
    }
  }
}

export const name = 'mydsh-desktop-services'
export const inject = ['typert']
/** 外层注册生成的 TYPERT 后分两阶段装配并等待全部子服务就绪，确保基础服务先提供再启动依赖型子服务。 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const baseFibers = [
    ctx.plugin(MydshWorkspaceRemote, config),
    ctx.plugin(MydshSessionsRemote),
    ctx.plugin(MydshProjectsRemote, config),
    ctx.plugin(MydshJobsRemote),
    ctx.plugin(MydshActivityRemote),
    ctx.plugin(MydshSessionHandoffRemote),
    ctx.plugin(MydshOrchestrationRemote, config),
  ]
  await Promise.all(baseFibers.map(fiber => fiber.await()))
  const dependentFibers = [
    ctx.plugin(MydshTerminalRemote),
    ctx.plugin(MydshWorktreeRemote),
    ctx.plugin(MydshGitHubRemote),
  ]
  await Promise.all(dependentFibers.map(fiber => fiber.await()))
}
