/**
 * ACP 会话用量与模型额度解析器：统一解析 `usage_update`、`session/prompt` 返回用量
 * 以及模型列表附带的 `_meta.quota` 剩余额度，兼容 camelCase 与 snake_case 字段变体。
 * 无状态纯函数模块，运行在后台 Runtime 与单元测试中。
 */
import type { AcpModelQuota, AcpSessionUsage } from '../types.d.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

function readNumber(record: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  }
  return null
}

/** 从单个 ACP 模型选项条目及其 `_meta` 中解析可选的剩余额度与重置时间。 */
export function parseModelQuota(entry: Record<string, unknown>): AcpModelQuota | null {
  const rawMeta = entry['_meta']
  const meta = isRecord(rawMeta) ? rawMeta : null
  const quotaSource =
    (isRecord(entry.quota) ? entry.quota : null) ??
    (meta && isRecord(meta.quota) ? meta.quota : null) ??
    meta
  if (!quotaSource) return null
  const fraction = readNumber(quotaSource, 'remainingFraction', 'remaining_fraction')
  const rawPercent = readNumber(quotaSource, 'remainingPercent', 'remaining_percent')
  let remainingPercent: number | null = null
  if (rawPercent !== null) {
    remainingPercent = Math.min(100, Math.round(rawPercent))
  } else if (fraction !== null) {
    const scaled = fraction <= 1 ? fraction * 100 : fraction
    remainingPercent = Math.min(100, Math.round(scaled))
  }
  const resetAt = readString(quotaSource, 'resetTime', 'reset_time', 'resetAt', 'reset_at')
  const label = readString(quotaSource, 'quotaLabel', 'quota_label', 'label')
  if (remainingPercent === null && resetAt === null && label === null) return null
  return { remainingPercent, resetAt, label }
}

/** 合并增量或轮次结算返回的会话用量读数，保留已有字段不被空值覆盖。 */
export function mergeSessionUsage(
  previous: AcpSessionUsage | null | undefined,
  incoming: Partial<AcpSessionUsage>,
): AcpSessionUsage {
  const base: AcpSessionUsage = previous ?? {
    contextUsed: null,
    contextSize: null,
    inputTokens: null,
    outputTokens: null,
    cachedReadTokens: null,
    totalTokens: null,
    costAmount: null,
    costCurrency: null,
  }
  const merged: AcpSessionUsage = {
    contextUsed: incoming.contextUsed ?? base.contextUsed,
    contextSize: incoming.contextSize ?? base.contextSize,
    inputTokens: incoming.inputTokens ?? base.inputTokens,
    outputTokens: incoming.outputTokens ?? base.outputTokens,
    cachedReadTokens: incoming.cachedReadTokens ?? base.cachedReadTokens,
    totalTokens: incoming.totalTokens ?? base.totalTokens,
    costAmount: incoming.costAmount ?? base.costAmount,
    costCurrency: incoming.costCurrency ?? base.costCurrency,
  }
  if (
    previous &&
    previous.contextUsed === merged.contextUsed &&
    previous.contextSize === merged.contextSize &&
    previous.inputTokens === merged.inputTokens &&
    previous.outputTokens === merged.outputTokens &&
    previous.cachedReadTokens === merged.cachedReadTokens &&
    previous.totalTokens === merged.totalTokens &&
    previous.costAmount === merged.costAmount &&
    previous.costCurrency === merged.costCurrency
  ) {
    return previous
  }
  return merged
}

/** 解析 ACP `usage_update` 通知或 `session/prompt` 返回包中的上下文占用、Token 与费用字段。 */
export function parseSessionUsage(raw: unknown): Partial<AcpSessionUsage> | null {
  if (!isRecord(raw)) return null
  const source = isRecord(raw.usage) ? raw.usage : raw
  const cost = isRecord(source.cost) ? source.cost : null
  const usage: Partial<AcpSessionUsage> = {}
  const contextUsed = readNumber(source, 'used', 'contextUsed', 'context_used')
  const contextSize = readNumber(source, 'size', 'contextSize', 'context_size')
  const inputTokens = readNumber(source, 'inputTokens', 'input_tokens')
  const outputTokens = readNumber(source, 'outputTokens', 'output_tokens')
  const cachedReadTokens = readNumber(source, 'cachedReadTokens', 'cached_read_tokens')
  const totalTokens = readNumber(source, 'totalTokens', 'total_tokens')
  const costAmount = cost ? readNumber(cost, 'amount') : null
  const costCurrency = cost ? readString(cost, 'currency') : null
  if (contextUsed !== null) usage.contextUsed = contextUsed
  if (contextSize !== null) usage.contextSize = contextSize
  if (inputTokens !== null) usage.inputTokens = inputTokens
  if (outputTokens !== null) usage.outputTokens = outputTokens
  if (cachedReadTokens !== null) usage.cachedReadTokens = cachedReadTokens
  if (totalTokens !== null) usage.totalTokens = totalTokens
  if (costAmount !== null) usage.costAmount = costAmount
  if (costCurrency !== null) usage.costCurrency = costCurrency
  return Object.keys(usage).length > 0 ? usage : null
}
