/**
 * ACP 轻量内存桥接顶层 Agent：在不写入原生 JSONL 会话日志的前提下，为 ACP 会话开放
 * MyDSH 数据库、SSH、浏览器与 Computer Use 所需的顶层活体身份与确认卡拦截通道。
 * 运行在后台 Runtime；拥有 Cordis 子作用域与 `agents` 注册表条目，`dispose()` 时自动触发
 * `agent/disposed` 吊销该会话的全部连接同意与在途操作。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import {
  UserQuestionError,
  type AskUserQuestionAnswer,
  type AskUserQuestionRequest,
} from '@deepseek-ai/dsh-user-questions'
import type { AcpInteractionAnswerItem, AcpUserInteractionRequest } from '../types.d.ts'

/** 标记外部 ACP 桥接 Agent，供截图类工具识别其视觉能力由外部多模态代理托管。 */
export const ACP_BRIDGE_AGENT_MARKER = Symbol.for('mydsh.acpBridgeAgent')

/** 桥接顶层 Agent 句柄：负责状态同步、确认卡转发与生命周期释放。 */
export interface AcpBridgeAgentHandle {
  readonly agent: Agent
  setStatus(status: AgentStatus): void
  setCwd(cwd: string): void
  pendingInteractions(): AcpUserInteractionRequest[]
  cancelPendingInteractions(reason?: string): void
  respondInteraction(
    interactionId: string,
    cancelled: boolean,
    answers: readonly AcpInteractionAnswerItem[],
  ): boolean
  dispose(): Promise<void>
}

/** 构造桥接顶层 Agent 的回调与会话元数据。 */
export interface CreateBridgeAgentOptions {
  readonly ctx: Context
  readonly sessionId: string
  readonly cwd: string
  readonly onInteractionAdded: (interaction: AcpUserInteractionRequest) => void
  readonly onInteractionResolved: (interactionId: string) => void
}

interface PendingInteractionEntry {
  readonly view: AcpUserInteractionRequest
  resolve(answer: AskUserQuestionAnswer): void
  reject(error: Error): void
  cleanup(): void
}

function toInteractionView(
  interactionId: string,
  request: AskUserQuestionRequest,
): AcpUserInteractionRequest {
  return {
    interactionId,
    createdAt: Date.now(),
    questions: request.questions.map(item => ({
      id: item.id,
      header: item.header ?? '',
      question: item.question,
      detail: item.detail ?? null,
      multiSelect: Boolean(item.multiSelect),
      options: (item.options ?? []).map(option => ({
        label: option.label,
        description: option.description ?? null,
      })),
    })),
  }
}

function buildMinimalMemorySession(id: SessionId, cwd: string): Session {
  const header = {
    id,
    cwd,
    createdAt: new Date().toISOString(),
  }
  const session = {
    id,
    header,
    firstLiveSeq: 0,
    seq: 0,
    inheritedEventCount: 0,
    // 外部 ACP 会话不写入宿主路由头，显式返回 undefined 避免工具访问会话路由时抛出 TypeError。
    requestHeader: () => undefined,
  }
  return session as unknown as Session
}

function createMemoryBridgeAgentObject(
  brandedId: SessionId,
  memorySession: Session,
  getStatus: () => AgentStatus,
): Agent {
  const stubInbox = {
    nextTurn: [] as const,
    nextStep: [] as const,
    clear: () => undefined,
    append: () => undefined,
    prepend: () => undefined,
    replace: () => false,
    remove: () => false,
    splice: () => [],
  }
  return {
    [ACP_BRIDGE_AGENT_MARKER]: true,
    id: brandedId,
    options: {},
    session: memorySession,
    inbox: stubInbox,
    get status(): AgentStatus {
      return getStatus()
    },
    ctx: undefined as unknown as Context,
    cancel: () => undefined,
    whenIdle: () => Promise.resolve(),
    runMaintenance: async <T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> =>
      task(new AbortController().signal),
    send: () => undefined,
    followup: () => undefined,
    steer: () => undefined,
    inject: () => undefined,
  } as unknown as Agent
}

