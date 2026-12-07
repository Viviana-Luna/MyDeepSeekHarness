/**
 * ACP 输入区下方读数条：在外部 ACP 引擎通过 `usage_update` 或 `session/prompt`
 * 返回真实上下文占用、Token 用量或费用时，于输入卡片下方渲染轻量 24px 状态行。
 * 无真实数据时不渲染任何占位；运行在 renderer，无状态纯展示组件。
 */
import { Coins, Gauge, Sparkles } from 'lucide-react'
import { memo } from 'react'
import type { AcpSessionUsage } from './acp-types.ts'

function formatCompactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`
  return String(Math.round(value))
}

function formatCost(amount: number, currency: string | null): string {
  const unit = currency ?? 'USD'
  if (unit.toUpperCase() === 'USD') return `$${amount.toFixed(amount < 0.01 ? 4 : 2)}`
  return `${amount.toFixed(2)} ${unit}`
}

function resolveTotalTokens(usage: AcpSessionUsage): number | null {
  if (usage.totalTokens !== null) return usage.totalTokens
  if (usage.inputTokens !== null && usage.outputTokens !== null) {
    return usage.inputTokens + usage.outputTokens
  }
  return null
}

/** 渲染 ACP 会话的上下文占用、累计 Token 与费用读数行。 */
export const AcpComposerReadings = memo(function AcpComposerReadings({
  usage,
}: {
  readonly usage: AcpSessionUsage | null | undefined
}) {
  if (!usage) return null
  const hasContext =
    usage.contextUsed !== null && usage.contextSize !== null && usage.contextSize > 0
  const contextPercent = hasContext
    ? Math.round((usage.contextUsed! / usage.contextSize!) * 100)
    : null
  const totalTokens = resolveTotalTokens(usage)
  const hasCost = usage.costAmount !== null
  if (!hasContext && totalTokens === null && !hasCost) return null

  return (
    <div className="acp-readings" data-composer-readings="true" aria-label="ACP 会话用量读数">
      {hasContext && contextPercent !== null && (
        <span
          className="acp-readings__item"
          title={`上下文已用 ${usage.contextUsed!.toLocaleString()} / ${usage.contextSize!.toLocaleString()} tokens`}
        >
          <Gauge size={13} aria-hidden="true" />
          <span>
            上下文 {formatCompactCount(usage.contextUsed!)} /{' '}
            {formatCompactCount(usage.contextSize!)}（{String(contextPercent)}%）
          </span>
        </span>
      )}
      {totalTokens !== null && (
        <span
          className="acp-readings__item"
          title={
            usage.inputTokens !== null && usage.outputTokens !== null
              ? `输入 ${usage.inputTokens.toLocaleString()} · 输出 ${usage.outputTokens.toLocaleString()} tokens`
              : `累计 ${totalTokens.toLocaleString()} tokens`
          }
        >
          <Sparkles size={13} aria-hidden="true" />
          <span>{formatCompactCount(totalTokens)} tokens</span>
        </span>
      )}
      {hasCost && (
        <span className="acp-readings__item" title="当前会话累计费用">
          <Coins size={13} aria-hidden="true" />
          <span>{formatCost(usage.costAmount!, usage.costCurrency)}</span>
        </span>
      )}
    </div>
  )
})
