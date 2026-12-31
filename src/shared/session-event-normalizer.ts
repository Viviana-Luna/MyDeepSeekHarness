/**
 * 会话事件流规范化与压缩 chunk 展开工具。
 *
 * 作为 `src/shared/session-projection.ts` 的输入归一化模块，兼容旧版 history、新版分页 records、
 * 批量 chunks 与持久化压缩行（text-chunks / reasoning-chunks / tool-call-chunks），
 * 输出按 `seq` 升序且首见去重的 `CanonicalSessionEvent[]`；本模块仅维护用于快路径判定的 WeakSet，无内存泄漏风险。
 */
import type { CanonicalSessionEvent } from './session-projection-types.ts'
import { isRecord, type UnknownRecord } from './validation.ts'

const NORMALIZED_EVENT_REGISTRY = new WeakSet<CanonicalSessionEvent>()

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function safeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null
}

function nonNegativeInteger(value: unknown): number | null {
  const parsed = safeInteger(value)
  return parsed !== null && parsed >= 0 ? parsed : null
}

function registerCanonicalEvent(event: CanonicalSessionEvent): CanonicalSessionEvent {
  NORMALIZED_EVENT_REGISTRY.add(event)
  return event
}

function parseSingleEvent(value: unknown): CanonicalSessionEvent | null {
  if (!isRecord(value)) return null
  const type = typeof value.type === 'string' && value.type.length > 0 ? value.type : null
  if (type === null || !('data' in value)) return null
  const seq = type === 'assistant/chunk' ? finiteNumber(value.seq) : nonNegativeInteger(value.seq)
  const time = finiteNumber(value.time)
  if (seq === null || seq < 0 || time === null) return null
  return registerCanonicalEvent({
    type,
    seq,
    time,
    data: value.data,
    ...(value.surfaceOp === undefined ? {} : { surfaceOp: value.surfaceOp }),
  })
}

function readPackedMembers(record: UnknownRecord): readonly unknown[] | null {
  if (!isRecord(record.data)) return null
  if (record.type === 'tool-call-chunks') {
    return Array.isArray(record.data.args) ? record.data.args : null
  }
  if (record.type === 'text-chunks' || record.type === 'reasoning-chunks') {
    return Array.isArray(record.data.texts) ? record.data.texts : null
  }
  return null
}

function buildUnpackedDeltaChunk(
  rowType: string,
  index: number,
  text: string,
  toolInfo: { readonly id: string; readonly name?: string } | null,
): UnknownRecord {
  if (rowType === 'text-chunks') return { type: 'text-delta', index, text }
  if (rowType === 'reasoning-chunks') return { type: 'reasoning-delta', index, text }
  return {
    type: 'tool-call-delta',
    index,
    id: toolInfo?.id,
    ...(toolInfo?.name === undefined ? {} : { name: toolInfo.name }),
    argumentsDelta: text,
  }
}

/**
 * 展开持久化层连续分片压缩行；任意字段校验不通过时整行放弃，避免输出残缺流事件。
 */
function unpackCompressedChunkRow(value: unknown): CanonicalSessionEvent[] {
  if (!isRecord(value) || typeof value.type !== 'string' || !isRecord(value.data)) return []
  const members = readPackedMembers(value)
  const seq0 = nonNegativeInteger(value.seq0)
  const time0 = finiteNumber(value.time0)
  const { data } = value
  const turn = safeInteger(data.turn)
  const step = safeInteger(data.step)
  const index = nonNegativeInteger(data.index)
  const gaps = Array.isArray(data.dt) ? data.dt : null

  if (
    members === null ||
    members.length === 0 ||
    seq0 === null ||
    time0 === null ||
    turn === null ||
    step === null ||
    index === null ||
    gaps === null ||
    gaps.length !== members.length - 1 ||
    !members.every(member => typeof member === 'string') ||
    !gaps.every(gap => finiteNumber(gap) !== null)
  ) {
    return []
  }

  let toolInfo: { readonly id: string; readonly name?: string } | null = null
  if (value.type === 'tool-call-chunks') {
    if (typeof data.id !== 'string') return []
    toolInfo = typeof data.name === 'string' ? { id: data.id, name: data.name } : { id: data.id }
  }

  const events: CanonicalSessionEvent[] = []
  let timestamp = time0
  for (let offset = 0; offset < members.length; offset += 1) {
    if (offset > 0) timestamp += gaps[offset - 1] as number
    events.push(
      registerCanonicalEvent({
        type: 'assistant/chunk',
        seq: seq0 + offset,
        time: timestamp,
        data: {
          turn,
          step,
          chunk: buildUnpackedDeltaChunk(value.type, index, members[offset] as string, toolInfo),
        },
      }),
    )
  }
  return events
}

