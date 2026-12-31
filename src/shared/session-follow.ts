/**
 * `session/follow` 与 `session/control` 实时事件流投影状态机。
 *
 * 运行在主进程事件流桥接层与测试共享边界：负责展开压缩的 Assistant 基线增量、
 * 缓冲待结算的持久 `assistant/message` / `assistant/attempt` 并在 `end` 帧到来后按序交付，
 * 以及将 `session/control` 基线与投影补丁规范化为 `DesktopSessionFrame`；
 * 本模块仅维护内存中的短期流状态，不持有 Socket 或定时器句柄。
 */
import { isDedicatedProjection, parsePluginProjectionChange } from './plugin-projections.ts'
import { parseDesktopSessionFrame, type DesktopSessionFrame } from './session-live.ts'
import type { CanonicalSessionEvent } from './session-projection.ts'
import { boundedString, isRecord, type UnknownRecord } from './validation.ts'

const MAX_FIELD_LENGTH = 512

type SessionFrameListener = (frame: DesktopSessionFrame) => void | Promise<void>

interface TimedAssistantChunk {
  readonly time: number
  readonly chunk: UnknownRecord
}

interface ActiveAssistantAttempt {
  readonly attemptId: string
  revision: number
  readonly startedAfterSeq: number
  readonly turn: number
  readonly step: number
  nextIndex: number
}

interface ToolChunkMeta {
  readonly id: string
  readonly name?: string
}

function readSafeInteger(value: unknown, minimum = 0): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum ? value : null
}

function protocolError(detail: string): Error {
  return new Error(`Session 事件流协议错误：${detail}`)
}

function buildCanonicalEventFrame(
  sessionId: string,
  event: unknown,
): Extract<DesktopSessionFrame, { readonly type: 'session/event' }> {
  const frame = parseDesktopSessionFrame({ type: 'session/event', sessionId, event })
  if (frame === null || frame.type !== 'session/event') {
    throw protocolError('收到无效的 Session event')
  }
  return frame
}

function mapInboxEntries(
  entries: readonly unknown[],
  placement: 'steering' | 'queued',
): Array<{ id: unknown; placement: 'steering' | 'queued'; message: unknown }> {
  return entries.map(message => ({
    id: isRecord(message) ? message.id : undefined,
    placement,
    message,
  }))
}

function normalizeInboxProjectionFrame(input: UnknownRecord): unknown {
  if (
    !isRecord(input.value) ||
    !Array.isArray(input.value['next-turn']) ||
    !Array.isArray(input.value['next-step'])
  ) {
    throw protocolError('会话 inbox 投影无效')
  }
  return {
    type: 'session/queue',
    sessionId: input.sessionId,
    items: [
      ...mapInboxEntries(input.value['next-step'], 'steering'),
      ...mapInboxEntries(input.value['next-turn'], 'queued'),
    ],
  }
}

async function emitParsedFrame(input: unknown, onFrame: SessionFrameListener): Promise<void> {
  // 待处理队列来自持久化 inbox 投影，需先映射为桌面队列帧再进入统一白名单校验。
  const normalized =
    isRecord(input) && input.type === 'session/projection' && input.key === 'inbox'
      ? normalizeInboxProjectionFrame(input)
      : input
  const frame = parseDesktopSessionFrame(normalized)
  if (frame !== null) await onFrame(frame)
}

function readRunMembers(record: UnknownRecord): readonly unknown[] | null {
  if (record.type === 'text-chunks' || record.type === 'reasoning-chunks') {
    return Array.isArray(record.texts) ? record.texts : null
  }
  if (record.type === 'tool-call-chunks') {
    return Array.isArray(record.args) ? record.args : null
  }
  return null
}

function buildDeltaChunkRecord(
  runType: string,
  index: number,
  member: string,
  toolMeta: ToolChunkMeta | undefined,
): UnknownRecord {
  if (runType === 'text-chunks') {
    return { type: 'text-delta', index, text: member }
  }
  if (runType === 'reasoning-chunks') {
    return { type: 'reasoning-delta', index, text: member }
  }
  return {
    type: 'tool-call-delta',
    index,
    id: toolMeta?.id,
    ...(toolMeta?.name === undefined ? {} : { name: toolMeta.name }),
    argumentsDelta: member,
  }
}

