/**
 * 非 ACP 对话可见行构造与块段拆分器：将同条助手消息内的 `reasoning` 思考块与 `text` 正文块
 * 拆分为相互独立的列表行，使 `Think` 折叠条始终作为轻量过程行停留在画布过程轨道中，
 * 与工具调用共享紧凑间距、与正文气泡卡片保持清晰视觉边界。
 * 运行在 renderer；纯函数无副作用。
 */
import type {
  ConversationAssistantContentBlock,
  ConversationProjectionItem,
  ConversationToolItem,
  normalizeSessionEvents,
} from '../../../../shared/session-projection.js'
import { conversationItemKey } from './useStableConversationProjection.ts'

/** 正常结束后计算出的轮次折叠摘要元数据。 */
export interface CompletedTurnInfo {
  readonly firstSeq: number
  readonly answerSeq: number
  readonly label: string | null
}

/** 助手投影项类型别名。 */
export type AssistantProjectionItem = Extract<
  ConversationProjectionItem,
  { readonly type: 'assistant' }
>

/** 对话虚拟列表直接渲染的单行描述，与 `<ol>` 内的 `<li>` 一一对应。 */
export type VisibleConversationRow =
  | {
      readonly kind: 'process-toggle'
      readonly key: string
      readonly turn: number
      readonly seq: number
      readonly label: string
      readonly expanded: boolean
    }
  | {
      readonly kind: 'assistant-reasoning'
      readonly key: string
      readonly item: AssistantProjectionItem
      readonly block: ConversationAssistantContentBlock
      readonly active: boolean
      readonly isOnlyAssistantRow: boolean
    }
  | {
      readonly kind: 'assistant-text'
      readonly key: string
      readonly item: AssistantProjectionItem
      readonly blocks: readonly ConversationAssistantContentBlock[]
      readonly showCursor: boolean
      readonly showInterrupted: boolean
      readonly isFinalTextSegment: boolean
      readonly completedTurn: CompletedTurnInfo | undefined
    }
  | {
      readonly kind: 'assistant-status'
      readonly key: string
      readonly item: AssistantProjectionItem
      readonly statusKind: 'waiting' | 'streaming' | 'interrupted'
    }
  | {
      readonly kind: 'item'
      readonly key: string
      readonly item: Exclude<ConversationProjectionItem, AssistantProjectionItem>
    }

/** 提取助手消息的内容块列表，兼容仅有纯文本 `text` 字段的历史投影。 */
export function assistantBlocks(
  item: AssistantProjectionItem,
): readonly ConversationAssistantContentBlock[] {
  return (
    item.blocks ??
    (item.text.length === 0
      ? []
      : [{ type: 'text', index: 0, text: item.text, complete: item.status !== 'streaming' }])
  )
}

/** 正常结束后确定最终回答；中间回复没有消息操作，有过程内容时才提供折叠入口。 */
export function computeCompletedTurns(
  normalizedEvents: ReturnType<typeof normalizeSessionEvents>,
  items: readonly ConversationProjectionItem[],
): Map<number, CompletedTurnInfo> {
  const completed = new Set<number>()
  for (const event of normalizedEvents) {
    const data = event.data as { turn?: number; reason?: { kind?: string } } | null
    if (
      event.type === 'turn/end' &&
      typeof data?.turn === 'number' &&
      data.reason?.kind === 'completed'
    ) {
      completed.add(data.turn)
    }
  }
  const turns = new Map<number, (ConversationToolItem | AssistantProjectionItem)[]>()
  for (const item of items) {
    if (
      item.turn === null ||
      !completed.has(item.turn) ||
      (item.type !== 'tool' && item.type !== 'assistant')
    ) {
      continue
    }
    const members = turns.get(item.turn) ?? []
    members.push(item)
    turns.set(item.turn, members)
  }
  const result = new Map<number, CompletedTurnInfo>()
  for (const [turn, members] of turns) {
    const last = members.at(-1)
    const answer =
      last?.type === 'assistant' &&
      last.status === 'settled' &&
      (last.text.trim() !== '' || (last.images?.length ?? 0) > 0)
        ? last
        : null
    if (answer === null) continue
    const tools = members.filter(item => item.type === 'tool').length
    const messages = members.filter(item => item.type === 'assistant' && item !== answer).length
    const label =
      [
        tools > 0 ? `${String(tools)} 次工具调用` : '',
        messages > 0 ? `${String(messages)} 条消息` : '',
      ]
        .filter(Boolean)
        .join(' · ') ||
      (answer.blocks?.some(block => block.type === 'reasoning') ? '思考过程' : null)
    result.set(turn, { firstSeq: members[0]!.seq, answerSeq: answer.seq, label })
  }
  return result
}

