/**
 * 后台与命令任务观测 Remote 服务：运行在 MyDSH 后台 Runtime 进程。
 * 监听 `ctx.jobs` 全量生命周期与输出事件，为桌面只读观察标签与后台命令列表提供
 * 绝对偏移非消费式输出读取（绝不移动模型消费游标）与经确认的受控任务终止能力。
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {
  DesktopJobChannel,
  DesktopJobKillResult,
  DesktopJobOutputRead,
  DesktopJobStatus,
  DesktopJobStreamEvent,
  DesktopJobSummary,
} from '../../../src/shared/command-jobs.ts'
import { RetainedJobOutputCache } from './retained-job-output.ts'

interface RuntimeJobView {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly owner?: string
  readonly status: DesktopJobStatus
  readonly progress?: string
  readonly detail?: string
  readonly exitCode?: number
  readonly startedAt: number
  readonly finishedAt?: number
  readonly output: { readonly total: number; readonly earliest: number }
}

interface RuntimeJobChunk {
  readonly at: number
  readonly text: string
  readonly channel?: DesktopJobChannel
  readonly gapBefore?: true
}

interface RuntimeJobEvent {
  readonly type: 'registered' | 'progress' | 'stopping' | 'settled' | 'removed' | 'output'
  readonly job?: RuntimeJobView
  readonly id?: string
  readonly total?: number
}

interface RuntimeJobRegistry {
  list(caller?: string): RuntimeJobView[]
  readAt(
    id: string,
    from: number,
    caller?: string,
  ): { readonly chunks: readonly RuntimeJobChunk[]; readonly next: number; readonly lossy: boolean }
  kill(id: string, caller?: string, reason?: string): 'requested' | 'already-finished'
  readonly events: {
    subscribe(
      filter: { readonly owners: 'all' },
      listener: (event: RuntimeJobEvent) => void,
    ): () => void
  }
}

interface RuntimeAgentRegistry {
  list(): readonly {
    readonly id: string
    readonly session?: {
      readonly events?: readonly { readonly type?: string; readonly data?: unknown }[]
    }
  }[]
  get(id: string):
    | {
        readonly session?: {
          readonly events?: readonly { readonly type?: string; readonly data?: unknown }[]
        }
      }
    | undefined
}

interface JobSubscription {
  readonly pendingLifecycle: DesktopJobStreamEvent[]
  readonly pendingOutputs: Map<string, number>
  closed: boolean
  wake: () => void
}

function resolveToolCallForJob(
  agents: RuntimeAgentRegistry | undefined,
  owner: string | undefined,
  jobId: string,
): { readonly callId?: string; readonly rootCallId?: string } {
  if (agents === undefined || owner === undefined) return {}
  const events = agents.get(owner)?.session?.events
  if (!Array.isArray(events)) return {}
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const entry = events[index]
    if (entry?.type !== 'job/registered' || typeof entry.data !== 'object' || entry.data === null) {
      continue
    }
    const data = entry.data as {
      readonly jobId?: unknown
      readonly toolCall?: { readonly callId?: unknown; readonly rootCallId?: unknown }
    }
    if (data.jobId !== jobId) continue
    return {
      ...(typeof data.toolCall?.callId === 'string' ? { callId: data.toolCall.callId } : {}),
      ...(typeof data.toolCall?.rootCallId === 'string'
        ? { rootCallId: data.toolCall.rootCallId }
        : {}),
    }
  }
  return {}
}

function toDesktopJobSummary(
  view: RuntimeJobView,
  toolCall: { readonly callId?: string; readonly rootCallId?: string },
): DesktopJobSummary {
  return {
    id: view.id,
    kind: view.kind,
    label: view.label,
    ...(view.owner === undefined ? {} : { owner: view.owner }),
    ...(toolCall.callId === undefined ? {} : { callId: toolCall.callId }),
    ...(toolCall.rootCallId === undefined ? {} : { rootCallId: toolCall.rootCallId }),
    status: view.status,
    ...(view.progress === undefined ? {} : { progress: view.progress }),
    ...(view.detail === undefined ? {} : { detail: view.detail }),
    ...(view.exitCode === undefined ? {} : { exitCode: view.exitCode }),
    startedAt: view.startedAt,
    ...(view.finishedAt === undefined ? {} : { finishedAt: view.finishedAt }),
    outputTotal: view.output.total,
    outputEarliest: view.output.earliest,
  }
}

function nextQueuedEvent(subscription: JobSubscription): DesktopJobStreamEvent | null {
  if (subscription.pendingLifecycle.length > 0) {
    return subscription.pendingLifecycle.shift() ?? null
  }
  const outputEntry = subscription.pendingOutputs.entries().next()
  if (!outputEntry.done) {
    const [id, total] = outputEntry.value
    subscription.pendingOutputs.delete(id)
    return { type: 'output', id, total }
  }
  return null
}

/** 仅向可信主进程暴露的后台任务观测与受控终止 Remote 服务。 */
export class MydshJobsRemote extends TypertRemoteService {
  static inject = ['typert']
  private readonly tracked = new Map<string, DesktopJobSummary>()
  private readonly retainedOutputs = new RetainedJobOutputCache()
  private readonly toolCallCache = new Map<
    string,
    { readonly callId?: string; readonly rootCallId?: string }
  >()
  private readonly subscriptions = new Set<JobSubscription>()
  private jobsService: RuntimeJobRegistry | undefined
  private stopped = false