function collectChunkCandidates(record: UnknownRecord): readonly unknown[] {
  if (Array.isArray(record.events)) return record.events
  if (Array.isArray(record.chunks)) return record.chunks
  if (Array.isArray(record.event)) return record.event
  return [record.event]
}

function extractEventsFromRecord(value: unknown): CanonicalSessionEvent[] {
  if (!isRecord(value)) return []

  if (value.type === 'event') {
    const nested = parseSingleEvent(value.event)
    if (nested !== null) return [nested]
    if (typeof value.event === 'string') {
      const flattened = parseSingleEvent({ ...value, type: value.event })
      return flattened === null ? [] : [flattened]
    }
    return []
  }

  if (value.type === 'chunks') {
    const expanded: CanonicalSessionEvent[] = []
    for (const candidate of collectChunkCandidates(value)) {
      const unpacked = unpackCompressedChunkRow(candidate)
      if (unpacked.length > 0) {
        expanded.push(...unpacked)
        continue
      }
      const single = parseSingleEvent(candidate)
      if (single !== null) expanded.push(single)
    }
    return expanded
  }

  const unpacked = unpackCompressedChunkRow(value)
  if (unpacked.length > 0) return unpacked
  const single = parseSingleEvent(value)
  return single === null ? [] : [single]
}

function extractRawRecordList(input: unknown): readonly unknown[] {
  if (Array.isArray(input)) return input
  if (!isRecord(input)) return []
  if (Array.isArray(input.records)) return input.records
  if (Array.isArray(input.events)) return input.events
  return []
}

function isAlreadyNormalizedList(input: unknown): input is CanonicalSessionEvent[] {
  if (!Array.isArray(input) || input.length === 0) return false
  let previousSeq = -1
  for (const candidate of input) {
    if (
      typeof candidate !== 'object' ||
      candidate === null ||
      !NORMALIZED_EVENT_REGISTRY.has(candidate as CanonicalSessionEvent)
    ) {
      return false
    }
    const seq = (candidate as CanonicalSessionEvent).seq
    if (seq <= previousSeq) return false
    previousSeq = seq
  }
  return true
}

/**
 * 将旧版 history、新版分页 records 或规范化数组统一规整为按 `seq` 升序排列的去重事件列表。
 * 重叠分页遇到相同 `seq` 时保留首次出现的有效事件；损坏或无法识别的记录静默忽略。
 */
export function normalizeSessionEvents(input: unknown): CanonicalSessionEvent[] {
  if (isAlreadyNormalizedList(input)) return input
  const bySeq = new Map<number, CanonicalSessionEvent>()
  for (const record of extractRawRecordList(input)) {
    const unwrapLegacyEvent =
      isRecord(record) && 'event' in record && record.type !== 'event' && record.type !== 'chunks'
    const events = extractEventsFromRecord(unwrapLegacyEvent ? record.event : record)
    for (const event of events) {
      if (!bySeq.has(event.seq)) bySeq.set(event.seq, event)
    }
  }
  return [...bySeq.values()].toSorted((left, right) => left.seq - right.seq)
}
