/**
 * 会话轨迹原始事件投影模型：运行在 renderer。
 * 将规范化后的 Session 事件流投影为按轮次分组的完整轨迹记录（输入、模型、工具、上下文、系统与压缩），
 * 保留原始工具参数、首字耗时与工具定义 Schema，并在事件循环结束后统一合并流式分片；
 * 本模块为纯数据投影，不持有运行时资源。
 */
import { normalizeSessionEvents } from '../../../../shared/session-projection.ts'
import { isRecord } from '../../../../shared/validation.ts'

type SessionEvent = ReturnType<typeof normalizeSessionEvents>[number]

/** 轨迹记录的分类枚举。 */
export type RecordKind = 'input' | 'model' | 'tool' | 'context' | 'system' | 'compaction'

/** 单条轨迹记录的完整投影结构，面向时间轴概览、表格行与右侧检查器。 */
export interface TraceRecord {
  id: string
  seq: number
  turn: number
  step: number | null
  kind: RecordKind
  name: string
  text: string
  input: string | null
  output: string | null
  thinking: string | null
  schema: string | null
  raw: string
  startedAt: number | null
  endedAt: number | null
  firstTokenAt: number | null
  status: 'running' | 'complete' | 'error' | 'interrupted'
  callId: string | null
  parentCallId: string | null
  usage: { input: number | null; output: number | null; reasoning: number | null } | null
}

/** 单个会话轮次及其包含的全部轨迹记录。 */
export interface TraceTurn {
  turn: number
  startedAt: number | null
  endedAt: number | null
  records: TraceRecord[]
}

/** 轨迹记录分类对应的简体中文展示标签。 */
export const recordLabels: Record<RecordKind, string> = {
  input: '用户',
  model: '助手',
  tool: '工具',
  context: '上下文',
  system: '系统',
  compaction: '压缩',
}

interface PendingChunkBlock {
  type: string
  text: string
}

interface ProjectionState {
  readonly turns: Map<number, TraceTurn>
  readonly models: Map<string, TraceRecord>
  readonly calls: Map<string, TraceRecord>
  readonly stepStarts: Map<string, number>
  readonly pendingChunks: Map<string, Map<number, PendingChunkBlock>>
  readonly attemptCounts: Map<string, number>
  toolDefinitions: unknown[]
  turn: number
  step: number | null
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 将任意事件或工具载荷序列化为适合检查器阅读的格式化字符串。 */
export function traceJson(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined) return ''
  return JSON.stringify(value, null, 2)
}

function extractBlockText(value: unknown, targetType = 'text'): string {
  if (typeof value === 'string') return targetType === 'text' ? value : ''
  if (!Array.isArray(value)) return ''
  const parts: string[] = []
  for (const rawBlock of value) {
    const block = asRecord(rawBlock)
    if (block.type === targetType) {
      const text = asString(block.text)
      if (text !== '') parts.push(text)
    } else if (block.type === 'tool-result') {
      const nested = extractBlockText(block.content, targetType)
      if (nested !== '') parts.push(nested)
    }
  }
  return parts.join('\n')
}

function extractAttachmentSummary(value: unknown): string {
  if (!Array.isArray(value)) return ''
  const names: string[] = []
  for (const rawBlock of value) {
    const block = asRecord(rawBlock)
    const blockType = asString(block.type)
    if (blockType !== 'image' && blockType !== 'file') continue
    const explicitName = asString(asRecord(block.attachment).name)
    const fallbackName = blockType === 'image' ? '图片附件' : '文件附件'
    names.push(explicitName || fallbackName)
  }
  return names.join('、')
}

function parseTraceUsage(value: unknown): TraceRecord['usage'] {
  const data = asRecord(value)
  if (Object.keys(data).length === 0) return null
  return {
    input: asFiniteNumber(data.inputTokens),
    output: asFiniteNumber(data.outputTokens),
    reasoning: asFiniteNumber(data.reasoningTokens),
  }
}

function ensureTurn(state: ProjectionState, turnId: number): TraceTurn {
  let entry = state.turns.get(turnId)
  if (entry === undefined) {
    entry = { turn: turnId, startedAt: null, endedAt: null, records: [] }
    state.turns.set(turnId, entry)
  }
  return entry
}

