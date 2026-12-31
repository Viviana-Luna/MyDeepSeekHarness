/**
 * 对话投影辅助规约器：封装流式助手草稿拼接、命令/自动压缩卡片更新与工具调用配对逻辑。
 *
 * 作为 `src/shared/session-conversation-projector.ts` 的无状态纯辅助模块，供对话投影状态机调用，
 * 不持有任何跨调用的全局状态或外部资源。
 */
import {
  parseDesktopCommandDoneEventData,
  parseDesktopCommandRunEventData,
} from './session-capabilities.ts'
import {
  callIdFromData,
  contentText,
  extractAssistantMessageId,
  extractCompactionSummaryStats,
  extractToolResultDetails,
  formatConversationCallArguments,
  formatToolResultSummary,
  nameFromData,
  nonNegativeInteger,
  readableString,
  type ParsedAssistantContent,
} from './session-projection-parsers.ts'
import type {
  CanonicalSessionEvent,
  ConversationAssistantContentBlock,
  ConversationAssistantMessageItem,
  ConversationAssistantStatus,
  ConversationCommandItem,
  ConversationProjectionItem,
  ConversationRetryState,
  ConversationToolItem,
} from './session-projection-types.ts'
import { isRecord, type UnknownRecord } from './validation.ts'

/** 对话投影期间允许被占位或撤除的可变条目槽位。 */
export type MutableConversationSlot = ConversationProjectionItem | null

/** 单步流式生成中维护的文本/推理块状态。 */
export interface StreamedBlockState {
  kind: 'text' | 'reasoning' | 'other'
  text: string
  complete: boolean
}

/** 单个 `(turn, step)` 对应的助手流式回复草稿。 */
export interface AssistantDraftState {
  readonly turn: number
  readonly step: number
  firstSeq: number
  firstTime: number
  latestSeq: number
  readonly order: number[]
  readonly blocks: Map<number, StreamedBlockState>
  itemIndex: number | null
  final: boolean
}

/** 当前步骤上待恢复的 LLM 重试游标。 */
export interface PendingRetryCursor {
  readonly turn: number
  readonly step: number
  readonly seq: number
  readonly state: ConversationRetryState
}

/** 命令与自动压缩卡片归并所需的上下文引用。 */
export interface CommandReductionContext {
  readonly items: MutableConversationSlot[]
  readonly commandItemIndexes: Map<string, number>
  readonly autoCompactionItemIndexes: Map<string, number>
  readonly eventBySeq: ReadonlyMap<number, CanonicalSessionEvent>
}

/** 工具调用与结果配对所需的上下文引用。 */
export interface ToolReductionContext {
  readonly items: MutableConversationSlot[]
  readonly toolNames: Map<string, string>
  readonly toolItemIndexes: Map<string, number>
}

/** 构造 `(turn, step)` 复合草稿键。 */
export function assistantDraftKey(turn: number, step: number): string {
  return `${String(turn)}:${String(step)}`
}

function resolveStreamBlockKind(rawType: unknown): StreamedBlockState['kind'] {
  if (rawType === 'text') return 'text'
  if (rawType === 'reasoning') return 'reasoning'
  return 'other'
}

function ensureDraftBlock(
  draft: AssistantDraftState,
  index: number,
  kind: StreamedBlockState['kind'],
): StreamedBlockState {
  const existing = draft.blocks.get(index)
  if (existing !== undefined && existing.kind === kind) return existing
  if (existing === undefined) draft.order.push(index)
  const created: StreamedBlockState = { kind, text: '', complete: false }
  draft.blocks.set(index, created)
  return created
}

/** 将一条 `assistant/chunk` 事件增量合入对应的助手草稿。 */
export function applyChunkToDraft(draft: AssistantDraftState, event: CanonicalSessionEvent): void {
  if (!isRecord(event.data) || !isRecord(event.data.chunk)) return
  const { chunk } = event.data
  draft.latestSeq = Math.max(draft.latestSeq, event.seq)
  const index = nonNegativeInteger(chunk.index)
  if (index === null) return

  if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
    const block = ensureDraftBlock(draft, index, 'text')
    block.text += chunk.text
    block.complete = false
    return
  }
  if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
    const block = ensureDraftBlock(draft, index, 'reasoning')
    block.text += chunk.text
    block.complete = false
    return
  }
  if (chunk.type === 'block-start') {
    ensureDraftBlock(draft, index, resolveStreamBlockKind(chunk.blockType))
    return
  }
  if (chunk.type === 'block-end' && isRecord(chunk.block)) {
    const block = ensureDraftBlock(draft, index, resolveStreamBlockKind(chunk.block.type))
    block.text = typeof chunk.block.text === 'string' ? chunk.block.text : ''
    block.complete = true
    return
  }
  if (chunk.type === 'tool-call-delta') {
    ensureDraftBlock(draft, index, 'other')
  }
}