  constructor(ctx: Context) {
    super(ctx, 'mydshJobs')
    ctx.inject(['jobs' as never], scope => {
      const registry = scope.get('jobs' as never) as RuntimeJobRegistry | undefined
      if (registry === undefined) return
      this.attachRegistry(scope, registry)
    })
    ctx.effect(() => () => {
      this.stopped = true
      for (const subscription of this.subscriptions) {
        subscription.closed = true
        subscription.wake()
      }
      this.subscriptions.clear()
      this.tracked.clear()
      this.retainedOutputs.clear()
      this.toolCallCache.clear()
      this.jobsService = undefined
    })
  }

  private attachRegistry(scope: Context, registry: RuntimeJobRegistry): void {
    this.jobsService = registry
    this.seedExistingJobs(scope, registry)
    const unsubscribe = registry.events.subscribe({ owners: 'all' }, event => {
      this.handleJobEvent(scope, event)
    })
    scope.effect(() => () => {
      unsubscribe()
      if (this.jobsService === registry) this.jobsService = undefined
    })
  }

  private seedExistingJobs(scope: Context, registry: RuntimeJobRegistry): void {
    const agents = scope.get('agents' as never) as RuntimeAgentRegistry | undefined
    const seen = new Set<string>()
    const callers: (string | undefined)[] = [undefined, ...(agents?.list().map(a => a.id) ?? [])]
    for (const caller of callers) {
      for (const view of registry.list(caller)) {
        if (seen.has(view.id)) continue
        seen.add(view.id)
        const toolCall = resolveToolCallForJob(agents, view.owner, view.id)
        this.toolCallCache.set(view.id, toolCall)
        this.tracked.set(view.id, toDesktopJobSummary(view, toolCall))
      }
    }
    this.broadcast({ type: 'snapshot', jobs: this.snapshotList() })
  }

  private handleJobEvent(scope: Context, event: RuntimeJobEvent): void {
    if (event.type === 'output') {
      if (typeof event.id !== 'string' || typeof event.total !== 'number') return
      const existing = this.tracked.get(event.id)
      if (existing !== undefined) {
        this.tracked.set(event.id, { ...existing, outputTotal: event.total })
      }
      this.broadcastOutput(event.id, event.total)
      return
    }
    if (event.job === undefined) return
    if (event.type === 'settled') {
      this.captureRetainedOutput(event.job.id, event.job.owner)
    }
    if (event.type === 'removed') {
      this.captureRetainedOutput(event.job.id, event.job.owner)
      this.tracked.delete(event.job.id)
      this.toolCallCache.delete(event.job.id)
      this.broadcast({ type: 'removed', id: event.job.id })
      return
    }
    let toolCall = this.toolCallCache.get(event.job.id)
    if (toolCall === undefined || toolCall.callId === undefined) {
      const agents = scope.get('agents' as never) as RuntimeAgentRegistry | undefined
      toolCall = resolveToolCallForJob(agents, event.job.owner, event.job.id)
      this.toolCallCache.set(event.job.id, toolCall)
    }
    const summary = toDesktopJobSummary(event.job, toolCall)
    this.tracked.set(summary.id, summary)
    this.broadcast({ type: 'upsert', job: summary })
  }