type PartitionedAssistantSegment =
  | {
      readonly kind: 'reasoning'
      readonly block: ConversationAssistantContentBlock
      readonly blockPosition: number
    }
  | {
      readonly kind: 'text'
      readonly blocks: ConversationAssistantContentBlock[]
    }

function partitionAssistantBlocks(
  blocks: readonly ConversationAssistantContentBlock[],
  activeThinkingIndex: number | null,
): PartitionedAssistantSegment[] {
  const segments: PartitionedAssistantSegment[] = []
  let textBuffer: ConversationAssistantContentBlock[] = []
  const flushText = () => {
    if (textBuffer.length === 0) return
    segments.push({ kind: 'text', blocks: textBuffer })
    textBuffer = []
  }
  for (let position = 0; position < blocks.length; position += 1) {
    const block = blocks[position]
    if (block === undefined) continue
    // 正在流式开始的空思考块仍保留为独立过程行，避免连续思考阶段闪烁消失。
    const isActiveEmptyReasoning =
      block.type === 'reasoning' &&
      activeThinkingIndex !== null &&
      block.index === activeThinkingIndex
    if (block.text.length === 0 && !isActiveEmptyReasoning) continue
    if (block.type === 'reasoning') {
      flushText()
      segments.push({ kind: 'reasoning', block, blockPosition: position })
    } else {
      textBuffer.push(block)
    }
  }
  flushText()
  return segments
}

function appendTrailingAssistantStatus(options: {
  readonly rows: VisibleConversationRow[]
  readonly baseKey: string
  readonly item: AssistantProjectionItem
  readonly streaming: boolean
  readonly interrupted: boolean
  readonly activeThinkingIndex: number | null
  readonly hasStreamingTextAtTail: boolean
  readonly tailIsText: boolean
}): void {
  const {
    rows,
    baseKey,
    item,
    streaming,
    interrupted,
    activeThinkingIndex,
    hasStreamingTextAtTail,
    tailIsText,
  } = options
  if (streaming && activeThinkingIndex === null && !hasStreamingTextAtTail) {
    rows.push({
      kind: 'assistant-status',
      key: `${baseKey}:streaming`,
      item,
      statusKind: 'streaming',
    })
  } else if (interrupted && !tailIsText) {
    rows.push({
      kind: 'assistant-status',
      key: `${baseKey}:interrupted`,
      item,
      statusKind: 'interrupted',
    })
  }
}

function appendEmptySegmentAssistantRow(options: {
  readonly rows: VisibleConversationRow[]
  readonly baseKey: string
  readonly item: AssistantProjectionItem
  readonly completedTurn: CompletedTurnInfo | undefined
  readonly streaming: boolean
  readonly interrupted: boolean
}): void {
  const { rows, baseKey, item, completedTurn, streaming, interrupted } = options
  if ((item.images?.length ?? 0) > 0) {
    rows.push({
      kind: 'assistant-text',
      key: baseKey,
      item,
      blocks: [],
      showCursor: false,
      showInterrupted: interrupted,
      isFinalTextSegment: true,
      completedTurn,
    })
    return
  }
  if (streaming) {
    rows.push({ kind: 'assistant-status', key: baseKey, item, statusKind: 'streaming' })
  } else if (interrupted) {
    rows.push({ kind: 'assistant-status', key: baseKey, item, statusKind: 'interrupted' })
  }
}