function createRecord(state: ProjectionState, kind: RecordKind, event: SessionEvent): TraceRecord {
  return {
    id: `${kind}-${String(event.seq)}`,
    seq: event.seq,
    turn: state.turn,
    step: state.step,
    kind,
    name: recordLabels[kind],
    text: '',
    input: null,
    output: null,
    thinking: null,
    schema: null,
    raw: traceJson(event.data),
    startedAt: event.time,
    endedAt: event.time,
    firstTokenAt: null,
    status: 'complete',
    callId: null,
    parentCallId: null,
    usage: null,
  }
}

function classifyMessageKind(eventType: string, data: Record<string, unknown>): RecordKind {
  if (eventType === 'system/message') return 'system'
  if (eventType === 'compaction/summary') return 'compaction'
  const sourceKind = asRecord(data.source).kind
  if (sourceKind !== undefined && sourceKind !== 'user') return 'context'
  return 'input'
}

function extractMessageBlocks(eventType: string, data: Record<string, unknown>): unknown {
  if (eventType === 'system/message') return asRecord(data.message).content
  if (eventType === 'compaction/summary') return data.summary
  return data.content
}

function handleMessageEvent(
  state: ProjectionState,
  owner: TraceTurn,
  event: SessionEvent,
  data: Record<string, unknown>,
): void {
  const kind = classifyMessageKind(event.type, data)
  const record = createRecord(state, kind, event)
  const blocks = extractMessageBlocks(event.type, data)
  record.text = extractBlockText(blocks) || extractAttachmentSummary(blocks)
  record.input = record.text
  if (record.text !== '') owner.records.push(record)
}

function ensureModelRecord(
  state: ProjectionState,
  owner: TraceTurn,
  modelKey: string,
  event: SessionEvent,
): TraceRecord {
  let record = state.models.get(modelKey)
  if (record !== undefined) return record
  record = createRecord(state, 'model', event)
  const attemptIndex = state.attemptCounts.get(modelKey) ?? 0
  record.id = `model-${modelKey}-${String(attemptIndex)}`
  record.startedAt = state.stepStarts.get(modelKey) ?? null
  record.endedAt = null
  record.status = 'running'
  owner.records.push(record)
  state.models.set(modelKey, record)
  return record
}

function appendAssistantChunk(
  state: ProjectionState,
  record: TraceRecord,
  modelKey: string,
  event: SessionEvent,
): void {
  const chunk = asRecord(asRecord(event.data).chunk)
  if (chunk.type === 'usage') record.usage = parseTraceUsage(chunk.usage)
  if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') return
  record.firstTokenAt ??= event.time
  let blocks = state.pendingChunks.get(modelKey)
  if (blocks === undefined) {
    blocks = new Map()
    state.pendingChunks.set(modelKey, blocks)
  }
  const index = asFiniteNumber(chunk.index) ?? 0
  const previous = blocks.get(index)
  blocks.set(index, {
    type: asString(chunk.type),
    text: (previous?.text ?? '') + asString(chunk.text),
  })
}

function joinStringArray(value: unknown): string {
  if (!Array.isArray(value)) return ''
  return value.filter((item): item is string => typeof item === 'string').join('')
}

function hasNonEmptyString(value: unknown): boolean {
  return Array.isArray(value) && value.some(item => typeof item === 'string' && item.length > 0)
}

function applyStreamTimeline(record: TraceRecord, stream: unknown, isAttempt: boolean): void {
  if (!Array.isArray(stream)) return
  for (const entry of stream) {
    const timed = asRecord(entry)
    const chunk = asRecord(timed.chunk)
    if (chunk.type === 'usage') record.usage = parseTraceUsage(chunk.usage) ?? record.usage
    if (isAttempt && timed.type === 'text-chunks') {
      record.output = (record.output ?? '') + joinStringArray(timed.texts)
    } else if (isAttempt && timed.type === 'reasoning-chunks') {
      record.thinking = (record.thinking ?? '') + joinStringArray(timed.texts)
    }
    const isGroupedChunk =
      timed.type === 'text-chunks' ||
      timed.type === 'reasoning-chunks' ||
      timed.type === 'tool-call-chunks'
    if (isGroupedChunk) {
      const members = timed.type === 'tool-call-chunks' ? timed.args : timed.texts
      if (hasNonEmptyString(members)) record.firstTokenAt ??= asFiniteNumber(timed.time0)
    }
    const isDeltaChunk =
      chunk.type === 'text-delta' ||
      chunk.type === 'reasoning-delta' ||
      chunk.type === 'tool-call-delta'
    if (isDeltaChunk) record.firstTokenAt ??= asFiniteNumber(timed.time)
  }
}

