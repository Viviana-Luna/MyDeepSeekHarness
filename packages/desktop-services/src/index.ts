/**
 * MyDSH 桌面业务服务装配入口：运行在后台 Runtime，负责向 Cordis 与 Typert 暴露工作区、
 * 终端 PTY、会话、多路径项目、命令任务、Worktree、编排、GitHub、Skills 及 MCP 等全部远程服务。
 * 各远程服务的订阅流、文件监听与 PTY 句柄均绑定在 Cordis `ctx.effect()` 生命周期上，随服务停用释放。
 */
import { type Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-subprocess'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { managedTerminalFactory } from '../../../src/runtime/terminal/managed-terminal.ts'
import {
  createTerminalService,
  type TerminalService,
} from '../../../src/runtime/terminal/terminal-service.ts'
import type {
  ProjectCallPayload,
  ProjectCallResult,
  WorkspaceSessionBaseline,
} from '../../../src/runtime/workspace/contracts.ts'
import { createGitAiRunner } from '../../../src/runtime/workspace/git-ai-process.ts'
import {
  MydshWorkspace,
  type DesktopProject,
  type ProjectOperation,
} from '../../../src/runtime/workspace/index.ts'
import type { ProjectAccessRegistry } from '../../../src/runtime/workspace/project-service.ts'
import type {
  DesktopJobChunk,
  DesktopJobKillResult,
  DesktopJobOutputRead,
  DesktopJobStreamEvent,
  DesktopJobSummary,
} from '../../../src/shared/command-jobs.ts'
import type { DesktopFileReferenceCandidate } from '../../../src/shared/file-references.ts'
import { isGitAiOperation } from '../../../src/shared/git-ai-validation.ts'
import type { DesktopSessionActivity } from '../../../src/shared/notifications.ts'
import {
  MAX_PROJECT_CHANGED_PATHS,
  type DesktopProjectEvent,
  type DesktopProjectFilesChangedEvent,
} from '../../../src/shared/project-events.ts'
import type { ProjectTaskLaunch } from '../../../src/shared/project-tasks.ts'
import type {
  DesktopManagedProject,
  DesktopProjectDeleteResult,
  DesktopProjectDeleteSessionAction,
} from '../../../src/shared/projects.ts'
import type {
  DesktopHandoffBuildRequest,
  DesktopHandoffBuildResult,
  DesktopSessionReadOptions,
  DesktopSessionRefCandidate,
  DesktopSessionSnapshotRead,
} from '../../../src/shared/session-handoff.ts'
import type {
  ManagedSkillDetail,
  ManagedSkillEntry,
  ManagedSkillListResult,
  ManagedSkillSource,
  ManagedSkillToggleResult,
  McpDiscoveredTool,
  McpServerPublicConfig,
  McpServerRemoveResult,
  McpServerRuntimeStatus,
  McpServerSaveInput,
  McpServerViewItem,
  McpTransport,
} from '../../../src/shared/skills-mcp.ts'
import type {
  DesktopTerminalCreateRequest,
  DesktopTerminalDescriptor,
  DesktopTerminalEvent,
} from '../../../src/shared/terminal.ts'
import { MydshActivityRemote } from './activity-remote.ts'
import { GitAiService } from './git-ai-service.ts'
import { MydshGitHubRemote } from './github-remote.ts'
import { MydshJobsRemote } from './jobs-remote.ts'
import { MydshMcpRemote } from './mcp-remote.ts'
import { MydshOrchestrationRemote } from './orchestration-remote.ts'
import { MydshProjectsRemote } from './projects-remote.ts'
import { MydshSessionHandoffRemote } from './session-handoff-remote.ts'
import { MydshSessionsRemote } from './sessions-remote.ts'
import { MydshSkillsRemote } from './skills-remote.ts'
import { MydshWorktreeRemote } from './worktree-remote.ts'

export type {
  DesktopFileReferenceCandidate,
  DesktopHandoffBuildRequest,
  DesktopHandoffBuildResult,
  DesktopJobChunk,
  DesktopJobKillResult,
  DesktopJobOutputRead,
  DesktopJobStreamEvent,
  DesktopJobSummary,
  DesktopManagedProject,
  DesktopProject,
  DesktopProjectDeleteResult,
  DesktopProjectDeleteSessionAction,
  DesktopProjectEvent,
  DesktopSessionActivity,
  DesktopSessionReadOptions,
  DesktopSessionRefCandidate,
  DesktopSessionSnapshotRead,
  DesktopTerminalCreateRequest,
  DesktopTerminalDescriptor,
  DesktopTerminalEvent,
  ManagedSkillDetail,
  ManagedSkillEntry,
  ManagedSkillListResult,
  ManagedSkillSource,
  ManagedSkillToggleResult,
  McpDiscoveredTool,
  McpServerPublicConfig,
  McpServerRemoveResult,
  McpServerRuntimeStatus,
  McpServerSaveInput,
  McpServerViewItem,
  McpTransport,
  ProjectCallPayload,
  ProjectCallResult,
  ProjectOperation,
  ProjectTaskLaunch,
  WorkspaceSessionBaseline,
}

export {
  MydshActivityRemote,
  MydshGitHubRemote,
  MydshJobsRemote,
  MydshMcpRemote,
  MydshOrchestrationRemote,
  MydshProjectsRemote,
  MydshSessionHandoffRemote,
  MydshSessionsRemote,
  MydshSkillsRemote,
  MydshWorktreeRemote,
}

/** 桌面业务服务装配配置，由后台入口注入随包工具与隔离数据路径。 */
export interface Config {
  ripgrepPath: string
  dataDirectory: string
  workDirectory: string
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
    mydshSkills: MydshSkillsRemote
    mydshMcpRemote: MydshMcpRemote
  }
}

