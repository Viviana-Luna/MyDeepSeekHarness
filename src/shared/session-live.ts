/**
 * 会话实时流帧契约、历史数据脱敏过滤与跨边界解析入口。
 *
 * 运行在主进程、后台运行时与 renderer 共享边界：将宿主 Mux 载荷收窄为前端可安全消费的
 * 事件、快照、权限/模型/标题/插件投影、队列与待响应交互帧，同时剥离私有回放状态；
 * 本模块仅含纯解析函数与只读契约，不持有任何连接或订阅资源。
 */
import { parsePluginProjectionChange, type PluginProjectionChange } from './plugin-projections.ts'
import {
  parseDesktopCommandDoneEventData,
  parseDesktopCommandRunEventData,
} from './session-capabilities.ts'
import {
  parseProjectedInteractionResolution,
  parseProjectedPendingInteraction,
  parseRawInteractionResolution,
  parseRawPendingInteraction,
  type DesktopInteractionResolution,
  type DesktopPendingInteraction,
} from './session-live-interactions.ts'
import {
  parseProjectedQueueSnapshot,
  parseRawQueueSnapshot,
  type DesktopQueueSnapshot,
} from './session-live-queue.ts'
import type { CanonicalSessionEvent } from './session-projection.ts'
import { boundedString, isRecord, type UnknownRecord } from './validation.ts'

export {
  DESKTOP_QUEUE_EDIT_MAX_BYTES,
  DESKTOP_QUEUE_PREVIEW_LIMIT,
  DESKTOP_QUEUE_VISIBLE_LIMIT,
  EMPTY_DESKTOP_QUEUE_SNAPSHOT,
  type DesktopQueueEditCapability,
  type DesktopQueueSnapshot,
  type DesktopQueuedImageRef,
  type DesktopQueuedMessage,
  type DesktopSessionQueueAction,
  type SessionQueuePlacement,
} from './session-live-queue.ts'

export {
  type DesktopInteractionReceipt,
  type DesktopInteractionResolution,
  type DesktopInteractionSubmission,
  type DesktopPendingInteraction,
  type DesktopQuestionAnswerItem,
  type DesktopQuestionItem,
  type DesktopQuestionOption,
} from './session-live-interactions.ts'

/** 会话当前生效的权限模式投影；`options` 缺省时由前端合并进程级权限预设目录。 */
export interface DesktopPermissionProjection {
  readonly currentValue: string
  readonly options?: readonly {
    readonly value: string
    readonly name: string
    readonly description?: string
  }[]
}

/** 面向前端展示与切换的单组模型选择标识。 */
export interface DesktopModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** 会话下轮生效的模型选择投影，null 表示回退默认模型。 */
export interface DesktopModelSelectionProjection {
  readonly next: DesktopModelSelection | null
}

/** 面向 renderer 统一交付的会话实时控制与数据帧联合类型。 */
export type DesktopSessionFrame =
  | {
      readonly type: 'session/stream-reset'
    }
  | {
      readonly type: 'session/plugin-projections'
      readonly sessionId: string
      readonly change: PluginProjectionChange
    }
  | {
      readonly type: 'session/snapshot'
      readonly sessionId: string
      readonly events: readonly CanonicalSessionEvent[]
      readonly lastSeq: number
      readonly hasMore: boolean
    }
  | {
      readonly type: 'session/event'
      readonly sessionId: string
      readonly event: CanonicalSessionEvent
    }
  | {
      readonly type: 'session/permissions'
      readonly sessionId: string
      readonly seq: number
      readonly value: DesktopPermissionProjection
    }
  | {
      readonly type: 'session/title'
      readonly sessionId: string
      readonly seq: number
      readonly title: string
    }
  | {
      readonly type: 'session/model-selection'
      readonly sessionId: string
      readonly seq: number
      readonly value: DesktopModelSelectionProjection
    }
  | {
      readonly type: 'session/queue'
      readonly sessionId: string
      readonly queue: DesktopQueueSnapshot
    }
  | {
      readonly type: 'session/subscribed'
      readonly sessionId: string
      readonly lastSeq: number
    }
  | {
      readonly type: 'session/interaction-requested'
      readonly sessionId: string
      readonly interaction: DesktopPendingInteraction
    }
  | {
      readonly type: 'session/interaction-resolved'
      readonly sessionId: string
      readonly resolution: DesktopInteractionResolution
    }

