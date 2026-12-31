/**
 * 输入区命令面板纯逻辑工具：解析行首斜杠查询、按相关性排序候选列表，
 * 以及将非 IME 键盘按键映射为面板焦点/选择/关闭动作。
 * 运行在 renderer；纯函数模块，不持有状态或外部依赖。
 */

/** 支持键盘导航的面板候选项最小接口。 */
export interface CommandPaletteNavigationItem {
  readonly disabled?: boolean
}

/** 位于输入文本开头且包含当前光标的斜杠命令词元。 */
export interface SlashCommandToken {
  readonly query: string
  readonly start: 0
  readonly end: number
}

/** 命令面板响应键盘事件后需要执行的 UI 动作。 */
export type CommandPaletteKeyAction =
  | { readonly kind: 'active'; readonly index: number }
  | { readonly kind: 'select'; readonly index: number }
  | { readonly kind: 'dismiss' }

/** 支持关键词筛选与相关性排序的候选项最小接口。 */
export interface CommandPaletteFilterItem {
  readonly label: string
  readonly description?: string
  readonly keywords?: readonly string[]
}

const PAGE_STEP_SIZE = 5
const SCORE_LABEL_PREFIX = 0
const SCORE_LABEL_CONTAINS = 1
const SCORE_KEYWORD_PREFIX = 2
const SCORE_KEYWORD_CONTAINS = 3
const SCORE_DESCRIPTION_CONTAINS = 4

function normalizeForSearch(text: string): string {
  return text.trim().toLocaleLowerCase('zh-Hans-CN')
}

function rankPaletteCandidate(item: CommandPaletteFilterItem, query: string): number | null {
  const label = normalizeForSearch(item.label)
  if (label.startsWith(query)) return SCORE_LABEL_PREFIX
  if (label.includes(query)) return SCORE_LABEL_CONTAINS

  for (const rawKeyword of item.keywords ?? []) {
    const keyword = normalizeForSearch(rawKeyword)
    if (keyword.startsWith(query)) return SCORE_KEYWORD_PREFIX
    if (keyword.includes(query)) return SCORE_KEYWORD_CONTAINS
  }

  if (normalizeForSearch(item.description ?? '').includes(query)) {
    return SCORE_DESCRIPTION_CONTAINS
  }
  return null
}

function collectEnabledIndices(items: readonly CommandPaletteNavigationItem[]): number[] {
  const result: number[] = []
  for (let index = 0; index < items.length; index += 1) {
    if (!items[index]?.disabled) result.push(index)
  }
  return result
}

function stepEnabledIndex(
  enabled: readonly number[],
  activeIndex: number,
  direction: 1 | -1,
): number {
  if (enabled.length === 0) return -1
  const currentPos = enabled.indexOf(activeIndex)
  if (currentPos === -1) {
    return direction === 1 ? enabled[0]! : enabled[enabled.length - 1]!
  }
  const wrapped = (currentPos + direction + enabled.length) % enabled.length
  return enabled[wrapped]!
}

function pageEnabledIndex(
  enabled: readonly number[],
  activeIndex: number,
  direction: 1 | -1,
): number {
  if (enabled.length === 0) return -1
  const currentPos = enabled.indexOf(activeIndex)
  let basePos = currentPos
  if (basePos === -1) {
    basePos = direction === 1 ? 0 : enabled.length - 1
  }
  const clamped = Math.min(enabled.length - 1, Math.max(0, basePos + direction * PAGE_STEP_SIZE))
  return enabled[clamped]!
}

/**
 * 仅识别输入开头且光标仍停留在首个斜杠词内的查询词元，
 * 避免普通正文中的斜杠误触命令面板。
 */
export function parseLeadingSlashCommand(
  text: string,
  selectionStart: number,
): SlashCommandToken | null {
  if (!text.startsWith('/') || selectionStart < 1) return null
  const whitespaceAt = text.search(/\s/u)
  const tokenEnd = whitespaceAt === -1 ? text.length : whitespaceAt
  if (selectionStart > tokenEnd) return null

  return {
    query: text.slice(1, selectionStart),
    start: 0,
    end: tokenEnd,
  }
}

/** 按名称前缀、名称包含、关键词、说明的优先级筛选排序；同分项保持原有顺序。 */
export function filterCommandPaletteItems<T extends CommandPaletteFilterItem>(
  items: readonly T[],
  query: string,
): T[] {
  const needle = normalizeForSearch(query)
  if (needle === '') return [...items]

  const scored: Array<{ readonly item: T; readonly order: number; readonly score: number }> = []
  for (let order = 0; order < items.length; order += 1) {
    const item = items[order]!
    const score = rankPaletteCandidate(item, needle)
    if (score !== null) scored.push({ item, order, score })
  }
  return scored
    .toSorted((left, right) => left.score - right.score || left.order - right.order)
    .map(entry => entry.item)
}

/**
 * 将已排除 IME 组合输入后的按键映射为面板操作；禁用项在移动与选择时自动跳过。
 * 调用方须先检查 `event.nativeEvent.isComposing`。
 */
export function getCommandPaletteKeyAction(
  key: string,
  items: readonly CommandPaletteNavigationItem[],
  activeIndex: number,
): CommandPaletteKeyAction | null {
  if (key === 'Escape') return { kind: 'dismiss' }

  const enabled = collectEnabledIndices(items)
  if (enabled.length === 0) return null

  if (key === 'ArrowDown')
    return { kind: 'active', index: stepEnabledIndex(enabled, activeIndex, 1) }
  if (key === 'ArrowUp')
    return { kind: 'active', index: stepEnabledIndex(enabled, activeIndex, -1) }
  if (key === 'Home') return { kind: 'active', index: enabled[0]! }
  if (key === 'End') return { kind: 'active', index: enabled[enabled.length - 1]! }
  if (key === 'PageDown') {
    return { kind: 'active', index: pageEnabledIndex(enabled, activeIndex, 1) }
  }
  if (key === 'PageUp') {
    return { kind: 'active', index: pageEnabledIndex(enabled, activeIndex, -1) }
  }
  if (key === 'Tab' || key === 'Enter') {
    const targetIndex = enabled.includes(activeIndex) ? activeIndex : enabled[0]!
    return { kind: 'select', index: targetIndex }
  }
  return null
}