const MAX_EVENT_SUBSCRIPTIONS = 8
const MAX_TERMINAL_QUEUE_ITEMS = 1024
const MAX_TERMINAL_QUEUE_CHARS = 2 * 1024 * 1024
const TERMINAL_COMPACT_HEAD_THRESHOLD = 64

interface CoalescedProjectStream {
  readonly pending: Map<string, DesktopProjectEvent>
  closed: boolean
  wake: () => void
}

function coalesceFilesChangedEvent(
  existing: DesktopProjectFilesChangedEvent | undefined,
  incoming: DesktopProjectFilesChangedEvent,
): DesktopProjectFilesChangedEvent {
  if (existing === undefined) return incoming

  let reason: DesktopProjectFilesChangedEvent['reason'] = 'editor-save'
  if (existing.reason === 'agent-turn' || incoming.reason === 'agent-turn') {
    reason = 'agent-turn'
  } else if (existing.reason === 'watcher' || incoming.reason === 'watcher') {
    reason = 'watcher'
  }

  if (existing.overflow || incoming.overflow) {
    return { ...incoming, paths: [], overflow: true, reason }
  }
  const combinedPaths = new Set([...existing.paths, ...incoming.paths])
  if (combinedPaths.size > MAX_PROJECT_CHANGED_PATHS) {
    return { ...incoming, paths: [], overflow: true, reason }
  }
  return { ...incoming, paths: [...combinedPaths], overflow: false, reason }
}

class ProjectEventHub {
  private readonly subscribers = new Set<CoalescedProjectStream>()
  private stopped = false

  publish(event: DesktopProjectEvent): void {
    const bucketKey = `${event.type}:${event.projectId}`
    for (const subscriber of this.subscribers) {
      const existing = subscriber.pending.get(bucketKey)
      if (event.type === 'git-changed') {
        const prevScope = existing?.type === 'git-changed' ? existing.scope : null
        const scope = prevScope === 'refs' || event.scope === 'refs' ? 'refs' : event.scope
        subscriber.pending.set(bucketKey, { ...event, scope })
      } else {
        const prevFiles = existing?.type === 'files-changed' ? existing : undefined
        subscriber.pending.set(bucketKey, coalesceFilesChangedEvent(prevFiles, event))
      }
      subscriber.wake()
    }
  }