  private snapshotList(): DesktopJobSummary[] {
    return [...this.tracked.values()].toSorted((a, b) => b.startedAt - a.startedAt)
  }

  private broadcast(event: DesktopJobStreamEvent): void {
    for (const subscription of this.subscriptions) {
      if (subscription.pendingLifecycle.length >= 256) {
        subscription.pendingLifecycle.length = 0
        subscription.pendingLifecycle.push({ type: 'snapshot', jobs: this.snapshotList() })
      } else {
        subscription.pendingLifecycle.push(event)
      }
      subscription.wake()
    }
  }

  private broadcastOutput(id: string, total: number): void {
    for (const subscription of this.subscriptions) {
      subscription.pendingOutputs.set(id, total)
      subscription.wake()
    }
  }

  /** 列出当前运行核心内全部正在运行与尚未清除的命令/后台任务摘要。 */
  @Remote
  list(): DesktopJobSummary[] {
    return this.snapshotList()
  }

  private captureRetainedOutput(id: string, owner: string | undefined): void {
    if (this.jobsService === undefined) return
    try {
      const read = this.jobsService.readAt(id, 0, owner)
      this.retainedOutputs.save(id, read)
    } catch {
      // 任务已被核心回收时保留此前已捕获的只读快照。
    }
  }

  /** 按绝对字节偏移非消费式读取任务输出环，不影响模型游标。 */
  @Remote
  readAt(id: string, from: number): DesktopJobOutputRead {
    if (!id || id.length > 160) throw new Error('任务标识无效')
    if (!Number.isSafeInteger(from) || from < 0) throw new Error('任务输出读取偏移无效')
    if (this.jobsService !== undefined) {
      const owner = this.tracked.get(id)?.owner
      try {
        const read = this.jobsService.readAt(id, from, owner)
        return {
          chunks: read.chunks.map(chunk => ({
            at: chunk.at,
            text: chunk.text,
            ...(chunk.channel === undefined ? {} : { channel: chunk.channel }),
            ...(chunk.gapBefore === true ? { gapBefore: true } : {}),
          })),
          next: read.next,
          lossy: read.lossy,
        }
      } catch {
        // 前台命令结算后可能已从实时注册表移除，自动回退至近期只读输出快照。
      }
    }
    return this.retainedOutputs.readAt(id, from)
  }

  /** 仅在用户显式二次确认后终止指定后台/前台任务。 */
  @Remote
  kill(id: string, reason: string | null): DesktopJobKillResult {
    if (!id || id.length > 160) throw new Error('任务标识无效')
    if (this.jobsService === undefined) return { status: 'already-finished' }
    const owner = this.tracked.get(id)?.owner
    const cleanReason =
      typeof reason === 'string' && reason.trim() !== ''
        ? reason.trim().slice(0, 200)
        : '用户在终端观察标签页中停止'
    const status = this.jobsService.kill(id, owner, cleanReason)
    return { status }
  }

  /** 订阅全局后台任务生命周期与输出增长通知流。 */
  @Remote({ mode: 'stream' })
  async *events(signal: AbortSignal): AsyncIterable<DesktopJobStreamEvent> {
    signal.throwIfAborted()
    if (this.stopped || this.subscriptions.size >= 8) {
      throw new Error('任务观测事件流已停止或订阅数超过上限')
    }
    const subscription: JobSubscription = {
      pendingLifecycle: [{ type: 'snapshot', jobs: this.snapshotList() }],
      pendingOutputs: new Map(),
      closed: false,
      wake: () => {},
    }
    const onAbort = () => {
      subscription.closed = true
      subscription.wake()
    }
    this.subscriptions.add(subscription)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!signal.aborted && !subscription.closed) {
        const next = nextQueuedEvent(subscription)
        if (next !== null) {
          yield next
        } else {
          // 同一订阅顺序消费事件，队列为空时等待下次任务变更或取消信号。
          // oxlint-disable-next-line no-await-in-loop
          await new Promise<void>(resolve => {
            subscription.wake = resolve
          })
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.subscriptions.delete(subscription)
      subscription.pendingLifecycle.length = 0
      subscription.pendingOutputs.clear()
    }
  }
}
