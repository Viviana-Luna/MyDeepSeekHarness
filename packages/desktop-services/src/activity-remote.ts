/**
 * 后台原生会话轻量实时阶段推送服务：运行在 MyDSH 后台 Runtime 进程。
 * 订阅 Cordis 全局 `session/event` 与回合结束钩子，将非选中后台会话的阶段（思考中/调用工具/回复中/完成/出错）
 * 按会话合并去重后低频推送给主进程，不传输任何正文文本，避免干扰前台渲染性能。
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {
  DesktopSessionActivity,
  DesktopSessionPhase,
} from '../../../src/shared/notifications.ts'

interface ActivitySubscription {
  readonly pending: Map<string, DesktopSessionActivity>
  closed: boolean
  wake: () => void
}

const MAX_TRACKED_SESSIONS = 128
const STREAMING_THROTTLE_MS = 600

function friendlyToolName(name: string): string {
  const lower = name.toLowerCase()
  if (lower === 'bash' || lower.includes('shell') || lower.includes('command')) return '执行命令'
  if (lower.includes('read') || lower.includes('view')) return '读取文件'
  if (lower.includes('edit') || lower.includes('write') || lower.includes('patch'))
    return '修改文件'
  if (lower.includes('grep') || lower.includes('search') || lower.includes('find'))
    return '检索代码'
  if (lower.includes('browser')) return '操作浏览器'
  if (lower.includes('subagent')) return '委派子代理'
  return `调用 ${name}`
}

function classifySessionEvent(event: {
  readonly type?: string
  readonly data?: unknown
}): {
  readonly phase: DesktopSessionPhase
  readonly toolName?: string
  readonly detail: string
} | null {
  const type = event.type
  if (type === 'turn/start' || type === 'step/start') {
    return { phase: 'thinking', detail: '正在思考…' }
  }
  if (type === 'tool/call') {
    const data =
      typeof event.data === 'object' && event.data !== null
        ? (event.data as { readonly name?: unknown })
        : null
    const name = typeof data?.name === 'string' && data.name.trim() !== '' ? data.name.trim() : ''
    return {
      phase: 'tool',
      ...(name === '' ? {} : { toolName: name.slice(0, 120) }),
      detail: name === '' ? '正在调用工具…' : `${friendlyToolName(name)}…`,
    }
  }
  if (type === 'tool/result') {
    return { phase: 'thinking', detail: '正在整理工具结果…' }
  }
  if (type === 'assistant/chunk' || type === 'assistant/message') {
    return { phase: 'streaming', detail: '正在生成回复…' }
  }
  if (type === 'turn/end') {
    return { phase: 'idle', detail: '刚完成回复' }
  }
  if (type === 'agent/error') {
    return { phase: 'error', detail: '运行出错' }
  }
  return null
}

/** 仅向可信主进程暴露的原生会话实时阶段服务。 */
export class MydshActivityRemote extends TypertRemoteService {
  static inject = ['typert']
  private readonly activities = new Map<string, DesktopSessionActivity>()
  private readonly subscriptions = new Set<ActivitySubscription>()
  private stopped = false

  constructor(ctx: Context) {
    super(ctx, 'mydshActivity')
    ctx.on('session/event', (session, event) => {
      const classified = classifySessionEvent(
        event as { readonly type?: string; readonly data?: unknown },
      )
      if (classified === null) return
      this.publish(session.id, classified)
    })
    ctx.on('agent/turn-settled', ({ agent }) => {
      const existing = this.activities.get(agent.session.id)
      if (existing?.phase === 'error') return
      this.publish(agent.session.id, { phase: 'idle', detail: '刚完成回复' })
    })
    ctx.effect(() => () => {
      this.stopped = true
      for (const subscription of this.subscriptions) {
        subscription.closed = true
        subscription.pending.clear()
        subscription.wake()
      }
      this.subscriptions.clear()
      this.activities.clear()
    })
  }

  private publish(
    sessionId: string,
    update: {
      readonly phase: DesktopSessionPhase
      readonly toolName?: string
      readonly detail: string
    },
  ): void {
    if (this.stopped) return
    const now = Date.now()
    const previous = this.activities.get(sessionId)
    if (
      previous !== undefined &&
      previous.phase === update.phase &&
      previous.toolName === update.toolName &&
      previous.detail === update.detail &&
      now - previous.updatedAt < STREAMING_THROTTLE_MS
    ) {
      return
    }
    const next: DesktopSessionActivity = {
      sessionId,
      phase: update.phase,
      ...(update.toolName === undefined ? {} : { toolName: update.toolName }),
      detail: update.detail,
      updatedAt: now,
    }
    this.activities.delete(sessionId)
    this.activities.set(sessionId, next)
    if (this.activities.size > MAX_TRACKED_SESSIONS) {
      const oldestKey = this.activities.keys().next().value
      if (oldestKey !== undefined) this.activities.delete(oldestKey)
    }
    for (const subscription of this.subscriptions) {
      subscription.pending.set(sessionId, next)
      subscription.wake()
    }
  }

  /** 返回当前缓存的全部原生会话轻量阶段快照。 */
  @Remote
  list(): DesktopSessionActivity[] {
    return [...this.activities.values()]
  }

  /** 订阅全局原生会话阶段变更流；高频事件按 sessionId 合并覆盖。 */
  @Remote({ mode: 'stream' })
  async *events(signal: AbortSignal): AsyncIterable<DesktopSessionActivity> {
    signal.throwIfAborted()
    if (this.stopped || this.subscriptions.size >= 8) {
      throw new Error('会话阶段事件流已停止或订阅数超过上限')
    }
    const subscription: ActivitySubscription = {
      pending: new Map(this.activities),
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
        const next = subscription.pending.entries().next()
        if (!next.done) {
          const [key, item] = next.value
          subscription.pending.delete(key)
          yield item
        } else {
          // 同一订阅顺序消费会话阶段更新，空队列时挂起等待新事件或取消。
          // oxlint-disable-next-line no-await-in-loop
          await new Promise<void>(resolve => {
            subscription.wake = resolve
          })
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.subscriptions.delete(subscription)
      subscription.pending.clear()
    }
  }
}
