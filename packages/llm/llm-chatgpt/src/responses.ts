/**
 * ChatGPT Responses SSE 事件流解析器：负责分帧解码、输出条目状态机与终结一致性核对。
 * 运行在后台 Runtime 进程；持有响应体的 ReadableStream reader，退出或取消时始终取消并释放锁。
 */
import { createParser } from 'eventsource-parser'
import { LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  MAX_RESPONSE_BYTES,
  classifyResponseError,
  failInvalidResponse,
  isRecord,
  parseTokenUsage,
  requireText,
} from './protocol.ts'
import type { RecordValue } from './protocol.ts'
import { buildReplayEnvelope, parseCompletedOutputItem } from './replay.ts'
import type { CompletedOutputItem } from './replay.ts'

const MAX_OUTPUT_ITEMS = 4096
const SUPPORTED_ITEM_TYPES = new Set(['message', 'reasoning', 'function_call', 'compaction'])
const TERMINAL_ERROR_EVENTS = new Set(['response.failed', 'error', 'response.incomplete'])
const DELTA_EVENTS = new Set([
  'response.output_text.delta',
  'response.refusal.delta',
  'response.reasoning_summary_text.delta',
  'response.function_call_arguments.delta',
])

/** 流式解析 Responses 响应体所需的具名参数。 */
export interface ResponseStreamOptions {
  body: ReadableStream<Uint8Array>
  signal: AbortSignal
  onActivity: () => void
  accountId: string
  model: string
  replayedCompaction?: boolean
}

type LegacyStreamTail = [
  activity: () => void,
  accountId: string,
  model: string,
  replayedCompaction?: boolean,
]

interface OutputItemSlot {
  index: number
  rawItem: RecordValue
  done: boolean
  completed?: CompletedOutputItem
}

function normalizeStreamOptions(
  first: ReadableStream<Uint8Array> | ResponseStreamOptions,
  signal: AbortSignal | undefined,
  rest: LegacyStreamTail | [],
): ResponseStreamOptions {
  if (!(first instanceof ReadableStream)) {
    return first
  }
  const [onActivity, accountId, model, replayedCompaction = false] = rest as LegacyStreamTail
  return {
    body: first,
    signal: signal!,
    onActivity,
    accountId,
    model,
    replayedCompaction,
  }
}

function parseSseDataEvent(rawData: string): RecordValue {
  if (rawData === '[DONE]') {
    throw new LlmError('ChatGPT 响应缺少完成事件', 'STREAM_CLOSED')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawData)
  } catch {
    failInvalidResponse('ChatGPT 事件不是有效 JSON')
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    failInvalidResponse('ChatGPT 事件结构无效')
  }
  return parsed
}