function appendAssistantSegmentRows(options: {
  readonly rows: VisibleConversationRow[]
  readonly baseKey: string
  readonly item: AssistantProjectionItem
  readonly segments: readonly PartitionedAssistantSegment[]
  readonly textSegmentCount: number
  readonly activeThinkingIndex: number | null
  readonly hasStreamingTextAtTail: boolean
  readonly hasTrailingStatusRow: boolean
  readonly interrupted: boolean
  readonly tailIsText: boolean
  readonly completedTurn: CompletedTurnInfo | undefined
}): void {
  const {
    rows,
    baseKey,
    item,
    segments,
    textSegmentCount,
    activeThinkingIndex,
    hasStreamingTextAtTail,
    hasTrailingStatusRow,
    interrupted,
    tailIsText,
    completedTurn,
  } = options
  const hasTextSegment = textSegmentCount > 0
  const hasImages = (item.images?.length ?? 0) > 0
  const lastSegment = segments.at(-1)
  let seenTextSegments = 0
  for (const segment of segments) {
    if (segment.kind === 'reasoning') {
      rows.push({
        kind: 'assistant-reasoning',
        key: `${baseKey}:reasoning:${String(segment.block.index)}:${String(segment.blockPosition)}`,
        item,
        block: segment.block,
        active: activeThinkingIndex === segment.block.index,
        isOnlyAssistantRow:
          !hasTextSegment && !hasImages && !hasTrailingStatusRow && segments.length === 1,
      })
      continue
    }
    seenTextSegments += 1
    const isFinalTextSegment = seenTextSegments === textSegmentCount
    // 首段正文固定复用 baseKey，后续新增正文段按块索引命名，避免流式新增二段正文时触发首段卸载重挂。
    const textKey =
      seenTextSegments === 1 ? baseKey : `${baseKey}:text:${String(segment.blocks[0]!.index)}`
    rows.push({
      kind: 'assistant-text',
      key: textKey,
      item,
      blocks: segment.blocks,
      showCursor: hasStreamingTextAtTail && segment === lastSegment,
      showInterrupted: interrupted && isFinalTextSegment && tailIsText,
      isFinalTextSegment,
      completedTurn,
    })
  }
  if (!hasTextSegment && hasImages) {
    rows.push({
      kind: 'assistant-text',
      key: baseKey,
      item,
      blocks: [],
      showCursor: false,
      showInterrupted: interrupted,
      isFinalTextSegment: true,
      completedTurn,
    })
  }
}

function appendAssistantRows(
  rows: VisibleConversationRow[],
  item: AssistantProjectionItem,
  completedTurn: CompletedTurnInfo | undefined,
  hideReasoning: boolean,
): void {
  const baseKey = conversationItemKey(item)
  if (item.status === 'waiting') {
    rows.push({ kind: 'assistant-status', key: baseKey, item, statusKind: 'waiting' })
    return
  }

  const allBlocks = assistantBlocks(item)
  const visibleBlocks = hideReasoning
    ? allBlocks.filter(block => block.type !== 'reasoning')
    : allBlocks
  const lastBlock = visibleBlocks.at(-1)
  const streaming = item.status === 'streaming'
  const interrupted = item.status === 'interrupted'
  const activeThinkingIndex =
    streaming && lastBlock?.type === 'reasoning' && !lastBlock.complete ? lastBlock.index : null
  const segments = partitionAssistantBlocks(visibleBlocks, activeThinkingIndex)
  const textSegmentCount = segments.filter(segment => segment.kind === 'text').length

  if (segments.length === 0) {
    appendEmptySegmentAssistantRow({
      rows,
      baseKey,
      item,
      completedTurn,
      streaming,
      interrupted,
    })
    return
  }

  const tailIsText = segments.at(-1)?.kind === 'text'
  const hasStreamingTextAtTail = streaming && tailIsText
  const hasTrailingStatusRow =
    (streaming && activeThinkingIndex === null && !hasStreamingTextAtTail) ||
    (interrupted && !tailIsText)

  appendAssistantSegmentRows({
    rows,
    baseKey,
    item,
    segments,
    textSegmentCount,
    activeThinkingIndex,
    hasStreamingTextAtTail,
    hasTrailingStatusRow,
    interrupted,
    tailIsText,
    completedTurn,
  })
  appendTrailingAssistantStatus({
    rows,
    baseKey,
    item,
    streaming,
    interrupted,
    activeThinkingIndex,
    hasStreamingTextAtTail,
    tailIsText,
  })
}