function readToolChunkMeta(candidate: UnknownRecord): ToolChunkMeta | undefined {
  if (candidate.type !== 'tool-call-chunks') return undefined
  const id = boundedString(candidate.id, MAX_FIELD_LENGTH)
  const name =
    candidate.name === undefined ? undefined : boundedString(candidate.name, MAX_FIELD_LENGTH)
  if (id === null || name === null) {
    throw protocolError('Assistant 基线包含无效工具 chunk')
  }
  return name === undefined ? { id } : { id, name }
}

function expandCompressedChunkRun(candidate: UnknownRecord): readonly TimedAssistantChunk[] {
  const members = readRunMembers(candidate)
  const time0 = readSafeInteger(candidate.time0, Number.MIN_SAFE_INTEGER)
  const index = readSafeInteger(candidate.index)
  if (
    members === null ||
    members.length === 0 ||
    time0 === null ||
    index === null ||
    members.some(member => typeof member !== 'string') ||
    !Array.isArray(candidate.dt) ||
    candidate.dt.length !== members.length - 1 ||
    candidate.dt.some(gap => readSafeInteger(gap, Number.MIN_SAFE_INTEGER) === null)
  ) {
    throw protocolError('Assistant 基线包含无效压缩 chunk')
  }

  const toolMeta = readToolChunkMeta(candidate)
  const expanded: TimedAssistantChunk[] = []
  let timestamp = time0
  for (let offset = 0; offset < members.length; offset += 1) {
    if (offset > 0) timestamp += candidate.dt[offset - 1] as number
    if (!Number.isSafeInteger(timestamp)) {
      throw protocolError('Assistant chunk 时间越界')
    }
    expanded.push({
      time: timestamp,
      chunk: buildDeltaChunkRecord(
        candidate.type as string,
        index,
        members[offset] as string,
        toolMeta,
      ),
    })
  }
  return expanded
}

function expandAssistantStream(value: unknown): readonly TimedAssistantChunk[] {
  if (!Array.isArray(value)) throw protocolError('Assistant 基线 stream 无效')
  const chunks: TimedAssistantChunk[] = []
  for (const candidate of value) {
    if (!isRecord(candidate) || typeof candidate.type !== 'string') {
      throw protocolError('Assistant 基线包含无效记录')
    }
    if (candidate.type === 'chunk') {
      const time = readSafeInteger(candidate.time, Number.MIN_SAFE_INTEGER)
      if (time === null || !isRecord(candidate.chunk)) {
        throw protocolError('Assistant 基线包含无效原始 chunk')
      }
      chunks.push({ time, chunk: candidate.chunk })
      continue
    }
    chunks.push(...expandCompressedChunkRun(candidate))
  }
  return chunks
}

async function emitProjectionBaseline(
  sessionId: string,
  value: unknown,
  onFrame: SessionFrameListener,
): Promise<void> {
  if (!isRecord(value) || !isRecord(value.values)) {
    throw protocolError('Session projection 基线无效')
  }
  const seq = readSafeInteger(value.asOfSeq, -1)
  if (seq === null) throw protocolError('Session projection 水位无效')

  /* oxlint-disable no-await-in-loop -- 专用投影基线须按声明顺序交付给消费者。 */
  for (const [key, projection] of Object.entries(value.values)) {
    if (!isDedicatedProjection(key)) continue
    await emitParsedFrame(
      { type: 'session/projection', sessionId, key, value: projection, seq },
      onFrame,
    )
  }
  /* oxlint-enable no-await-in-loop */

  const pluginSnapshot = parsePluginProjectionChange({
    kind: 'snapshot',
    asOfSeq: seq,
    values: value.values,
  })
  if (pluginSnapshot !== null) {
    await onFrame({ type: 'session/plugin-projections', sessionId, change: pluginSnapshot })
  }
}