/** 将流式草稿的块字典物化为有序的正文与推理内容结构。 */
export function materializeDraftContent(draft: AssistantDraftState): ParsedAssistantContent {
  const blocks: ConversationAssistantContentBlock[] = []
  for (const index of draft.order.toSorted((left, right) => left - right)) {
    const block = draft.blocks.get(index)
    if (block === undefined || block.kind === 'other') continue
    blocks.push({
      type: block.kind,
      index,
      text: block.text.trim(),
      complete: block.complete,
    })
  }
  const textParts: string[] = []
  for (const index of draft.order) {
    const block = draft.blocks.get(index)
    if (block?.kind === 'text' && block.text.length > 0) textParts.push(block.text)
  }
  return { text: textParts.join('\n').trim(), blocks, images: [] }
}

/** 判断解析后的助手内容是否包含至少一项可见正文、推理块或图片附件。 */
export function hasVisibleAssistantContent(content: ParsedAssistantContent): boolean {
  return (
    content.text.length > 0 ||
    content.blocks.some(block => block.type === 'reasoning') ||
    content.images.length > 0
  )
}

/** 根据草稿坐标、正文内容与落盘状态构建助手对话条目。 */
export function buildAssistantItem(
  draft: AssistantDraftState,
  content: ParsedAssistantContent,
  status: ConversationAssistantStatus,
  event?: CanonicalSessionEvent,
): ConversationAssistantMessageItem {
  const existingSeq = draft.itemIndex === null ? null : draft.firstSeq
  const messageId =
    status === 'settled' && event !== undefined ? extractAssistantMessageId(event) : undefined
  const hasReasoning = content.blocks.some(block => block.type === 'reasoning')
  return {
    type: 'assistant',
    seq: existingSeq ?? event?.seq ?? draft.firstSeq,
    latestSeq: event?.seq ?? draft.latestSeq,
    time: event?.time ?? draft.firstTime,
    turn: draft.turn,
    step: draft.step,
    text: content.text,
    ...(messageId === undefined ? {} : { messageId }),
    ...(hasReasoning ? { blocks: content.blocks } : {}),
    ...(content.images.length > 0 ? { images: content.images } : {}),
    status,
  }
}

/** 从 `llm/retry` 事件中提取待执行的重试游标；字段不合法时返回 undefined。 */
export function parseLlmRetryCursor(
  event: CanonicalSessionEvent,
  turn: number,
  step: number,
): PendingRetryCursor | undefined {
  const { data } = event
  if (
    !isRecord(data) ||
    typeof data.retryId !== 'string' ||
    data.retryId.length === 0 ||
    typeof data.retry !== 'number' ||
    !Number.isSafeInteger(data.retry) ||
    data.retry <= 0 ||
    typeof data.delayMs !== 'number' ||
    !Number.isFinite(data.delayMs) ||
    data.delayMs < 0
  ) {
    return undefined
  }
  const failure = isRecord(data.failure) ? data.failure : null
  const maxAttempts =
    typeof data.maxRetries === 'number' &&
    Number.isSafeInteger(data.maxRetries) &&
    data.maxRetries >= data.retry
      ? data.maxRetries
      : undefined
  return {
    turn,
    step,
    seq: event.seq,
    state: {
      retryId: data.retryId,
      attempt: data.retry,
      nextAt: event.time + data.delayMs,
      started: false,
      ...(maxAttempts === undefined ? {} : { maxAttempts }),
      message:
        typeof failure?.message === 'string'
          ? failure.message.slice(0, 4_000)
          : '模型请求暂时未完成',
    },
  }
}

function autoCompactionId(data: UnknownRecord, seq: number): string {
  return readableString(data.compactionId) ?? `auto-compact-${String(seq)}`
}