function extractToolCallNames(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return []
  const names: string[] = []
  for (const rawBlock of blocks) {
    const block = asRecord(rawBlock)
    if (block.type === 'tool-call') names.push(asString(block.name))
  }
  return names
}

function resolveAssistantSummaryText(
  record: TraceRecord,
  blocks: unknown,
  toolNames: readonly string[],
): string {
  if (record.output) return record.output
  if (record.thinking) return record.thinking
  if (toolNames.length > 0) return `调用 ${toolNames.join('、')}`
  return extractAttachmentSummary(blocks) || '模型响应'
}

function finalizeAssistantMessage(
  state: ProjectionState,
  record: TraceRecord,
  modelKey: string,
  event: SessionEvent,
): void {
  const data = asRecord(event.data)
  const blocks = asRecord(data.message).content
  record.output = extractBlockText(blocks)
  record.thinking = extractBlockText(blocks, 'reasoning') || null
  const toolNames = extractToolCallNames(blocks)
  record.text = resolveAssistantSummaryText(record, blocks, toolNames)
  record.raw = traceJson(event.data)
  record.usage = parseTraceUsage(data.usage) ?? record.usage
  record.endedAt = event.time
  const isAttempt = event.type === 'assistant/attempt'
  record.status = data.interrupted === true || isAttempt ? 'interrupted' : 'complete'

  applyStreamTimeline(record, data.stream, isAttempt)

  if (isAttempt) {
    const preview = record.output || record.thinking
    record.text = preview ? `未完成的模型尝试：${preview}` : '未完成的模型尝试'
    state.models.delete(modelKey)
    state.pendingChunks.delete(modelKey)
    state.stepStarts.delete(modelKey)
    state.attemptCounts.set(modelKey, (state.attemptCounts.get(modelKey) ?? 0) + 1)
  } else {
    state.pendingChunks.delete(modelKey)
  }
}

function findToolSchema(definitions: readonly unknown[], toolName: string): string | null {
  const matched = definitions.find(definition => {
    const item = asRecord(definition)
    return item.name === toolName || asRecord(item.function).name === toolName
  })
  return matched === undefined ? null : traceJson(matched)
}

function handleToolStartEvent(
  state: ProjectionState,
  owner: TraceTurn,
  event: SessionEvent,
  data: Record<string, unknown>,
): void {
  const callId = asString(data.callId ?? data.subCallId)
  if (state.calls.has(callId)) return
  const record = createRecord(state, 'tool', event)
  record.name = asString(data.name) || '工具'
  record.callId = callId || null
  record.parentCallId = asString(data.parentCallId) || null
  record.input = traceJson(data.arguments)
  record.text = `${record.name} ${record.input}`
  record.endedAt = null
  record.status = 'running'
  record.schema = findToolSchema(state.toolDefinitions, record.name)
  owner.records.push(record)
  if (callId !== '') state.calls.set(callId, record)
}

function isToolErrorResult(
  data: Record<string, unknown>,
  message: Record<string, unknown>,
): boolean {
  if (message.isError === true || data.isError === true || data.error !== undefined) return true
  if (!Array.isArray(message.content)) return false
  return message.content.some(block => asRecord(block).isError === true)
}

function handleToolResultEvent(
  state: ProjectionState,
  owner: TraceTurn,
  event: SessionEvent,
  data: Record<string, unknown>,
): void {
  const message = asRecord(data.message)
  const callId = asString(data.callId ?? data.subCallId ?? asRecord(message.source).callId)
  let record = state.calls.get(callId)
  if (record === undefined) {
    record = createRecord(state, 'tool', event)
    record.startedAt = null
    record.callId = callId || null
    record.name = asString(data.name) || '工具结果'
    record.parentCallId = asString(data.parentCallId) || null
    owner.records.push(record)
    if (callId !== '') state.calls.set(callId, record)
  }
  const rawContent = message.content ?? data.content
  record.output = extractBlockText(rawContent) || traceJson(rawContent)
  const outputSuffix = record.output ? ` → ${record.output}` : ''
  record.text = `${record.name} ${record.input ?? ''}${outputSuffix}`
  record.endedAt = event.time
  record.status = isToolErrorResult(data, message) ? 'error' : 'complete'
  record.raw = traceJson({ arguments: record.input, result: event.data })
}