/**
 * 单个会话 `session/follow` 流的状态投影器。
 * 维护快照聚合缓冲、当前生成中 Assistant attempt 的修订序与待结算事件映射。
 */
export class SessionFollowProjection {
  private snapshotEvents: CanonicalSessionEvent[] | undefined
  private activeAttempt: ActiveAssistantAttempt | undefined
  private durableCursor = -1
  private transientInGap = 0
  private readonly pendingSettlements = new Map<number, DesktopSessionFrame>()

  constructor(
    private readonly sessionId: string,
    private readonly onFrame: SessionFrameListener,
  ) {}

  /**
   * 消费一条来自 `session/follow` 流的原始帧，按协议顺序转换为桌面帧并触发回调。
   * @throws 帧类型未知、修订号失序或必填字段校验失败时抛出协议错误。
   */
  async accept(value: unknown): Promise<void> {
    if (!isRecord(value) || typeof value.type !== 'string') {
      throw protocolError('收到无效的 session/follow 帧')
    }
    if (value.type === 'snapshot') {
      await this.acceptSnapshot(value)
      return
    }
    if (value.type === 'event') {
      await this.acceptDurable(value)
      return
    }
    if (value.type === 'assistant-stream') {
      await this.acceptAssistantFrame(value.frame)
      return
    }
    throw protocolError('收到未知的 session/follow 帧')
  }

  private async acceptSnapshot(value: UnknownRecord): Promise<void> {
    if (
      !isRecord(value.header) ||
      value.header.id !== this.sessionId ||
      !Array.isArray(value.records)
    ) {
      throw protocolError('收到无效的 Session snapshot')
    }
    const cursor = readSafeInteger(value.cursor, -1)
    if (cursor === null) throw protocolError('Session snapshot cursor 无效')
    if (typeof value.hasMore !== 'boolean') throw protocolError('Session snapshot 分页标记无效')

    this.activeAttempt = undefined
    this.pendingSettlements.clear()
    this.transientInGap = 0
    this.durableCursor = cursor

    const collected: CanonicalSessionEvent[] = []
    this.snapshotEvents = collected
    try {
      /* oxlint-disable no-await-in-loop -- 需按日志原序聚合历史事件与基线临时增量后一次性发布快照。 */
      for (const record of value.records) {
        await this.acceptDurable(record)
      }
      /* oxlint-enable no-await-in-loop */
      if (value.assistantStream !== undefined) {
        await this.acceptAssistantBaseline(value.assistantStream)
      }
    } finally {
      this.snapshotEvents = undefined
    }

    await this.onFrame({
      type: 'session/snapshot',
      sessionId: this.sessionId,
      events: collected,
      lastSeq: cursor,
      hasMore: value.hasMore,
    })
    await emitProjectionBaseline(this.sessionId, value.projections, this.onFrame)
  }

  private async acceptDurable(value: unknown): Promise<void> {
    if (!isRecord(value) || value.type !== 'event' || !isRecord(value.event)) {
      throw protocolError('收到无效的 Session durable event')
    }
    const frame = buildCanonicalEventFrame(this.sessionId, value.event)
    const { event } = frame
    this.durableCursor = Math.max(this.durableCursor, event.seq)
    this.transientInGap = 0

    if (this.matchesActiveSettlement(event)) {
      if (this.pendingSettlements.has(event.seq)) {
        throw protocolError('收到重复的 Assistant settlement')
      }
      // 持久结算事件早于流 end 帧到达时暂存，等待 end 帧核对 outcome 后再原子交付。
      this.pendingSettlements.set(event.seq, frame)
      return
    }
    if (this.snapshotEvents !== undefined) this.snapshotEvents.push(event)
    else await this.onFrame(frame)
  }