/** 将会话投影展开为扁平可见行列表，保证思考块与正文卡片彼此独立且遵循轮次折叠状态。 */
export function buildVisibleConversationRows(
  items: readonly ConversationProjectionItem[],
  completed: ReadonlyMap<number, CompletedTurnInfo>,
  expandedProcesses: ReadonlySet<number>,
): VisibleConversationRow[] {
  const rows: VisibleConversationRow[] = []
  for (const item of items) {
    const completedTurn = item.turn === null ? undefined : completed.get(item.turn)
    const process = completedTurn?.label ? completedTurn : undefined
    const expanded = item.turn !== null && expandedProcesses.has(item.turn)
    if (process?.firstSeq === item.seq && item.turn !== null && process.label !== null) {
      rows.push({
        kind: 'process-toggle',
        key: `process-${String(item.turn)}`,
        turn: item.turn,
        seq: item.seq,
        label: process.label,
        expanded,
      })
    }
    if (
      process !== undefined &&
      !expanded &&
      (item.type === 'tool' || item.type === 'assistant') &&
      item.seq !== process.answerSeq
    ) {
      continue
    }
    if (item.type === 'assistant') {
      appendAssistantRows(rows, item, completedTurn, process !== undefined && !expanded)
      continue
    }
    rows.push({
      kind: 'item',
      key: conversationItemKey(item),
      item,
    })
  }
  return rows
}

/** 判断某行是否属于紧凑过程轨道（过程折叠、思考条、工具条、上下文、命令或轻状态提示）。 */
export function isCompactProcessRow(row: VisibleConversationRow | undefined): boolean {
  if (row === undefined) return false
  if (
    row.kind === 'process-toggle' ||
    row.kind === 'assistant-reasoning' ||
    row.kind === 'assistant-status'
  ) {
    return true
  }
  if (row.kind === 'assistant-text') return false
  const { item } = row
  if (item.type === 'command' && item.name === 'compact') return false
  return item.type !== 'user' && item.type !== 'error' && item.type !== 'warning'
}

/** 估算单条原生对话可见行的初始像素高度，供动态虚拟列表首帧布局使用。 */
export function estimateNativeRowHeight(row: VisibleConversationRow): number {
  if (
    row.kind === 'process-toggle' ||
    row.kind === 'assistant-reasoning' ||
    row.kind === 'assistant-status'
  ) {
    return 36
  }
  if (row.kind === 'assistant-text') {
    const length = row.blocks.reduce((sum, block) => sum + block.text.length, 0)
    const imageHeight = (row.item.images?.length ?? 0) > 0 ? 220 : 0
    return 64 + Math.min(480, Math.ceil(length / 70) * 24) + imageHeight
  }
  const { item } = row
  if (item.type === 'command' && item.name === 'compact') return 58
  if (item.type === 'user') {
    const imageHeight = (item.images?.length ?? 0) > 0 ? 140 : 0
    return 56 + Math.min(220, Math.ceil(item.text.length / 60) * 24) + imageHeight
  }
  return 38
}
