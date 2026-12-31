/**
 * ChatGPT 订阅原生上下文压缩引擎：对 `chatgpt-subscription` 路由启用 Responses 服务端原生压缩，
 * 对其他模型提供方保持 `BasicCompactionEngine` 既有摘要与手动压缩策略。
 * 运行在后台 Runtime 进程；按会话向 `ctx.chatgpt` 登记自动压缩策略，在会话销毁或插件卸载时自动回收。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandId } from '@deepseek-ai/dsh-commands'
import type { CompactionTrigger } from '@deepseek-ai/dsh-compaction'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig, EpochHeader } from '@deepseek-ai/dsh-compaction-basic'
import { PROVIDER } from '@mydsh/llm-chatgpt'

const NATIVE_OVERFLOW_BLOCK_MESSAGE =
  '服务端已拒绝原生压缩前的超长输入，未重复发送。原会话已保留；请新建会话并明确携带必要上下文，当前订阅不支持独立的手动压缩'
const MANUAL_COMPACT_UNSUPPORTED_MESSAGE =
  '当前订阅支持随对话自动原生压缩，尚未开放独立的手动压缩接口'

function resolveActiveProvider(agent: Agent): string | undefined {
  return (
    agent.model.current()?.provider ??
    agent.session.requestHeader()?.config.provider ??
    agent.options.provider
  )
}

function hasUnresolvedNativeOverflow(agent: Agent): boolean {
  const selectedModel = (agent.model.current() ?? agent.options).model
  const previousConfig = agent.session.requestHeader()?.config
  if (previousConfig?.provider !== PROVIDER) return false
  if (selectedModel !== undefined && selectedModel !== previousConfig.model) return false

  // 从尾部回溯到最近一条成功回答或历史替换边界，防止重启后重复发送已被服务端拒绝的超长历史。
  for (const event of agent.session.snapshotEvents().toReversed()) {
    const isSurfaceReplacement =
      typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace'
    if (event.type === 'assistant/message' || isSurfaceReplacement) {
      return false
    }
    if (
      event.type === 'turn/end' &&
      event.data.reason.kind === 'error' &&
      event.data.reason.error.code === 'NATIVE_COMPACTION_CONTEXT_EXCEEDED'
    ) {
      return true
    }
  }
  return false
}

/**
 * 面向多提供方预设的原生压缩引擎。
 * 对 ChatGPT 订阅会话按会话作用域注册 Responses 原生压缩阈值，对其他提供方沿用基础摘要压缩。
 */
export default class ChatGPTCompactionEngine extends BasicCompactionEngine {
  static override inject = [...BasicCompactionEngine.inject, 'chatgpt']

  private readonly sessionDisposers = new Map<string, () => Promise<void>>()

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx, config)

    // 预设实例可能服务多个会话，必须按 `agent.id` 显式登记并在销毁时清理，避免跨会话泄漏策略。
    ctx.on(
      'agent/pre-step',
      ({ agent }, next) => {
        if (this.config.auto && !this.sessionDisposers.has(agent.id)) {
          const dispose = ctx.chatgpt.enableNativeCompaction(agent.id, this.config.thresholdRatio)
          this.sessionDisposers.set(agent.id, dispose)
        }
        return next()
      },
      { prepend: true },
    )

    ctx.on('agent/disposed', ({ agent }) => {
      const dispose = this.sessionDisposers.get(agent.id)
      this.sessionDisposers.delete(agent.id)
      void dispose?.()
    })
  }

  protected override resolveSummaryTarget(
    agent: Agent,
    answered: { readonly provider: string; readonly model: string } | null,
  ): { readonly provider: string; readonly model: string } | undefined {
    // 用户从 ChatGPT 切回通用提供方时，改用新选定的通用目标执行文本摘要。
    const current = agent.model.current()
    if (current !== undefined && current.provider !== PROVIDER && answered?.provider === PROVIDER) {
      return { provider: current.provider, model: current.model }
    }
    return super.resolveSummaryTarget(agent, answered)
  }

  protected override async compactPressure(
    agent: Agent,
    header: EpochHeader,
    signal: AbortSignal,
    requireBelowThreshold: boolean,
  ) {
    // 切换目标为 ChatGPT 订阅时交由 Responses 原生压缩接管，避免抢先生成通用文本摘要。
    if (header.config.provider === PROVIDER) return null
    return super.compactPressure(agent, header, signal, requireBelowThreshold)
  }

  override async compactIfNeeded(agent: Agent, trigger: CompactionTrigger, signal: AbortSignal) {
    if (resolveActiveProvider(agent) !== PROVIDER) {
      return super.compactIfNeeded(agent, trigger, signal)
    }
    signal.throwIfAborted()
    if (hasUnresolvedNativeOverflow(agent)) {
      throw new Error(NATIVE_OVERFLOW_BLOCK_MESSAGE)
    }
    return null
  }

  override compactNow(agent: Agent, signal: AbortSignal, sourceCommandId?: CommandId) {
    signal.throwIfAborted()
    if (resolveActiveProvider(agent) === PROVIDER) {
      throw new Error(MANUAL_COMPACT_UNSUPPORTED_MESSAGE)
    }
    return super.compactNow(agent, signal, sourceCommandId)
  }
}