async function* decodeSseEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onActivity: () => void,
): AsyncGenerator<RecordValue> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bufferedPayloads: string[] = []
  let receivedBytes = 0

  const parser = createParser({
    maxBufferSize: MAX_RESPONSE_BYTES,
    onEvent: event => {
      bufferedPayloads.push(event.data)
    },
    onError: error => {
      if (error.type === 'max-buffer-size-exceeded') {
        failInvalidResponse('ChatGPT 事件超过大小限制')
      }
    },
  })

  const cancelOnAbort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', cancelOnAbort, { once: true })

  try {
    for (;;) {
      signal.throwIfAborted()
      // 必须严格顺序消费底层流分片，避免并发读触发 reader 锁冲突。
      // oxlint-disable-next-line no-await-in-loop
      const step = await reader.read()
      signal.throwIfAborted()
      if (step.done) break
      onActivity()
      receivedBytes += step.value.byteLength
      if (receivedBytes > MAX_RESPONSE_BYTES) {
        failInvalidResponse('ChatGPT 响应超过大小限制')
      }
      parser.feed(decoder.decode(step.value, { stream: true }))
      const batch = bufferedPayloads
      bufferedPayloads = []
      for (const payload of batch) {
        yield parseSseDataEvent(payload)
      }
    }
    throw new LlmError('ChatGPT 响应在完成前中断', 'STREAM_CLOSED')
  } finally {
    signal.removeEventListener('abort', cancelOnAbort)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function mapBlockStartType(itemType: string): 'text' | 'reasoning' | 'tool-call' {
  if (itemType === 'message') return 'text'
  if (itemType === 'reasoning') return 'reasoning'
  return 'tool-call'
}

function resolveCompactionOutcome(
  slots: readonly OutputItemSlot[],
  replayedCompaction: boolean,
): 'created' | 'replayed' | 'none' {
  if (slots.some(slot => slot.rawItem.type === 'compaction')) return 'created'
  if (replayedCompaction) return 'replayed'
  return 'none'
}

function extractFailureDetail(event: RecordValue, response: RecordValue): RecordValue {
  if (isRecord(response.error)) return response.error
  if (isRecord(event.error)) return event.error
  return event
}

function reconcileCompletedOutput(output: unknown, slots: readonly OutputItemSlot[]): void {
  if (output === undefined) return
  if (!Array.isArray(output) || (output.length !== 0 && output.length !== slots.length)) {
    failInvalidResponse('ChatGPT 完成事件缺少输出条目')
  }
  // 真实订阅响应可能返回空 output 数组；非空时必须逐项核对与已提交流条目的一致性。
  for (const [index, rawEntry] of output.entries()) {
    if (!isRecord(rawEntry)) {
      failInvalidResponse('ChatGPT 最终输出结构无效')
    }
    const finalItem = parseCompletedOutputItem(rawEntry)
    const slot = slots[index]!
    if (JSON.stringify(finalItem.block) !== JSON.stringify(slot.completed!.block)) {
      failInvalidResponse('ChatGPT 最终输出与流内容不一致')
    }
    if (finalItem.replay.id !== slot.completed!.replay.id) {
      failInvalidResponse('ChatGPT 最终输出标识不一致')
    }
    slot.completed = finalItem
  }
}

function hasUsableAssistantOutput(slots: readonly OutputItemSlot[]): boolean {
  return slots.some(slot => {
    const block = slot.completed?.block
    if (!block) return false
    if (block.type === 'tool-call') return true
    return block.type === 'text' && block.text.trim().length > 0
  })
}

function handleItemLifecycleEvent(
  event: RecordValue,
  slots: Map<number, OutputItemSlot>,
): StreamChunk[] {
  const position = event.output_index
  if (
    typeof position !== 'number' ||
    !Number.isSafeInteger(position) ||
    position < 0 ||
    !isRecord(event.item)
  ) {
    failInvalidResponse('ChatGPT 输出位置无效')
  }
  const item = event.item
  if (!SUPPORTED_ITEM_TYPES.has(String(item.type)) || typeof item.id !== 'string') {
    failInvalidResponse('ChatGPT 输出类型无效')
  }

  const emitted: StreamChunk[] = []
  let slot = slots.get(position)
  if (slot === undefined) {
    if (position !== slots.size || slots.size >= MAX_OUTPUT_ITEMS) {
      failInvalidResponse('ChatGPT 输出条目不连续或过多')
    }
    slot = { index: position, rawItem: item, done: false }
    slots.set(position, slot)
    if (item.type !== 'compaction') {
      emitted.push({
        type: 'block-start',
        index: position,
        blockType: mapBlockStartType(String(item.type)),
      })
    }
  } else if (
    slot.done ||
    slot.rawItem.id !== item.id ||
    slot.rawItem.type !== item.type ||
    event.type === 'response.output_item.added'
  ) {
    failInvalidResponse('ChatGPT 输出条目重复或不匹配')
  }

  if (event.type === 'response.output_item.done') {
    slot.completed = parseCompletedOutputItem(item)
    slot.done = true
    if (slot.completed.block !== null) {
      emitted.push({ type: 'block-end', index: slot.index, block: slot.completed.block })
    }
  }
  return emitted
}

function handleDeltaEvent(event: RecordValue, slots: Map<number, OutputItemSlot>): StreamChunk {
  const slot = typeof event.output_index === 'number' ? slots.get(event.output_index) : undefined
  if (!slot || slot.done || event.item_id !== slot.rawItem.id) {
    failInvalidResponse('ChatGPT 增量缺少对应的输出条目')
  }
  const deltaText = requireText(event.delta)
  if (event.type === 'response.function_call_arguments.delta') {
    if (slot.rawItem.type !== 'function_call') {
      failInvalidResponse('ChatGPT 工具增量类型不匹配')
    }
    return {
      type: 'tool-call-delta',
      index: slot.index,
      id: ToolCallId(requireText(slot.rawItem.call_id)),
      name: requireText(slot.rawItem.name),
      argumentsDelta: deltaText,
    }
  }
  const isReasoning = event.type === 'response.reasoning_summary_text.delta'
  const expectedType = isReasoning ? 'reasoning' : 'message'
  if (slot.rawItem.type !== expectedType) {
    failInvalidResponse('ChatGPT 文本增量类型不匹配')
  }
  return {
    type: isReasoning ? 'reasoning-delta' : 'text-delta',
    index: slot.index,
    text: deltaText,
  }
}

function buildCompletionChunks(
  event: RecordValue,
  slots: Map<number, OutputItemSlot>,
  options: ResponseStreamOptions,
): StreamChunk[] {
  const response = event.response
  const orderedSlots = [...slots.values()]
  if (
    !isRecord(response) ||
    response.status !== 'completed' ||
    orderedSlots.length === 0 ||
    orderedSlots.some(slot => !slot.done)
  ) {
    failInvalidResponse('ChatGPT 完成事件与输出条目不一致')
  }

  reconcileCompletedOutput(response.output, orderedSlots)
  if (!hasUsableAssistantOutput(orderedSlots)) {
    throw new LlmError('ChatGPT 没有返回可用的回答或工具调用', 'EMPTY_RESPONSE')
  }

  const emitted: StreamChunk[] = []
  const usage = parseTokenUsage(response.usage)
  if (usage !== undefined) emitted.push({ type: 'usage', usage })

  const hasToolCalls = orderedSlots.some(slot => slot.rawItem.type === 'function_call')
  emitted.push({
    type: 'finish',
    reason: { kind: hasToolCalls ? 'tool-calls' : 'stop' },
    contextCompaction: resolveCompactionOutcome(orderedSlots, Boolean(options.replayedCompaction)),
    replayState: buildReplayEnvelope(
      options.accountId,
      options.model,
      orderedSlots.map(slot => slot.completed!),
    ),
  })
  return emitted
}

function* handleTerminalFailureEvent(event: RecordValue): Generator<StreamChunk, void> {
  const response = isRecord(event.response) ? event.response : {}
  const usage = parseTokenUsage(response.usage)
  if (usage !== undefined) yield { type: 'usage', usage }

  if (
    event.type === 'response.incomplete' &&
    isRecord(response.incomplete_details) &&
    response.incomplete_details.reason === 'max_output_tokens'
  ) {
    // 截断结束时交由外层组装器丢弃未闭合调用，不提交私有回放状态。
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
    return
  }
  throw classifyResponseError({ detail: extractFailureDetail(event, response) })
}

/**
 * 将 Responses SSE 字节流转换为 MyDSH 标准 `StreamChunk` 序列。
 * 仅在收到有效 `response.completed` 且所有输出条目完整闭合时产出含私有回放的结束块；
 * 无论正常完成、出错还是提前退出，底层响应流 reader 都会被主动取消并释放。
 * @throws 响应断流、协议格式无效、超过大小上限或服务端报错时抛出 `LlmError`。
 */
export function responseChunks(options: ResponseStreamOptions): AsyncGenerator<StreamChunk>
export function responseChunks(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  ...rest: LegacyStreamTail
): AsyncGenerator<StreamChunk>
export async function* responseChunks(
  bodyOrOptions: ReadableStream<Uint8Array> | ResponseStreamOptions,
  signal?: AbortSignal,
  ...rest: LegacyStreamTail | []
): AsyncGenerator<StreamChunk> {
  const options = normalizeStreamOptions(bodyOrOptions, signal, rest)
  const slots = new Map<number, OutputItemSlot>()

  for await (const event of decodeSseEvents(options.body, options.signal, options.onActivity)) {
    const eventType = String(event.type)
    if (TERMINAL_ERROR_EVENTS.has(eventType)) {
      yield* handleTerminalFailureEvent(event)
      return
    }
    if (eventType === 'response.completed') {
      yield* buildCompletionChunks(event, slots, options)
      return
    }
    if (eventType === 'response.output_item.added' || eventType === 'response.output_item.done') {
      yield* handleItemLifecycleEvent(event, slots)
      continue
    }
    if (DELTA_EVENTS.has(eventType)) {
      yield handleDeltaEvent(event, slots)
    }
  }
}
