/**
 * 会话费用投影解析与格式化：运行于 renderer，从会话投影记录中提取显式声明币种
 * 或 Credits 单位的累计费用，不推断无单位裸数字。纯计算模块，无外部资源。
 */
import { asRecord, type UnknownRecord } from '../../../shared/validation.ts'

/** 经过单位校验的会话累计费用投影。 */
export interface SessionCostProjection {
  readonly amount: number
  readonly unit: string
  readonly estimated: boolean
}

const ISO_CURRENCY_PATTERN = /^[A-Z]{3}$/u
const USD_FIELD_NAMES = ['costUsd', 'costUSD', 'totalUsd', 'amountUsd', 'usd'] as const
const CREDIT_FIELD_NAMES = ['credits', 'creditCost', 'totalCredits'] as const
const GENERIC_AMOUNT_FIELDS = ['amount', 'total', 'value'] as const
const NESTED_COST_CONTAINERS = ['tokenUsage', 'cost', 'sessionCost', 'usageCost'] as const

function readNonNegativeAmount(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null
}

function readFirstAmount(source: UnknownRecord, keys: readonly string[]): number | null {
  for (const key of keys) {
    const parsed = readNonNegativeAmount(source[key])
    if (parsed !== null) return parsed
  }
  return null
}

function isEstimatedProjection(source: UnknownRecord): boolean {
  return source.estimated === true || source.exact === false
}

function extractExplicitUnitCost(source: UnknownRecord): SessionCostProjection | null {
  const usd = readFirstAmount(source, USD_FIELD_NAMES)
  if (usd !== null) {
    return { amount: usd, unit: 'USD', estimated: isEstimatedProjection(source) }
  }
  const credits = readFirstAmount(source, CREDIT_FIELD_NAMES)
  if (credits !== null) {
    return { amount: credits, unit: 'Credits', estimated: isEstimatedProjection(source) }
  }
  return null
}

function extractMonetaryRecord(source: UnknownRecord): SessionCostProjection | null {
  const explicit = extractExplicitUnitCost(source)
  if (explicit !== null) return explicit

  const value = readFirstAmount(source, GENERIC_AMOUNT_FIELDS)
  const currency = typeof source.currency === 'string' ? source.currency.trim().toUpperCase() : ''
  if (value === null || !ISO_CURRENCY_PATTERN.test(currency)) return null

  return {
    amount: value,
    unit: currency,
    estimated: isEstimatedProjection(source),
  }
}

/**
 * 从会话投影集合提取累计费用；仅接受显式携带 USD、ISO 币种代码或 Credits 单位的值，
 * 遇到无单位数字或非法数值时返回 null。
 */
export function projectSessionCost(values: UnknownRecord): SessionCostProjection | null {
  const topLevel = extractExplicitUnitCost(values)
  if (topLevel !== null) return topLevel

  for (const containerKey of NESTED_COST_CONTAINERS) {
    const nested = asRecord(values[containerKey])
    if (nested === null) continue
    const projected = extractMonetaryRecord(nested)
    if (projected !== null) return projected
  }
  return null
}

/** 按本地格式输出带显式货币符号或单位的费用文本，最多保留四位小数。 */
export function formatSessionCost(projection: SessionCostProjection): string {
  if (ISO_CURRENCY_PATTERN.test(projection.unit)) {
    try {
      return new Intl.NumberFormat('zh-CN', {
        style: 'currency',
        currency: projection.unit,
        maximumFractionDigits: 4,
      }).format(projection.amount)
    } catch {
      // 运行时 Intl 不识别某些自定义三字代码时回退为「数值 + 单位」直出。
    }
  }
  const formattedNumber = projection.amount.toLocaleString('zh-CN', {
    maximumFractionDigits: 4,
  })
  return `${formattedNumber} ${projection.unit}`
}