function applyAutoCompactionSummary(
  context: CommandReductionContext,
  event: CanonicalSessionEvent,
  data: UnknownRecord,
  turn: number | null,
): void {
  const compactionId = autoCompactionId(data, event.seq)
  const stats = extractCompactionSummaryStats(data)
  const summary =
    stats.count !== null && stats.tokens !== null
      ? `已自动压缩 ${String(stats.count)} 条历史记录（约 ${String(stats.tokens)} tokens）`
      : '已自动压缩较早的会话上下文'
  const index = context.autoCompactionItemIndexes.get(compactionId)
  const existing = index === undefined ? undefined : context.items[index]
  const started = existing?.type === 'command' ? existing : undefined
  const item: ConversationCommandItem = {
    type: 'command',
    commandId: compactionId,
    name: 'compact',
    seq: started?.seq ?? event.seq,
    latestSeq: event.seq,
    time: started?.time ?? event.time,
    turn: started?.turn ?? turn,
    status: 'success',
    summary,
    details: stats.details,
  }
  if (index === undefined) {
    context.autoCompactionItemIndexes.set(compactionId, context.items.push(item) - 1)
  } else {
    context.items[index] = item
  }
}

function applyAutoCompactionEnd(
  context: CommandReductionContext,
  event: CanonicalSessionEvent,
  data: UnknownRecord,
  turn: number | null,
): void {
  const compactionId = readableString(data.compactionId)
  const index =
    compactionId === null ? undefined : context.autoCompactionItemIndexes.get(compactionId)
  const existing = index === undefined ? undefined : context.items[index]
  const started = existing?.type === 'command' ? existing : undefined

  if (typeof data.error !== 'string') {
    if (index !== undefined && started !== undefined && started.status === 'running') {
      context.items[index] = {
        ...started,
        latestSeq: event.seq,
        status: 'success',
        summary: started.summary ?? '已自动压缩较早的会话上下文',
      }
    }
    return
  }
  const failure = isRecord(data.failure) ? data.failure : null
  // 用户主动取消压缩不展示错误卡片，若已有运行中压缩行则直接撤除。
  if (failure?.code === 'ABORTED') {
    if (index !== undefined) context.items[index] = null
    return
  }
  const errorText = data.error.slice(0, 3_500)
  if (index !== undefined && started !== undefined) {
    context.items[index] = {
      ...started,
      latestSeq: event.seq,
      status: 'error',
      summary: `上下文压缩失败：${errorText}`,
      details:
        typeof failure?.code === 'string'
          ? `${failure.code.slice(0, 120)}\n${errorText}`
          : errorText,
    }
    return
  }
  context.items.push({
    type: 'warning',
    seq: event.seq,
    time: event.time,
    turn,
    message: `上下文压缩失败：${errorText}`,
    ...(typeof failure?.code === 'string' ? { code: failure.code.slice(0, 120) } : {}),
  })
}

function applyCommandDone(
  context: CommandReductionContext,
  event: CanonicalSessionEvent,
  turn: number | null,
): void {
  const data = parseDesktopCommandDoneEventData(event.data, event.seq)
  if (data === null) return
  const index = context.commandItemIndexes.get(data.commandId)
  const previous = index === undefined ? undefined : context.items[index]
  const started = previous?.type === 'command' ? previous : undefined
  let name = started?.name ?? null
  let summary = data.text?.trim() || null
  let details = data.text?.includes('\n') ? data.text : null

  const source =
    data.kind === 'success' && data.sourceEventSeq !== undefined
      ? context.eventBySeq.get(data.sourceEventSeq)
      : undefined
  if (
    source?.type === 'compaction/summary' &&
    isRecord(source.data) &&
    source.data.sourceCommandId === data.commandId
  ) {
    name = 'compact'
    const stats = extractCompactionSummaryStats(source.data)
    if (stats.count !== null && stats.tokens !== null) {
      summary = `已压缩 ${String(stats.count)} 条历史记录（约 ${String(stats.tokens)} tokens）`
    }
    details = contentText(source.data.summary).trim() || details
  }

  const item: ConversationCommandItem = {
    type: 'command',
    commandId: data.commandId,
    name,
    seq: started?.seq ?? event.seq,
    latestSeq: event.seq,
    time: started?.time ?? event.time,
    turn: started?.turn ?? turn,
    status: data.kind,
    summary,
    details,
  }
  if (index === undefined)
    context.commandItemIndexes.set(data.commandId, context.items.push(item) - 1)
  else context.items[index] = item
}