  async *subscribe(signal: AbortSignal): AsyncIterable<DesktopProjectEvent> {
    signal.throwIfAborted()
    if (this.stopped || this.subscribers.size >= MAX_EVENT_SUBSCRIPTIONS) {
      throw new Error('项目事件服务已停止或订阅数超过上限')
    }
    const stream: CoalescedProjectStream = {
      pending: new Map(),
      closed: false,
      wake: () => {},
    }
    const handleAbort = () => {
      stream.closed = true
      stream.wake()
    }
    this.subscribers.add(stream)
    signal.addEventListener('abort', handleAbort, { once: true })

    try {
      while (!signal.aborted && !stream.closed) {
        const nextEntry = stream.pending.entries().next()
        if (!nextEntry.done) {
          const [key, event] = nextEntry.value
          stream.pending.delete(key)
          yield event
        } else {
          // 按单订阅串行拉取，空队列时挂起等待下次变更或取消信号。
          // oxlint-disable-next-line no-await-in-loop
          await new Promise<void>(resolve => {
            stream.wake = resolve
          })
        }
      }
    } finally {
      signal.removeEventListener('abort', handleAbort)
      this.subscribers.delete(stream)
      stream.pending.clear()
    }
  }

  closeAll(): void {
    this.stopped = true
    for (const subscriber of this.subscribers) {
      subscriber.closed = true
      subscriber.pending.clear()
      subscriber.wake()
    }
    this.subscribers.clear()
  }
}

interface BoundedTerminalStream {
  queue: DesktopTerminalEvent[]
  head: number
  bufferedChars: number
  failure?: Error
  closed: boolean
  wake: () => void
}

class TerminalEventHub {
  private readonly subscribers = new Set<BoundedTerminalStream>()
  private stopped = false

  get isStopped(): boolean {
    return this.stopped
  }

  publish(event: DesktopTerminalEvent): void {
    const charDelta = event.type === 'data' ? event.data.length : 0
    for (const subscriber of this.subscribers) {
      const pendingItems = subscriber.queue.length - subscriber.head
      const exceedsQuota =
        pendingItems >= MAX_TERMINAL_QUEUE_ITEMS ||
        subscriber.bufferedChars + charDelta > MAX_TERMINAL_QUEUE_CHARS
      if (exceedsQuota) {
        subscriber.failure = new Error('终端输出积压超过上限，请重新连接终端视图')
        subscriber.queue.length = 0
        subscriber.head = 0
        subscriber.closed = true
        this.subscribers.delete(subscriber)
      } else {
        subscriber.queue.push(event)
        subscriber.bufferedChars += charDelta
      }
      subscriber.wake()
    }
  }

  async *subscribe(signal: AbortSignal): AsyncIterable<DesktopTerminalEvent> {
    signal.throwIfAborted()
    if (this.stopped || this.subscribers.size >= MAX_EVENT_SUBSCRIPTIONS) {
      throw new Error('终端事件服务已停止或订阅数超过上限')
    }
    const stream: BoundedTerminalStream = {
      queue: [],
      head: 0,
      bufferedChars: 0,
      closed: false,
      wake: () => {},
    }
    const handleAbort = () => {
      stream.closed = true
      stream.wake()
    }
    this.subscribers.add(stream)
    signal.addEventListener('abort', handleAbort, { once: true })

    try {
      while (!signal.aborted && !stream.closed) {
        if (stream.head < stream.queue.length) {
          const event = stream.queue[stream.head]!
          stream.head += 1
          if (
            stream.head >= TERMINAL_COMPACT_HEAD_THRESHOLD &&
            stream.head * 2 >= stream.queue.length
          ) {
            stream.queue = stream.queue.slice(stream.head)
            stream.head = 0
          }
          if (event.type === 'data') stream.bufferedChars -= event.data.length
          yield event
        } else {
          // 按单订阅串行拉取，队列为空时等待下次 PTY 输出或取消信号。
          // oxlint-disable-next-line no-await-in-loop
          await new Promise<void>(resolve => {
            stream.wake = resolve
          })
        }
      }
      if (stream.failure) throw stream.failure
    } finally {
      signal.removeEventListener('abort', handleAbort)
      this.subscribers.delete(stream)
      stream.queue.length = 0
      stream.head = 0
    }
  }

