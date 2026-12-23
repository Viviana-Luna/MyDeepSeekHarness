/**
 * ACP 账号与模型额度的共享格式化与分组排序工具：统一处理中文名称本地化、
 * 剩余比例状态分级、重置倒计时与底部摘要提取，供右侧浮岛「额度」分区与底部读数条共用。
 * 运行在 renderer；纯函数模块，无副作用。
 */
import {
  formatAcpQuotaBadge,
  formatAcpQuotaTooltip,
  type AcpAccountQuotaBucket,
  type AcpAccountQuotaGroup,
  type AcpAccountQuotaSnapshot,
  type AcpOptionItem,
} from './acp-types.ts'

/** 单个额度窗口的视觉警示分级。 */
export type QuotaTone = 'disabled' | 'danger' | 'warning' | 'ok'

/** 额度重置倒计时的短文案与悬浮完整本地时间。 */
export interface QuotaResetLabel {
  readonly short: string
  readonly exact: string | undefined
}

/** 底部额度胶囊的展示摘要，拆分主次字段以便窄容器平滑隐藏次级窗口。 */
export interface ActiveQuotaSummary {
  readonly kind: 'account' | 'model'
  readonly primaryText: string
  readonly secondaryText: string | null
  readonly fullText: string
  readonly title: string
}

/** 将外部 ACP 引擎上报的常见模型额度分组名本地化为简体中文。 */
export function localizeQuotaGroupName(name: string): string {
  const lower = name.trim().toLowerCase()
  if (lower === 'gemini models') return 'Gemini 模型'
  if (lower === 'claude and gpt models') return 'Claude / GPT 模型'
  return name
}

/** 将单个额度窗口名称本地化为完整中文标签（如「5 小时额度」「每周额度」）。 */
export function localizeQuotaBucketLabel(bucket: AcpAccountQuotaBucket): string {
  const windowKey = bucket.window?.trim().toLowerCase() ?? ''
  const lowerName = bucket.name.trim().toLowerCase()
  if (windowKey === '5h' || /five\s*hour|5\s*-?\s*h/u.test(lowerName)) return '5 小时额度'
  if (windowKey === 'weekly' || /week/u.test(lowerName)) return '每周额度'
  return bucket.name
}

/** 将单个额度窗口名称压缩为紧凑短标签（如 `5h`、`周`），用于胶囊和折叠摘要。 */
export function shortQuotaBucketTag(bucket: AcpAccountQuotaBucket): string {
  const windowKey = bucket.window?.trim().toLowerCase() ?? ''
  const lowerName = bucket.name.trim().toLowerCase()
  if (windowKey === '5h' || /five\s*hour|5\s*-?\s*h/u.test(lowerName)) return '5h'
  if (windowKey === 'weekly' || /week/u.test(lowerName)) return '周'
  return bucket.name
}

/** 根据剩余比例与禁用状态计算进度条与数值的警示分级。 */
export function resolveQuotaBucketTone(bucket: AcpAccountQuotaBucket): QuotaTone {
  if (bucket.disabled) return 'disabled'
  if (bucket.remainingPercent === null) return 'ok'
  if (bucket.remainingPercent <= 15) return 'danger'
  if (bucket.remainingPercent <= 40) return 'warning'
  return 'ok'
}

/** 将 ISO 重置时间格式化为简洁中文倒计时与悬停本地绝对时间。 */
export function formatQuotaResetLabel(
  resetAt: string | null,
  nowMs = Date.now(),
): QuotaResetLabel | null {
  if (!resetAt) return null
  const timestamp = Date.parse(resetAt)
  if (!Number.isFinite(timestamp)) return { short: `重置：${resetAt}`, exact: resetAt }
  const exact = new Date(timestamp).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const diffMs = timestamp - nowMs
  if (diffMs <= 60_000) return { short: '即将重置', exact }
  const totalMinutes = Math.round(diffMs / 60_000)
  const days = Math.floor(totalMinutes / (60 * 24))
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) {
    const hourText = hours > 0 ? ` ${String(hours)} 小时` : ''
    return { short: `${String(days)} 天${hourText}后重置`, exact }
  }
  if (hours > 0) {
    const minuteText = minutes > 0 ? ` ${String(minutes)} 分钟` : ''
    return { short: `${String(hours)} 小时${minuteText}后重置`, exact }
  }
  return { short: `${String(minutes)} 分钟后重置`, exact }
}

