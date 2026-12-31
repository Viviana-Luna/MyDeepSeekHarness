/**
 * 跨 ACP / 非 ACP 双向多 Agent 编排后台远程服务：运行在内置 Runtime 进程。
 * 统一托管编排设置持久化、双通道工具与 `acp` SubagentProvider 注册、父会话销毁级联回收，
 * 并向可信主进程暴露设置读写、运行卡片查询、手动中止与实时事件流。
 */
import { dirname, join } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {
  NativeSubagentDetailSnapshot,
  NativeSubagentSummary,
  OrchestratedSubagentRun,
  OrchestrationEvent,
  OrchestrationSettings,
  OrchestrationSettingsPatch,
} from '../../../src/shared/multi-agent.ts'
import {
  interruptNativeSubagent,
  listNativeSubagentsForParent,
  readNativeSubagentDetail,
} from './native-subagent-watch.ts'
import { registerAcpToNativeChannel } from './orchestration-acp-channel.ts'
import {
  registerNativeToAcpChannel,
  type AcpSubagentBridgeHost,
} from './orchestration-native-channel.ts'
import { OrchestrationRunTracker, OrchestrationSettingsStore } from './orchestration-store.ts'

interface EventSubscription {
  queue: OrchestrationEvent[]
  head: number
  closed: boolean
  wake: () => void
}

/** 构造多 Agent 编排远程服务所需的目录配置。 */
export interface OrchestrationRemoteConfig {
  readonly dataDirectory: string
}

/** 跨引擎多 Agent 编排远程服务（仅限主进程白名单调用）。 */
export class MydshOrchestrationRemote extends TypertRemoteService {
  static inject = ['typert']
  private readonly settingsStore: OrchestrationSettingsStore
  private readonly tracker = new OrchestrationRunTracker()
  private readonly subscriptions = new Set<EventSubscription>()
  private stopped = false

  constructor(ctx: Context, config: OrchestrationRemoteConfig) {
    super(ctx, 'mydshOrchestration')
    const configDir = join(dirname(config.dataDirectory), 'config')
    this.settingsStore = new OrchestrationSettingsStore(configDir)

    const unsubscribeTracker = this.tracker.subscribe(event => this.broadcast(event))
    const getAcpHost = () => ctx.get('mydshAcp' as never) as AcpSubagentBridgeHost | undefined
    const disposeNativeChannel = registerNativeToAcpChannel({
      ctx,
      settingsStore: this.settingsStore,
      tracker: this.tracker,
      getAcpHost,
    })
    const disposeAcpChannel = registerAcpToNativeChannel({
      ctx,
      settingsStore: this.settingsStore,
      tracker: this.tracker,
    })
    // 父会话（含原生会话与 ACP 桥接 Agent）销毁时自动级联回收其派生的全部在途子代理。
    const disposeAgentListener = (
      ctx as unknown as {
        on(event: string, listener: (agent: { readonly id?: unknown }) => void): () => void
      }
    ).on('agent/disposed', agent => {
      const id = agent?.id
      if (typeof id === 'string' && id !== '') {
        void this.tracker.cancelAllForParent(id)
      }
    })

    ctx.effect(() => () => {
      this.stopped = true
      disposeAgentListener()
      disposeNativeChannel()
      disposeAcpChannel()
      unsubscribeTracker()
      for (const sub of this.subscriptions) {
        sub.closed = true
        sub.wake()
      }
      this.subscriptions.clear()
      void this.tracker.disposeAll()
    })
  }

  protected async [Service.init](): Promise<void> {
    await this.settingsStore.read().catch(() => undefined)
  }

  private broadcast(event: OrchestrationEvent): void {
    for (const sub of this.subscriptions) {
      if (sub.closed) continue
      if (sub.queue.length - sub.head >= 256) {
        sub.queue.splice(0, sub.head + 1)
        sub.head = 0
      }
      sub.queue.push(event)
      sub.wake()
    }
  }

  /** 读取当前多 Agent 编排配置。 */
  @Remote
  readSettings(): Promise<OrchestrationSettings> {
    return this.settingsStore.read()
  }

  /** 更新并持久化多 Agent 编排配置，同时推送变更事件。 */
  @Remote
  async updateSettings(patch: OrchestrationSettingsPatch): Promise<OrchestrationSettings> {
    const next = await this.settingsStore.update(patch)
    this.tracker.emit({ type: 'settings-changed', settings: next })
    return next
  }

  /** 查询全部或指定父会话的子代理运行卡片快照。 */
  @Remote
  listRuns(parentSessionId?: string): OrchestratedSubagentRun[] {
    return this.tracker.listRuns(parentSessionId)
  }

  /** 手动中止指定运行中的跨引擎子代理。 */
  @Remote
  cancelRun(runId: string): Promise<boolean> {
    return this.tracker.cancelRun(runId, '用户从界面手动中止子代理')
  }

  /** 列出指定父会话名下的全部原生子代理实时摘要（含模型、状态与耗时）。 */
  @Remote
  listNativeSubagents(parentSessionId: string): Promise<NativeSubagentSummary[]> {
    if (!parentSessionId || parentSessionId.length > 512) {
      throw new Error('父会话标识无效')
    }
    return listNativeSubagentsForParent(this.ctx, parentSessionId)
  }

  /** 读取指定原生子代理会话的实时详情与规范化事件快照。 */
  @Remote
  readNativeSubagent(
    parentSessionId: string,
    childSessionId: string,
  ): Promise<NativeSubagentDetailSnapshot | null> {
    if (
      !parentSessionId ||
      parentSessionId.length > 512 ||
      !childSessionId ||
      childSessionId.length > 512
    ) {
      throw new Error('子代理会话标识无效')
    }
    return readNativeSubagentDetail(this.ctx, parentSessionId, childSessionId)
  }

  /** 经确认中止指定运行中的原生子代理。 */
  @Remote
  interruptNativeSubagent(parentSessionId: string, childSessionId: string): boolean {
    if (
      !parentSessionId ||
      parentSessionId.length > 512 ||
      !childSessionId ||
      childSessionId.length > 512
    ) {
      throw new Error('子代理会话标识无效')
    }
    return interruptNativeSubagent(this.ctx, parentSessionId, childSessionId)
  }

  /** 订阅编排运行态与配置变更实时事件流。 */
  @Remote({ mode: 'stream' })
  async *events(signal: AbortSignal): AsyncIterable<OrchestrationEvent> {
    signal.throwIfAborted()
    if (this.stopped || this.subscriptions.size >= 8) {
      throw new Error('编排事件服务已停止或订阅数超过上限')
    }
    const sub: EventSubscription = { queue: [], head: 0, closed: false, wake: () => undefined }
    const onAbort = () => {
      sub.closed = true
      sub.wake()
    }
    this.subscriptions.add(sub)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!signal.aborted && !sub.closed) {
        if (sub.head < sub.queue.length) {
          const item = sub.queue[sub.head++]!
          if (sub.head >= 64 && sub.head * 2 >= sub.queue.length) {
            sub.queue = sub.queue.slice(sub.head)
            sub.head = 0
          }
          yield item
        } else {
          // oxlint-disable-next-line no-await-in-loop -- 单订阅按序等待下一条事件。
          await new Promise<void>(resolve => {
            sub.wake = resolve
          })
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.subscriptions.delete(sub)
      sub.queue.length = 0
      sub.head = 0
    }
  }
}