  closeAll(): void {
    this.stopped = true
    for (const subscriber of this.subscribers) {
      subscriber.closed = true
      subscriber.wake()
    }
    this.subscribers.clear()
  }
}

/**
 * 桌面项目工作区远程服务：统一托管已授权项目的文件、Git、索引、AI 提交及实时变更事件流。
 * `sync` 与 `clear` 仅供可信主进程维护项目基线，不得经公开 renderer Remote 桥放行。
 */
export class MydshWorkspaceRemote extends TypertRemoteService {
  static inject = ['typert', 'subprocess']
  private readonly workspace: MydshWorkspace
  private readonly gitAi: GitAiService
  private readonly eventHub = new ProjectEventHub()

  /** 返回当前后台唯一项目访问授权注册表，供同进程其余桌面服务查询已授权项目目录。 */
  get registry(): ProjectAccessRegistry {
    return this.workspace.registry
  }

  constructor(ctx: Context, config: Config) {
    super(ctx, 'mydshWorkspace')
    this.workspace = new MydshWorkspace(config.ripgrepPath)
    const unsubscribeWorkspace = this.workspace.onEvent(event => this.eventHub.publish(event))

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
      unsubscribeWorkspace()
      this.eventHub.closeAll()
      await this.gitAi.dispose()
      this.workspace.dispose()
    })
  }

  /** 由可信主进程同步已授权项目根目录与会话基线，返回规范项目描述符列表。 */
  @Remote
  sync(
    sessions: WorkspaceSessionBaseline,
    roots: readonly string[],
  ): Promise<readonly DesktopProject[]> {
    return this.workspace.sync(sessions, roots)
  }

  /** 在指定已授权项目范围内执行文件、Git、索引或 AI 提交操作。 */
  @Remote
  call(
    projectId: string,
    operation: ProjectOperation,
    payload: ProjectCallPayload,
    signal: AbortSignal,
  ): Promise<ProjectCallResult> {
    if (isGitAiOperation(operation)) {
      return this.gitAi.call(projectId, operation, payload, signal)
    }
    return this.workspace.call(projectId, operation, payload)
  }

  /** 校验用户拖入的项目内文件路径，拒绝越界路径、目录与符号链接。 */
  @Remote
  resolveDroppedFiles(
    projectId: string,
    paths: readonly string[],
  ): Promise<readonly DesktopFileReferenceCandidate[]> {
    return this.workspace.resolveDroppedFiles(projectId, paths)
  }

  /** 撤销全部项目授权并释放索引与 AI 提交临时状态；仅限主进程管理流程调用。 */
  @Remote
  async clear(): Promise<boolean> {
    await this.gitAi.dispose()
    this.workspace.clear()
    return true
  }

  /** 订阅项目文件与 Git 变更事件流，按 `projectId` 合并高频变更防止队列积压。 */
  @Remote({ mode: 'stream' })
  events(signal: AbortSignal): AsyncIterable<DesktopProjectEvent> {
    return this.eventHub.subscribe(signal)
  }
}

/**
 * 桌面受管终端远程服务：按主进程窗口标识隔离管理 PTY 生命周期并广播有界输出事件流。
 * 取消订阅只结束当前流；所有 PTY 实例在服务停用时统一销毁。
 */
export class MydshTerminalRemote extends TypertRemoteService {
  static inject = ['typert', 'mydshWorkspace', 'subprocess']
  private readonly terminalService: TerminalService
  private readonly eventHub = new TerminalEventHub()