  private matchesActiveSettlement(event: CanonicalSessionEvent): boolean {
    const attempt = this.activeAttempt
    if (
      attempt === undefined ||
      (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') ||
      event.seq <= attempt.startedAfterSeq ||
      !isRecord(event.data)
    ) {
      return false
    }
    return event.data.turn === attempt.turn && event.data.step === attempt.step
  }

  private async acceptAssistantBaseline(value: unknown): Promise<void> {
    if (!isRecord(value)) throw protocolError('Assistant stream 基线无效')
    const revision = readSafeInteger(value.revision)
    if (revision === null) throw protocolError('Assistant stream revision 无效')
    if (value.activeAttempt === undefined) return

    const candidate = value.activeAttempt
    if (!isRecord(candidate)) throw protocolError('Assistant activeAttempt 无效')
    const attemptId = boundedString(candidate.attemptId, MAX_FIELD_LENGTH)
    const startedAfterSeq = readSafeInteger(candidate.startedAfterSeq, -1)
    const turn = readSafeInteger(candidate.turn)
    const step = readSafeInteger(candidate.step)
    const nextIndex = readSafeInteger(candidate.nextIndex)
    const chunks = expandAssistantStream(candidate.stream)
    if (
      attemptId === null ||
      startedAfterSeq === null ||
      turn === null ||
      step === null ||
      nextIndex === null ||
      nextIndex > chunks.length
    ) {
      throw protocolError('Assistant activeAttempt 字段无效')
    }
    this.activeAttempt = { attemptId, revision, startedAfterSeq, turn, step, nextIndex }

    /* oxlint-disable no-await-in-loop -- Assistant 基线增量必须按序写入快照事件数组。 */
    for (const chunk of chunks.slice(0, nextIndex)) {
      await this.publishAssistantChunk(attemptId, turn, step, chunk)
    }
    /* oxlint-enable no-await-in-loop */
  }

  private handleAssistantStart(value: UnknownRecord): void {
    if (this.activeAttempt !== undefined || this.pendingSettlements.size > 0) {
      throw protocolError('Assistant stream 重复开始')
    }
    const attemptId = boundedString(value.attemptId, MAX_FIELD_LENGTH)
    const revision = readSafeInteger(value.revision)
    const startedAfterSeq = readSafeInteger(value.startedAfterSeq, -1)
    const turn = readSafeInteger(value.turn)
    const step = readSafeInteger(value.step)
    if (
      attemptId === null ||
      revision === null ||
      startedAfterSeq === null ||
      turn === null ||
      step === null
    ) {
      throw protocolError('Assistant start 帧字段无效')
    }
    this.activeAttempt = { attemptId, revision, startedAfterSeq, turn, step, nextIndex: 0 }
  }

  private async handleAssistantEnd(
    attempt: ActiveAssistantAttempt,
    value: UnknownRecord,
  ): Promise<void> {
    const index = readSafeInteger(value.index)
    if (index !== attempt.nextIndex || !isRecord(value.outcome)) {
      throw protocolError('Assistant end 帧字段无效或失序')
    }
    this.activeAttempt = undefined
    if (value.outcome.kind === 'abandoned') {
      this.pendingSettlements.clear()
      await this.onFrame({ type: 'session/stream-reset' })
      return
    }
    const seq = readSafeInteger(value.outcome.seq)
    const eventType = value.outcome.eventType
    if (
      value.outcome.kind !== 'committed' ||
      seq === null ||
      (eventType !== 'assistant/message' && eventType !== 'assistant/attempt')
    ) {
      throw protocolError('Assistant end outcome 无效')
    }
    const settlement = this.pendingSettlements.get(seq)
    if (
      settlement === undefined ||
      settlement.type !== 'session/event' ||
      settlement.event.type !== eventType
    ) {
      this.pendingSettlements.clear()
      await this.onFrame({ type: 'session/stream-reset' })
      return
    }
    this.pendingSettlements.delete(seq)
    await this.onFrame(settlement)
  }

  private async acceptAssistantFrame(value: unknown): Promise<void> {
    if (!isRecord(value) || typeof value.type !== 'string') {
      throw protocolError('Assistant stream 帧无效')
    }
    if (value.type === 'start') {
      this.handleAssistantStart(value)
      return
    }
    const attempt = this.activeAttempt
    const attemptId = boundedString(value.attemptId, MAX_FIELD_LENGTH)
    const revision = readSafeInteger(value.revision)
    if (
      attempt === undefined ||
      attemptId !== attempt.attemptId ||
      revision !== attempt.revision + 1
    ) {
      throw protocolError('Assistant stream attempt 不匹配')
    }
    attempt.revision = revision

    if (value.type === 'chunk') {
      const index = readSafeInteger(value.index)
      const time = readSafeInteger(value.time, Number.MIN_SAFE_INTEGER)
      if (index !== attempt.nextIndex || time === null || !isRecord(value.chunk)) {
        throw protocolError('Assistant chunk 帧字段无效或失序')
      }
      attempt.nextIndex += 1
      await this.publishAssistantChunk(attemptId, attempt.turn, attempt.step, {
        time,
        chunk: value.chunk,
      })
      return
    }
    if (value.type === 'end') {
      await this.handleAssistantEnd(attempt, value)
      return
    }
    throw protocolError('收到未知的 Assistant stream 帧')
  }

  private async publishAssistantChunk(
    attemptId: string,
    turn: number,
    step: number,
    timedChunk: TimedAssistantChunk,
  ): Promise<void> {
    this.transientInGap += 1
    const baseSeq = Math.max(this.durableCursor, 0)
    // 使用单调递增的分数序号把临时流式块插在当前持久游标与下一条持久事件之间，避免覆盖持久 seq。
    const transientSeq = baseSeq + 1 - 1 / (this.transientInGap + 1)
    const frame = buildCanonicalEventFrame(this.sessionId, {
      type: 'assistant/chunk',
      seq: transientSeq,
      time: timedChunk.time,
      data: { attemptId, turn, step, chunk: timedChunk.chunk },
    })
    if (this.snapshotEvents !== undefined) this.snapshotEvents.push(frame.event)
    else await this.onFrame(frame)
  }
}

async function emitControlBaseline(value: unknown, onFrame: SessionFrameListener): Promise<void> {
  if (
    !isRecord(value) ||
    !isRecord(value.projections) ||
    (value.jobs !== undefined && !isRecord(value.jobs))
  ) {
    throw protocolError('Session control 基线无效')
  }
  await onFrame({ type: 'session/stream-reset' })
  /* oxlint-disable no-await-in-loop -- reset 帧与各会话基线投影需严格顺序投递。 */
  for (const [sessionId, projection] of Object.entries(value.projections)) {
    await emitProjectionBaseline(sessionId, projection, onFrame)
  }
  /* oxlint-enable no-await-in-loop */
}

async function emitControlProjection(
  input: UnknownRecord,
  onFrame: SessionFrameListener,
): Promise<void> {
  if (Array.isArray(input.changes)) {
    /* oxlint-disable no-await-in-loop -- 同一水位下的批量投影变更按原始顺序依次投递。 */
    for (const change of input.changes) {
      if (!isRecord(change) || typeof change.key !== 'string') {
        throw protocolError('收到无效的 session/control 投影变更')
      }
      await emitParsedFrame(
        {
          type: 'session/projection',
          sessionId: input.sessionId,
          key: change.key,
          value: change.val,
          seq: input.seq,
        },
        onFrame,
      )
    }
    /* oxlint-enable no-await-in-loop */
    return
  }
  await emitParsedFrame(
    {
      type: 'session/projection',
      sessionId: input.sessionId,
      key: input.key,
      value: input.value,
      seq: input.seq,
    },
    onFrame,
  )
}

/**
 * 解析并分发 `session/control` 全局控制流帧（基线快照、投影变更或受控忽略的 jobs 帧）。
 * @throws 帧结构不合法、投影变更缺少键名或类型未知时抛出协议错误。
 */
export async function emitControlFrame(
  input: unknown,
  onFrame: SessionFrameListener,
): Promise<void> {
  if (!isRecord(input) || typeof input.type !== 'string') {
    throw protocolError('收到无效的 session/control 帧')
  }
  if (input.type === 'baseline') {
    await emitControlBaseline(input.value, onFrame)
    return
  }
  if (input.type === 'projection') {
    await emitControlProjection(input, onFrame)
    return
  }
  if (input.type !== 'jobs') {
    throw protocolError('收到未知的 session/control 帧')
  }
}