/** 处理自动压缩（`compaction/*`）与手动斜杠命令（`command/*`）事件，命中时返回 true。 */
export function reduceCompactionOrCommandEvent(
  context: CommandReductionContext,
  event: CanonicalSessionEvent,
  turn: number | null,
): boolean {
  if (
    event.type === 'compaction/start' &&
    isRecord(event.data) &&
    event.data.sourceCommandId === undefined
  ) {
    const compactionId = autoCompactionId(event.data, event.seq)
    context.autoCompactionItemIndexes.set(compactionId, context.items.length)
    context.items.push({
      type: 'command',
      commandId: compactionId,
      name: 'compact',
      seq: event.seq,
      latestSeq: event.seq,
      time: event.time,
      turn,
      status: 'running',
      summary: '上下文接近容量上限，正在自动压缩历史…',
      details: null,
    })
    return true
  }
  if (
    event.type === 'compaction/summary' &&
    isRecord(event.data) &&
    event.data.sourceCommandId === undefined
  ) {
    applyAutoCompactionSummary(context, event, event.data, turn)
    return true
  }
  if (
    event.type === 'compaction/end' &&
    isRecord(event.data) &&
    event.data.sourceCommandId === undefined
  ) {
    applyAutoCompactionEnd(context, event, event.data, turn)
    return true
  }
  if (event.type === 'command/run') {
    const data = parseDesktopCommandRunEventData(event.data)
    if (data !== null) {
      context.commandItemIndexes.set(data.commandId, context.items.length)
      context.items.push({
        type: 'command',
        commandId: data.commandId,
        name: data.name,
        seq: event.seq,
        latestSeq: event.seq,
        time: event.time,
        turn,
        status: 'running',
        summary: null,
        details: null,
      })
    }
    return true
  }
  if (event.type === 'command/done') {
    applyCommandDone(context, event, turn)
    return true
  }
  return false
}

/** 处理对话视图中的 `tool/call` 与 `tool/result` 配对规约。 */
export function reduceToolEvent(
  context: ToolReductionContext,
  event: CanonicalSessionEvent,
  turn: number | null,
): void {
  if (event.type === 'tool/call') {
    const callId = callIdFromData(event.data)
    const name = nameFromData(event.data)
    const argsView = formatConversationCallArguments(event.data)
    if (callId !== null && name !== null) context.toolNames.set(callId, name)
    const item: ConversationToolItem = {
      type: 'tool',
      seq: event.seq,
      latestSeq: event.seq,
      time: event.time,
      endTime: null,
      turn,
      callId,
      name,
      summary: argsView.summary,
      argumentsText: argsView.text,
      resultText: null,
      status: 'running',
      isError: false,
    }
    const index = context.items.push(item) - 1
    if (callId !== null) context.toolItemIndexes.set(callId, index)
    return
  }

  if (event.type !== 'tool/result') return
  const callId = callIdFromData(event.data)
  const name =
    callId === null
      ? nameFromData(event.data)
      : (context.toolNames.get(callId) ?? nameFromData(event.data))
  const result = formatToolResultSummary(event.data, name)
  const resultText = extractToolResultDetails(event.data).text.trim() || null
  const index = callId === null ? undefined : context.toolItemIndexes.get(callId)
  const previous = index === undefined ? undefined : context.items[index]

  if (index !== undefined && previous !== null && previous?.type === 'tool') {
    context.items[index] = {
      ...previous,
      latestSeq: event.seq,
      endTime: event.time,
      name: previous.name ?? name,
      summary: previous.summary.length > 0 ? previous.summary : result.summary,
      resultText,
      status: result.isError ? 'error' : 'settled',
      isError: result.isError,
    }
    return
  }
  context.items.push({
    type: 'tool',
    seq: event.seq,
    latestSeq: event.seq,
    time: event.time,
    endTime: event.time,
    turn,
    callId,
    name,
    summary: result.summary,
    argumentsText: null,
    resultText,
    status: result.isError ? 'error' : 'settled',
    isError: result.isError,
  })
}