  constructor(ctx: Context) {
    super(ctx, 'mydshTerminal')
    this.terminalService = createTerminalService({
      processFactory: managedTerminalFactory(ctx.subprocess),
      resolveProjectDirectory: projectId =>
        ctx.mydshWorkspace.registry.resolveProjectDirectory(projectId),
      onEvent: event => this.eventHub.publish(event),
    })
    ctx.effect(() => async () => {
      this.eventHub.closeAll()
      await this.terminalService.dispose()
    })
  }

  private assertOwnerReady(ownerId: number): void {
    if (!Number.isSafeInteger(ownerId) || ownerId <= 0) {
      throw new Error('终端窗口标识无效')
    }
    if (this.eventHub.isStopped) {
      throw new Error('终端服务已经停止')
    }
  }

  /** 为指定窗口创建受管终端实例，可选携带项目任务启动参数。 */
  @Remote
  create(
    ownerId: number,
    request: DesktopTerminalCreateRequest,
    task: ProjectTaskLaunch | null,
  ): Promise<DesktopTerminalDescriptor> {
    this.assertOwnerReady(ownerId)
    return this.terminalService.create(ownerId, request, task ?? undefined)
  }

  /** 通知后台前端终端视图已完成挂载，开始释放首屏缓冲输出。 */
  @Remote
  ready(ownerId: number, id: string): boolean {
    this.assertOwnerReady(ownerId)
    this.terminalService.ready(ownerId, id)
    return true
  }

  /** 向指定窗口拥有的运行中终端写入用户输入。 */
  @Remote
  async write(ownerId: number, id: string, input: string): Promise<boolean> {
    this.assertOwnerReady(ownerId)
    await this.terminalService.write(ownerId, id, input)
    return true
  }

  /** 调整指定终端的行列尺寸。 */
  @Remote
  async resize(ownerId: number, id: string, columns: number, rows: number): Promise<boolean> {
    this.assertOwnerReady(ownerId)
    await this.terminalService.resize(ownerId, id, columns, rows)
    return true
  }

  /** 关闭指定终端并回收底层 PTY 子进程。 */
  @Remote
  async close(ownerId: number, id: string): Promise<boolean> {
    this.assertOwnerReady(ownerId)
    await this.terminalService.close(ownerId, id)
    return true
  }

  /** 订阅终端事件流；队列超限时以错误终止流，不静默截断输出。 */
  @Remote({ mode: 'stream' })
  events(signal: AbortSignal): AsyncIterable<DesktopTerminalEvent> {
    return this.eventHub.subscribe(signal)
  }
}

/** Cordis 桌面业务聚合插件标识名。 */
export const name = 'mydsh-desktop-services'

/** 桌面业务聚合插件依赖的宿主服务列表。 */
export const inject = ['typert']

/**
 * 分两阶段挂载并等待全部桌面业务远程服务就绪：先装配基础与工作区服务，
 * 再装配依赖 `mydshWorkspace` / `mydshProjects` 的终端、Worktree 与 GitHub 服务。
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const foundationFibers = [
    ctx.plugin(MydshWorkspaceRemote, config),
    ctx.plugin(MydshSessionsRemote),
    ctx.plugin(MydshProjectsRemote, config),
    ctx.plugin(MydshJobsRemote),
    ctx.plugin(MydshActivityRemote),
    ctx.plugin(MydshSessionHandoffRemote),
    ctx.plugin(MydshOrchestrationRemote, config),
    ctx.plugin(MydshSkillsRemote, config),
    ctx.plugin(MydshMcpRemote),
  ]
  await Promise.all(foundationFibers.map(fiber => fiber.await()))

  const dependentFibers = [
    ctx.plugin(MydshTerminalRemote),
    ctx.plugin(MydshWorktreeRemote),
    ctx.plugin(MydshGitHubRemote),
  ]
  await Promise.all(dependentFibers.map(fiber => fiber.await()))
}