function installQuestionInterceptor(input: {
  readonly scopeCtx: Context
  readonly pending: Map<string, PendingInteractionEntry>
  readonly isDisposed: () => boolean
  readonly onInteractionAdded: (interaction: AcpUserInteractionRequest) => void
  readonly onInteractionResolved: (interactionId: string) => void
}): void {
  // 使用 prepend 优先拦截，确保 ACP 外围工具确认卡进入当前 ACP 浮岛而非原生聊天面板。
  input.scopeCtx.on(
    'user-questions/request',
    async request => {
      if (input.isDisposed()) {
        throw new UserQuestionError('ACP 会话已关闭，无法完成人工确认', 'ASK_ABORTED')
      }
      const interactionId = randomUUID()
      const view = toInteractionView(interactionId, request)
      return await new Promise<AskUserQuestionAnswer>((resolve, reject) => {
        const onAbort = (): void => {
          const entry = input.pending.get(interactionId)
          if (!entry) return
          input.pending.delete(interactionId)
          entry.cleanup()
          input.onInteractionResolved(interactionId)
          reject(new UserQuestionError('工具确认请求已取消', 'ASK_ABORTED'))
        }
        const cleanup = (): void => {
          request.signal?.removeEventListener('abort', onAbort)
        }
        request.signal?.addEventListener('abort', onAbort, { once: true })
        input.pending.set(interactionId, { view, resolve, reject, cleanup })
        input.onInteractionAdded(view)
      })
    },
    { prepend: true },
  )
}

/**
 * 为单个 ACP 会话创建并登记仅驻内存的顶层桥接 Agent，并拦截其作用域内的 `user-questions/request`。
 * 调用方必须在会话关闭、出错或退出时调用 `dispose()`。
 */
export function createAcpBridgeAgent(options: CreateBridgeAgentOptions): AcpBridgeAgentHandle {
  const { ctx, sessionId, cwd, onInteractionAdded, onInteractionResolved } = options
  const brandedId = SessionId(`acp-bridge:${sessionId}`)
  const memorySession = buildMinimalMemorySession(brandedId, cwd)
  const pending = new Map<string, PendingInteractionEntry>()
  let currentStatus: AgentStatus = 'idle'
  let disposed = false

  // 先建立身份对象再创建以该对象为 key 的 Cordis 作用域，使 scopeTarget(agent, agent) 精确匹配。
  const agent = createMemoryBridgeAgentObject(brandedId, memorySession, () => currentStatus)
  const scope = createScope(ctx, agent)
  ;(agent as { ctx: Context }).ctx = scope.ctx
  installQuestionInterceptor({
    scopeCtx: scope.ctx,
    pending,
    isDisposed: () => disposed,
    onInteractionAdded,
    onInteractionResolved,
  })
  const detachAgent = ctx.agents.enter(agent)

  return {
    agent,
    setStatus(status: AgentStatus): void {
      currentStatus = status
    },
    setCwd(nextCwd: string): void {
      ;(memorySession.header as { cwd: string }).cwd = nextCwd
    },
    pendingInteractions(): AcpUserInteractionRequest[] {
      return [...pending.values()].map(item => structuredClone(item.view))
    },
    cancelPendingInteractions(reason = '当前轮次已取消'): void {
      for (const [interactionId, entry] of pending) {
        entry.cleanup()
        onInteractionResolved(interactionId)
        entry.reject(new UserQuestionError(reason, 'ASK_ABORTED'))
      }
      pending.clear()
    },
    respondInteraction(
      interactionId: string,
      cancelled: boolean,
      answers: readonly AcpInteractionAnswerItem[],
    ): boolean {
      const entry = pending.get(interactionId)
      if (!entry) return false
      pending.delete(interactionId)
      entry.cleanup()
      onInteractionResolved(interactionId)
      if (cancelled) {
        entry.reject(new UserQuestionError('用户取消了该工具操作确认', 'ASK_ABORTED'))
        return true
      }
      entry.resolve({
        answers: answers.map(item => ({
          id: item.id,
          selected: [...item.selected],
          ...(item.customText === null ? {} : { customText: item.customText }),
        })),
      })
      return true
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      for (const [interactionId, entry] of pending) {
        entry.cleanup()
        onInteractionResolved(interactionId)
        entry.reject(new UserQuestionError('ACP 会话已关闭', 'ASK_ABORTED'))
      }
      pending.clear()
      detachAgent()
      // 桥接 Agent 刻意不派发 agent/created 以免挂载原生聊天插件，因此在此显式补发 agent/disposed
      // 通知数据库、SSH、浏览器与 Computer Use 立即吊销该会话的同意记录与连接池。
      ctx.emit(scopeTarget(agent, agent), 'agent/disposed', { agent })
      await scope.dispose()
    },
  }
}