const MAX_SESSION_ID_LENGTH = 512
const MAX_TITLE_LENGTH = 16 * 1024
const MAX_EVENT_TYPE_LENGTH = 256
const MAX_PERMISSION_VALUE_LENGTH = 80
const MAX_PERMISSION_NAME_LENGTH = 240
const MAX_PERMISSION_DESC_LENGTH = 1_000
const MAX_PERMISSION_OPTIONS = 32

function isValidProjectionSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= -1
}

/**
 * 解析并校验单组模型选择对象（提供方、模型名及可选推理强度）。
 */
export function parseDesktopModelSelection(value: unknown): DesktopModelSelection | null {
  if (!isRecord(value)) return null
  const provider = boundedString(value.provider, 160)
  const model = boundedString(value.model, 320)
  const reasoningEffort =
    value.reasoningEffort === undefined ? undefined : boundedString(value.reasoningEffort, 160)
  if (provider === null || model === null || reasoningEffort === null) return null
  return {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

/**
 * 解析并收窄 `modelSelection` 投影，仅保留下一轮将生效的 `next` 字段。
 */
export function parseDesktopModelSelectionProjection(
  value: unknown,
): DesktopModelSelectionProjection | null {
  if (!isRecord(value) || !Object.hasOwn(value, 'next')) return null
  if (value.next === null) return { next: null }
  const next = parseDesktopModelSelection(value.next)
  return next === null ? null : { next }
}

function stripStreamReplayState(stream: readonly unknown[]): unknown[] {
  return stream.map(entry => {
    if (
      !isRecord(entry) ||
      entry.type !== 'chunk' ||
      !isRecord(entry.chunk) ||
      !Object.hasOwn(entry.chunk, 'replayState')
    ) {
      return entry
    }
    const { replayState: _omittedReplay, ...publicChunk } = entry.chunk
    return { ...entry, chunk: publicChunk }
  })
}

/**
 * 剥离会话事件数据中的私有回放状态（`replayState`），在不修改原始对象的前提下生成对外公开副本。
 */
export function publicSessionEventData(value: unknown): unknown {
  if (!isRecord(value)) return value
  let sanitized: UnknownRecord = value
  if (
    isRecord(value.message) &&
    isRecord(value.message.source) &&
    Object.hasOwn(value.message.source, 'replayState')
  ) {
    const { replayState: _omittedReplay, ...publicSource } = value.message.source
    sanitized = { ...sanitized, message: { ...value.message, source: publicSource } }
  }
  // 持久 Assistant 流的 finish chunk 同样携带私有回放状态，分页与实时出口必须统一剥离。
  if (Array.isArray(value.stream)) {
    sanitized = { ...sanitized, stream: stripStreamReplayState(value.stream) }
  }
  return sanitized
}

function sanitizeHistoryEntry(entry: unknown): unknown {
  if (!isRecord(entry)) return entry
  if (entry.type === 'event' && isRecord(entry.event)) {
    return { ...entry, event: sanitizeHistoryEntry(entry.event) }
  }
  return 'data' in entry ? { ...entry, data: publicSessionEventData(entry.data) } : entry
}

/**
 * 对历史分页响应中的 `records` 与 `events` 应用与实时流一致的脱敏过滤，保留原有事件序号与可见内容。
 */
export function publicSessionHistory(value: unknown): unknown {
  if (!isRecord(value)) return value
  return {
    ...value,
    ...(Array.isArray(value.records) ? { records: value.records.map(sanitizeHistoryEntry) } : {}),
    ...(Array.isArray(value.events) ? { events: value.events.map(sanitizeHistoryEntry) } : {}),
  }
}

function parseSessionEventRecord(value: unknown): CanonicalSessionEvent | null {
  if (!isRecord(value)) return null
  const type = boundedString(value.type, MAX_EVENT_TYPE_LENGTH)
  const { seq, time } = value
  if (
    type === null ||
    typeof seq !== 'number' ||
    !Number.isFinite(seq) ||
    seq < 0 ||
    (type !== 'assistant/chunk' && !Number.isSafeInteger(seq)) ||
    typeof time !== 'number' ||
    !Number.isFinite(time) ||
    !('data' in value)
  ) {
    return null
  }
  if (type === 'command/run') {
    const data = parseDesktopCommandRunEventData(value.data)
    return data === null ? null : { type, seq, time, data }
  }
  if (type === 'command/done') {
    const data = parseDesktopCommandDoneEventData(value.data, seq)
    return data === null ? null : { type, seq, time, data }
  }
  return {
    type,
    seq,
    time,
    data: publicSessionEventData(value.data),
    ...(value.surfaceOp === undefined ? {} : { surfaceOp: value.surfaceOp }),
  }
}

function parsePermissionOption(
  raw: unknown,
): { readonly value: string; readonly name: string; readonly description?: string } | null {
  if (!isRecord(raw)) return null
  const optionValue = boundedString(raw.value, MAX_PERMISSION_VALUE_LENGTH)
  const name = boundedString(raw.name, MAX_PERMISSION_NAME_LENGTH)
  const description =
    raw.description === undefined
      ? undefined
      : boundedString(raw.description, MAX_PERMISSION_DESC_LENGTH)
  if (optionValue === null || name === null || description === null) return null
  return {
    value: optionValue,
    name,
    ...(description === undefined ? {} : { description }),
  }
}

function parsePermissionProjection(value: unknown): DesktopPermissionProjection | null {
  if (!isRecord(value)) return null
  const currentValue = boundedString(value.currentValue, MAX_PERMISSION_VALUE_LENGTH)
  if (currentValue === null) return null
  // 运行核心只发布 currentValue 时允许省略 options；若提供 options 则必须全部有效。
  if (value.options === undefined) return { currentValue }
  if (
    !Array.isArray(value.options) ||
    value.options.length === 0 ||
    value.options.length > MAX_PERMISSION_OPTIONS
  ) {
    return null
  }
  const options = []
  for (const candidate of value.options) {
    const parsed = parsePermissionOption(candidate)
    if (parsed === null) return null
    options.push(parsed)
  }
  return { currentValue, options }
}

function parseGenericProjectionFrame(
  sessionId: string,
  input: UnknownRecord,
): DesktopSessionFrame | null {
  if (!isValidProjectionSeq(input.seq)) return null
  if (input.key === 'title') {
    const title = boundedString(input.value, MAX_TITLE_LENGTH)
    return title === null ? null : { type: 'session/title', sessionId, seq: input.seq, title }
  }
  if (input.key === 'modelSelection') {
    const value = parseDesktopModelSelectionProjection(input.value)
    return value === null
      ? null
      : { type: 'session/model-selection', sessionId, seq: input.seq, value }
  }
  if (input.key === 'permissions') {
    const value = parsePermissionProjection(input.value)
    return value === null ? null : { type: 'session/permissions', sessionId, seq: input.seq, value }
  }
  if (typeof input.key !== 'string') return null
  const change = parsePluginProjectionChange({
    kind: 'patch',
    asOfSeq: input.seq,
    values: { [input.key]: input.value },
  })
  return change === null ? null : { type: 'session/plugin-projections', sessionId, change }
}

function parseDirectProjectionFrame(
  sessionId: string,
  input: UnknownRecord,
): DesktopSessionFrame | null {
  if (input.type === 'session/plugin-projections') {
    const change = parsePluginProjectionChange(input.change)
    return change === null ? null : { type: 'session/plugin-projections', sessionId, change }
  }
  if (input.type === 'session/title') {
    const title = boundedString(input.title, MAX_TITLE_LENGTH)
    if (title === null || !isValidProjectionSeq(input.seq)) return null
    return { type: 'session/title', sessionId, seq: input.seq, title }
  }
  if (input.type === 'session/permissions') {
    if (!isValidProjectionSeq(input.seq)) return null
    const value = parsePermissionProjection(input.value)
    return value === null ? null : { type: 'session/permissions', sessionId, seq: input.seq, value }
  }
  if (input.type === 'session/model-selection') {
    if (!isValidProjectionSeq(input.seq)) return null
    const value = parseDesktopModelSelectionProjection(input.value)
    return value === null
      ? null
      : { type: 'session/model-selection', sessionId, seq: input.seq, value }
  }
  if (input.type === 'session/projection') {
    return parseGenericProjectionFrame(sessionId, input)
  }
  return null
}

function parseInteractionFrame(
  sessionId: string,
  input: UnknownRecord,
  requestRpcId: unknown,
): DesktopSessionFrame | null {
  if (input.type === 'session/interaction-requested') {
    const interaction = parseProjectedPendingInteraction(input.interaction)
    return interaction === null
      ? null
      : { type: 'session/interaction-requested', sessionId, interaction }
  }
  if (input.type === 'session/interaction-resolved') {
    const resolution = parseProjectedInteractionResolution(input.resolution)
    return resolution === null
      ? null
      : { type: 'session/interaction-resolved', sessionId, resolution }
  }
  if (input.type === 'question/requested' || input.type === 'approval/requested') {
    const interaction = parseRawPendingInteraction(input, requestRpcId)
    return interaction === null
      ? null
      : { type: 'session/interaction-requested', sessionId, interaction }
  }
  if (input.type === 'question/resolved' || input.type === 'approval/resolved') {
    const resolution = parseRawInteractionResolution(input)
    return resolution === null
      ? null
      : { type: 'session/interaction-resolved', sessionId, resolution }
  }
  return null
}

function parseSnapshotOrEventFrame(
  sessionId: string,
  input: UnknownRecord,
): DesktopSessionFrame | null {
  if (input.type === 'session/snapshot') {
    if (
      !Array.isArray(input.events) ||
      typeof input.hasMore !== 'boolean' ||
      !isValidProjectionSeq(input.lastSeq)
    ) {
      return null
    }
    const events: CanonicalSessionEvent[] = []
    for (const rawEvent of input.events) {
      const parsed = parseSessionEventRecord(rawEvent)
      if (parsed === null) return null
      events.push(parsed)
    }
    return {
      type: 'session/snapshot',
      sessionId,
      events,
      lastSeq: input.lastSeq,
      hasMore: input.hasMore,
    }
  }
  if (input.type === 'session/event') {
    const event = parseSessionEventRecord(input.event)
    return event === null ? null : { type: 'session/event', sessionId, event }
  }
  if (input.type === 'session/subscribed') {
    return isValidProjectionSeq(input.lastSeq)
      ? { type: 'session/subscribed', sessionId, lastSeq: input.lastSeq }
      : null
  }
  if (input.type === 'session/queue') {
    const queue =
      'queue' in input
        ? parseProjectedQueueSnapshot(input.queue)
        : parseRawQueueSnapshot(input.items)
    return queue === null ? null : { type: 'session/queue', sessionId, queue }
  }
  return null
}

/**
 * 将宿主 Mux 载荷收窄为 renderer 可消费的受控会话帧（事件、快照、投影、队列与交互）。
 * 无法通过白名单校验或携带伪造字段的帧返回 null。
 */
export function parseDesktopSessionFrame(
  input: unknown,
  requestRpcId?: unknown,
): DesktopSessionFrame | null {
  if (!isRecord(input)) return null
  if (input.type === 'session/stream-reset') return { type: 'session/stream-reset' }

  const sessionId = boundedString(input.sessionId, MAX_SESSION_ID_LENGTH)
  if (sessionId === null) return null

  return (
    parseDirectProjectionFrame(sessionId, input) ??
    parseInteractionFrame(sessionId, input, requestRpcId) ??
    parseSnapshotOrEventFrame(sessionId, input)
  )
}
