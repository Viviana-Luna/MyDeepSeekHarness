/**
 * ACP 执行计划分类、状态归一化与停靠条摘要计算工具：
 * 区分「纯步骤进度清单」与「完整 Markdown 方案文档」，确保实时步骤清单停靠在输入框上方原地更新，
 * 而长篇实施方案文档继续保留在对话流内供完整审阅。
 * 运行在 renderer；纯函数无副作用。
 */
import type { AcpPlanEntry, AcpTimelineItem } from './acp-types.ts'

/** ACP 时间轴中的执行计划条目类型。 */
export type AcpPlanItem = Extract<AcpTimelineItem, { kind: 'plan' }>

/** 归一化后的 ACP 计划步骤状态枚举。 */
export type AcpPlanStatusKind = 'done' | 'active' | 'failed' | 'skipped' | 'pending'

/** 单份步骤清单的统计与关键步骤定位结果。 */
export interface AcpPlanProgressSummary {
  readonly total: number
  readonly done: number
  readonly active: number
  readonly failed: number
  readonly skipped: number
  readonly pending: number
  readonly activeEntry: AcpPlanEntry | null
  readonly failedEntry: AcpPlanEntry | null
  readonly nextPendingEntry: AcpPlanEntry | null
}

/** 将外部 ACP 引擎上报的多样步骤状态文本归一化为内部五态。 */
export function normalizeAcpPlanStatus(status: string): AcpPlanStatusKind {
  const normalized = status.trim().toLowerCase()
  if (normalized === 'completed' || normalized === 'done') return 'done'
  if (normalized === 'in_progress' || normalized === 'running' || normalized === 'active') {
    return 'active'
  }
  if (normalized === 'failed' || normalized === 'error') return 'failed'
  if (normalized === 'skipped' || normalized === 'cancelled' || normalized === 'canceled') {
    return 'skipped'
  }
  return 'pending'
}

/** 返回归一化步骤状态对应的简体中文展示文案。 */
export function acpPlanStatusLabel(status: string): string {
  const kind = normalizeAcpPlanStatus(status)
  if (kind === 'done') return '已完成'
  if (kind === 'active') return '进行中'
  if (kind === 'failed') return '失败'
  if (kind === 'skipped') return '已跳过'
  return '待办'
}

/** 映射为 `.todo-card__list` 共享的 `data-status` 属性值，便于复用原生待办行样式。 */
export function toTodoRowStatus(
  kind: AcpPlanStatusKind,
): 'completed' | 'in_progress' | 'failed' | 'skipped' | 'pending' {
  if (kind === 'done') return 'completed'
  if (kind === 'active') return 'in_progress'
  return kind
}

/** 统计步骤清单的各状态计数并定位当前进行中、失败或下一条待办步骤。 */
export function countAcpPlanProgress(entries: readonly AcpPlanEntry[]): AcpPlanProgressSummary {
  let done = 0
  let active = 0
  let failed = 0
  let skipped = 0
  let pending = 0
  let activeEntry: AcpPlanEntry | null = null
  let failedEntry: AcpPlanEntry | null = null
  let nextPendingEntry: AcpPlanEntry | null = null

  for (const entry of entries) {
    const kind = normalizeAcpPlanStatus(entry.status)
    if (kind === 'done') {
      done += 1
    } else if (kind === 'active') {
      active += 1
      if (activeEntry === null) activeEntry = entry
    } else if (kind === 'failed') {
      failed += 1
      if (failedEntry === null) failedEntry = entry
    } else if (kind === 'skipped') {
      skipped += 1
    } else {
      pending += 1
      if (nextPendingEntry === null) nextPendingEntry = entry
    }
  }

  return {
    total: entries.length,
    done,
    active,
    failed,
    skipped,
    pending,
    activeEntry,
    failedEntry,
    nextPendingEntry,
  }
}

/** 判断计划条目是否包含 Markdown 正文、摘要或计划文件路径（属于可审阅文档而非纯步骤清单）。 */
export function hasAcpPlanDocument(item: AcpPlanItem): boolean {
  return Boolean(item.markdown?.trim() || item.summary?.trim() || item.filePath?.trim())
}

/** 判断计划条目是否为仅含步骤进度的清单（应停靠在输入框上方而非随消息流上滚）。 */
export function isAcpStepOnlyPlan(item: AcpPlanItem): boolean {
  return item.entries.length > 0 && !hasAcpPlanDocument(item)
}

/** 提取当前最新一轮内带步骤条目的执行计划；开启新一轮用户消息后自动清空旧轮次停靠条。 */
export function findActiveDockPlan(items: readonly AcpTimelineItem[]): AcpPlanItem | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (item.kind === 'user') return null
    if (item.kind === 'plan' && item.entries.length > 0) return item
  }
  return null
}

/** 生成折叠单行停靠条的当前步骤/进度摘要文案。 */
export function summarizeAcpPlanDockLine(
  plan: AcpPlanItem,
  progress: AcpPlanProgressSummary,
): string {
  if (progress.activeEntry !== null) return progress.activeEntry.content
  if (progress.failedEntry !== null) return progress.failedEntry.content
  if (progress.total > 0 && progress.done === progress.total) return '全部步骤已完成'
  if (progress.total > 0 && progress.done + progress.skipped === progress.total) {
    return '计划步骤已结束'
  }
  if (progress.nextPendingEntry !== null) return progress.nextPendingEntry.content
  return plan.title?.trim() || '执行计划'
}