function dispatchTraceEvent(state: ProjectionState, event: SessionEvent): void {
  const data = asRecord(event.data)
  state.turn = asFiniteNumber(data.turn) ?? state.turn
  state.step = asFiniteNumber(data.step) ?? state.step
  const owner = ensureTurn(state, state.turn)
  const modelKey = `${String(state.turn)}:${String(state.step ?? event.seq)}`

  if (event.type === 'turn/start') {
    owner.startedAt = event.time
    state.step = null
    return
  }
  if (event.type === 'turn/end') {
    owner.endedAt = event.time
    for (const record of owner.records) {
      if (record.status === 'running') record.status = 'interrupted'
    }
    state.turn = 0
    state.step = null
    return
  }
  if (event.type === 'step/start') {
    state.stepStarts.set(modelKey, event.time)
    return
  }
  if (event.type === 'request/header') {
    const definitions = asRecord(data.header).tools
    state.toolDefinitions = Array.isArray(definitions) ? definitions : []
    return
  }
  if (
    event.type === 'user/message' ||
    event.type === 'system/message' ||
    event.type === 'compaction/summary'
  ) {
    handleMessageEvent(state, owner, event, data)
    return
  }
  if (
    event.type === 'assistant/chunk' ||
    event.type === 'assistant/message' ||
    event.type === 'assistant/attempt'
  ) {
    const record = ensureModelRecord(state, owner, modelKey, event)
    if (event.type === 'assistant/chunk') appendAssistantChunk(state, record, modelKey, event)
    else finalizeAssistantMessage(state, record, modelKey, event)
    return
  }
  if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
    handleToolStartEvent(state, owner, event, data)
    return
  }
  if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
    handleToolResultEvent(state, owner, event, data)
  }
}

function flushPendingModelChunks(state: ProjectionState): void {
  // 流式分片统一在事件循环结束后一次性按块序号归并，避免每个 chunk 重复拼接退化为平方/立方复杂度。
  for (const [modelKey, blocks] of state.pendingChunks) {
    const record = state.models.get(modelKey)
    if (record === undefined) continue
    const ordered = [...blocks.entries()].toSorted((a, b) => a[0] - b[0]).map(([, block]) => block)
    record.output = ordered
      .filter(block => block.type === 'text-delta')
      .map(block => block.text)
      .join('\n')
    record.thinking = ordered
      .filter(block => block.type === 'reasoning-delta')
      .map(block => block.text)
      .join('\n')
    record.text = record.output || record.thinking || '正在生成…'
  }
}

/**
 * 将原始会话历史投影为按轮次排列的轨迹结构。
 * 参数不经过对话摘要截断，缺失的起止时间与工具 Schema 保持为 null 而不杜撰。
 */
export function projectTrace(history: unknown, running = false): TraceTurn[] {
  const state: ProjectionState = {
    turns: new Map(),
    models: new Map(),
    calls: new Map(),
    stepStarts: new Map(),
    pendingChunks: new Map(),
    attemptCounts: new Map(),
    toolDefinitions: [],
    turn: 0,
    step: null,
  }

  for (const event of normalizeSessionEvents(history)) {
    dispatchTraceEvent(state, event)
  }
  flushPendingModelChunks(state)

  const sortedTurns = [...state.turns.values()]
    .filter(item => item.records.length > 0)
    .toSorted((a, b) => a.records[0]!.seq - b.records[0]!.seq)

  for (const owner of sortedTurns) {
    if (running && owner.endedAt === null) continue
    for (const record of owner.records) {
      if (record.status === 'running') record.status = 'interrupted'
    }
  }
  return sortedTurns
}

/** 计算单条轨迹记录的真实耗时（毫秒）；缺少起点或终点时间戳时返回 null。 */
export function traceDuration(record: TraceRecord): number | null {
  if (record.startedAt === null || record.endedAt === null) return null
  return Math.max(0, record.endedAt - record.startedAt)
}

/** 将轨迹记录文本折叠为单行并截断至最多 500 个字符，供时间轴提示与表格摘要使用。 */
export function traceSummary(record: TraceRecord): string {
  return record.text.replace(/\s+/gu, ' ').slice(0, 500)
}

/** 将毫秒耗时格式化为面向中文界面的紧凑时长文本，未知耗时返回短横线占位。 */
export function formatTraceDuration(value: number | null): string {
  if (value === null) return '—'
  if (value < 1000) return `${String(Math.round(value))} 毫秒`
  const digits = value < 10_000 ? 2 : 1
  return `${(value / 1000).toFixed(digits)} 秒`
}