/** 判断指定账号额度分组是否与当前选中模型相匹配。 */
export function quotaGroupMatchesModel(
  group: AcpAccountQuotaGroup,
  modelName: string | null | undefined,
): boolean {
  if (!modelName) return false
  const target = modelName.trim().toLowerCase()
  if (!target) return false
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
}

/** 将当前模型对应的额度分组置顶，保持其余分组的原始顺序不变。 */
export function orderQuotaGroupsForModel(
  groups: readonly AcpAccountQuotaGroup[],
  currentModelName: string | null | undefined,
): readonly AcpAccountQuotaGroup[] {
  if (groups.length <= 1 || !currentModelName) return groups
  const activeIndex = groups.findIndex(group => quotaGroupMatchesModel(group, currentModelName))
  if (activeIndex <= 0) return groups
  return [groups[activeIndex]!, ...groups.slice(0, activeIndex), ...groups.slice(activeIndex + 1)]
}

function summarizeAccountGroup(group: AcpAccountQuotaGroup): ActiveQuotaSummary | null {
  const parts: string[] = []
  const tips: string[] = []
  for (const bucket of group.buckets) {
    const tag = shortQuotaBucketTag(bucket)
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
  const groupTitle = localizeQuotaGroupName(group.name)
  if (parts.length > 0) {
    const primaryText = `额度 ${parts[0]!}`
    const secondaryText = parts.length > 1 ? ` · ${parts[1]!}` : null
    const fullText = secondaryText === null ? primaryText : `${primaryText}${secondaryText}`
    return {
      kind: 'account',
      primaryText,
      secondaryText,
      fullText,
      title: `${groupTitle}：${tips.join('；')}`,
    }
  }
  if (group.buckets.some(bucket => bucket.disabled)) {
    return {
      kind: 'account',
      primaryText: '额度 已限额',
      secondaryText: null,
      fullText: '额度 已限额',
      title: `${groupTitle}：${tips.join('；')}`,
    }
  }
  return null
}

function summarizeModelQuotaFallback(
  models: readonly AcpOptionItem[],
  currentModelName: string | null | undefined,
): ActiveQuotaSummary | null {
  const modelsWithQuota = models.filter(item => item.quota != null)
  if (modelsWithQuota.length === 0) return null
  const normalizedTarget = currentModelName?.trim().toLowerCase() ?? ''
  const matched =
    normalizedTarget.length > 0
      ? modelsWithQuota.find(
          item =>
            item.name.trim().toLowerCase() === normalizedTarget ||
            item.id.trim().toLowerCase() === normalizedTarget,
        )
      : undefined
  const target = matched ?? modelsWithQuota[0]!
  const badge = formatAcpQuotaBadge(target.quota)
  if (!badge) return null
  const tip = formatAcpQuotaTooltip(target.quota)
  const fullText = `额度 ${badge}`
  return {
    kind: 'model',
    primaryText: fullText,
    secondaryText: null,
    fullText,
    title: tip ? `${target.name}：${tip}` : `${target.name}：剩余 ${badge}`,
  }
}

/** 提取底部额度胶囊的展示摘要：优先使用账号级分组额度，无分组时平滑回退到单模型额度。 */
export function summarizeActiveQuota(
  quota: AcpAccountQuotaSnapshot | null | undefined,
  currentModelName: string | null | undefined,
  models?: readonly AcpOptionItem[] | undefined,
): ActiveQuotaSummary | null {
  if (quota && quota.groups.length > 0) {
    const ordered = orderQuotaGroupsForModel(quota.groups, currentModelName)
    const primary = ordered[0]
    if (primary) {
      const summary = summarizeAccountGroup(primary)
      if (summary !== null) return summary
    }
  }
  if (models && models.length > 0) {
    return summarizeModelQuotaFallback(models, currentModelName)
  }
  return null
}
