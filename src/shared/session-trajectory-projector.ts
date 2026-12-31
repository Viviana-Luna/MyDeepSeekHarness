/**
 * 执行轨迹投影器。
 *
 * 作为 `src/shared/session-projection.ts` 的轨迹分析子模块，从同一份规范化会话事件流按 turn 分组
 * 统计起止时间、总耗时、工具调用次数，并配对每次 `tool/call` 与 `tool/result`；
 * 本模块无持久状态或句柄，纯函数执行后即释放临时映射。
 */
import { normalizeSessionEvents } from './session-event-normalizer.ts'
import {
  callIdFromData,
  detailDisplayText,
  extractToolResultDetails,
  formatToolResultSummary,
  formatTrajectoryCallSummary,
  messageText,
  nameFromData,
  turnFromData,
} from './session-projection-parsers.ts'
import type {
  CanonicalSessionEvent,
  TrajectoryEntry,
  TrajectoryToolEntry,
  TrajectoryTurn,
} from './session-projection-types.ts'
import { isRecord } from './validation.ts'

interface MutableTrajectoryTurn {
  readonly turn: number
  startTime: number | null
  endTime: number | null
  duration: number | null
  calls: number
  readonly entries: TrajectoryEntry[]
}

interface PendingTrajectoryToolCall {
  readonly turn: number
  readonly entry: TrajectoryToolEntry
}

function getOrCreateTurn(
  turns: Map<number, MutableTrajectoryTurn>,
  turnNumber: number,
): MutableTrajectoryTurn {
  const existing = turns.get(turnNumber)
  if (existing !== undefined) return existing
  const created: MutableTrajectoryTurn = {
    turn: turnNumber,
    startTime: null,
    endTime: null,
    duration: null,
    calls: 0,
    entries: [],
  }
  turns.set(turnNumber, created)
  return created
}

function recordTrajectoryToolResult(
  event: CanonicalSessionEvent,
  turns: Map<number, MutableTrajectoryTurn>,
  pendingCalls: Map<string, PendingTrajectoryToolCall>,
): void {
  const callId = callIdFromData(event.data)
  const pending = callId === null ? undefined : pendingCalls.get(callId)
  if (pending === undefined || callId === null) return

  const summary = formatToolResultSummary(event.data, pending.entry.name)
  const completed: TrajectoryToolEntry = {
    ...pending.entry,
    resultSummary: summary.summary,
    resultText: detailDisplayText(extractToolResultDetails(event.data).text),
    endTime: event.time,
    duration: Math.max(0, event.time - pending.entry.time),
    isError: summary.isError,
  }
  const ownerTurn = getOrCreateTurn(turns, pending.turn)
  const entryIndex = ownerTurn.entries.indexOf(pending.entry)
  if (entryIndex >= 0) ownerTurn.entries[entryIndex] = completed
  pendingCalls.delete(callId)
}

function appendTurnBodyEvent(
  event: CanonicalSessionEvent,
  turnNumber: number,
  turns: Map<number, MutableTrajectoryTurn>,
  pendingCalls: Map<string, PendingTrajectoryToolCall>,
): void {
  const turn = getOrCreateTurn(turns, turnNumber)
  if (event.type === 'user/message') {
    const text = messageText(event)
    if (text.length > 0) {
      turn.entries.push({ kind: 'input', seq: event.seq, time: event.time, text })
    }
    return
  }
  if (event.type === 'assistant/message') {
    const text = messageText(event)
    if (text.length > 0) {
      turn.entries.push({ kind: 'model', seq: event.seq, time: event.time, text })
    }
    return
  }
  if (event.type === 'tool/call') {
    const callId = callIdFromData(event.data)
    const entry: TrajectoryToolEntry = {
      kind: 'tool',
      seq: event.seq,
      time: event.time,
      callId,
      name: nameFromData(event.data),
      summary: formatTrajectoryCallSummary(event.data),
      argumentsText: isRecord(event.data) ? detailDisplayText(event.data.arguments) : null,
      resultSummary: null,
      resultText: null,
      endTime: null,
      duration: null,
      isError: false,
    }
    turn.entries.push(entry)
    turn.calls += 1
    if (callId !== null) pendingCalls.set(callId, { turn: turnNumber, entry })
    return
  }
  if (event.type === 'tool/result') {
    recordTrajectoryToolResult(event, turns, pendingCalls)
  }
}

/**
 * 从同一份规范化会话日志生成按 turn 升序分组的输入、模型输出与配对工具轨迹。
 */
export function projectTrajectory(input: unknown): TrajectoryTurn[] {
  const events = normalizeSessionEvents(input)
  const turns = new Map<number, MutableTrajectoryTurn>()
  const pendingCalls = new Map<string, PendingTrajectoryToolCall>()
  let currentTurn: number | null = null

  for (const event of events) {
    const explicitTurn = turnFromData(event.data)
    if (event.type === 'turn/start') {
      if (explicitTurn === null) continue
      currentTurn = explicitTurn
      const turn = getOrCreateTurn(turns, explicitTurn)
      turn.startTime ??= event.time
      continue
    }
    if (event.type === 'turn/end') {
      const turnNumber: number | null = explicitTurn ?? currentTurn
      if (turnNumber === null) continue
      const turn = getOrCreateTurn(turns, turnNumber)
      turn.endTime = event.time
      turn.duration = turn.startTime === null ? null : Math.max(0, event.time - turn.startTime)
      if (currentTurn === turnNumber) currentTurn = null
      continue
    }
    const turnNumber: number | null = explicitTurn ?? currentTurn
    if (turnNumber === null) continue
    appendTurnBodyEvent(event, turnNumber, turns, pendingCalls)
  }

  return [...turns.values()]
    .toSorted((left, right) => left.turn - right.turn)
    .map(turn => ({
      turn: turn.turn,
      startTime: turn.startTime,
      endTime: turn.endTime,
      duration: turn.duration,
      calls: turn.calls,
      entries: turn.entries.toSorted((left, right) => left.seq - right.seq),
    }))
}
