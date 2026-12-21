/**
 * ACP 输入区下方读数条：在外部 ACP 引擎通过 `usage_update` 或 `session/prompt`
 * 返回真实上下文占用、Token 用量或费用时，于输入卡片下方渲染轻量 24px 状态行。
 * 无真实数据时不渲染任何占位；运行在 renderer，无状态纯展示组件。
 */
import { BatteryMedium, Coins, Gauge, Sparkles } from 'lucide-react'
import { memo } from 'react'
import type { AcpAccountQuotaGroup, AcpAccountQuotaSnapshot, AcpSessionUsage } from './acp-types.ts'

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

function pickQuotaGroupForModel(
  groups: readonly AcpAccountQuotaGroup[],
  modelName: string | null | undefined,
): AcpAccountQuotaGroup | undefined {
  if (groups.length === 0) return undefined
  if (!modelName) return groups[0]
  const target = modelName.trim().toLowerCase()
  const matched = groups.find(group => {
    const haystack = `${group.name} ${group.description ?? ''}`.toLowerCase()
    if (haystack.includes(target)) return true
    if (target.includes('gemini') || target.includes('orchestrator')) {
      return haystack.includes('gemini')
    }
    if (
      target.includes('claude') ||
      target.includes('gpt') ||
      target.includes('opus') ||
      target.includes('sonnet')
    ) {
      return haystack.includes('claude') || haystack.includes('gpt')
    }
    return false
  })
  return matched ?? groups[0]
}

function formatQuotaBucketTag(window: string | null, fallback: string): string {
  const win = window?.toLowerCase() ?? ''
  if (win === '5h') return '5h'
  if (win === 'weekly') return '周'
  return fallback
}

function summarizeActiveQuota(
  quota: AcpAccountQuotaSnapshot | null | undefined,
  currentModelName: string | null | undefined,
): { readonly label: string; readonly title: string } | null {
  if (!quota || quota.groups.length === 0) return null
  const group = pickQuotaGroupForModel(quota.groups, currentModelName)
  if (!group) return null
  const parts: string[] = []
  const tips: string[] = []
  for (const bucket of group.buckets) {
    const tag = formatQuotaBucketTag(bucket.window, bucket.name)
    if (bucket.disabled) {
      tips.push(`${tag}：暂不可用`)
      continue
    }
    if (bucket.remainingPercent !== null) {
      parts.push(`${tag} ${String(bucket.remainingPercent)}%`)
      tips.push(
        bucket.resetAt
          ? `${tag} 剩余 ${String(bucket.remainingPercent)}%（重置：${bucket.resetAt}）`
          : `${tag} 剩余 ${String(bucket.remainingPercent)}%`,
      )
    }
  }
  if (parts.length === 0) return null
  return {
    label: `额度 ${parts.slice(0, 2).join(' · ')}`,
    title: `${group.name}：${tips.join('；')}`,
  }
}

/** 渲染 ACP 会话的上下文占用、累计 Token、费用与当前模型剩余额度读数行。 */
export const AcpComposerReadings = memo(function AcpComposerReadings({
  usage,
  quota,
  currentModelName,
}: {
  readonly usage: AcpSessionUsage | null | undefined
  readonly quota?: AcpAccountQuotaSnapshot | null | undefined
  readonly currentModelName?: string | null | undefined
}) {
  const hasContext =
    usage !== null &&
    usage !== undefined &&
    usage.contextUsed !== null &&
    usage.contextSize !== null &&
    usage.contextSize > 0
  const contextPercent = hasContext
    ? Math.round((usage.contextUsed! / usage.contextSize!) * 100)
    : null
  const totalTokens = usage ? resolveTotalTokens(usage) : null
  const hasCost = usage?.costAmount !== null && usage?.costAmount !== undefined
  const quotaSummary = summarizeActiveQuota(quota, currentModelName)
  if (!hasContext && totalTokens === null && !hasCost && quotaSummary === null) return null

  return (
    <div className="acp-readings" data-composer-readings="true" aria-label="ACP 会话用量读数">
      {hasContext && contextPercent !== null && usage && (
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
      {totalTokens !== null && usage && (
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
      {hasCost && usage && (
        <span className="acp-readings__item" title="当前会话累计费用">
          <Coins size={13} aria-hidden="true" />
          <span>{formatCost(usage.costAmount!, usage.costCurrency)}</span>
        </span>
      )}
      {quotaSummary !== null && (
        <span className="acp-readings__item" title={quotaSummary.title}>
          <BatteryMedium size={13} aria-hidden="true" />
          <span>{quotaSummary.label}</span>
        </span>
      )}
    </div>
  )
})
