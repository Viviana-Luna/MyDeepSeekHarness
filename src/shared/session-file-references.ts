/**
 * 会话文件变更与交付物引用投影器。
 *
 * 在主进程、后台与 renderer 共享：从规范化会话事件流中提取每轮真正修改成功或显式交付的文件路径，
 * 供对应助手回复展示可靠的文件跳转依据；不持有可变外部状态或资源。
 */
import type { CanonicalSessionEvent } from './session-projection.ts'
import { isRecord, type UnknownRecord } from './validation.ts'

interface PendingMutationCall {
  readonly turn: number
  readonly path: string
}

function nonEmptyTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function extractEditMutationPath(args: UnknownRecord): string | undefined {
  if (
    typeof args.old_string !== 'string' ||
    args.old_string.length === 0 ||
    typeof args.new_string !== 'string' ||
    args.old_string === args.new_string
  ) {
    return undefined
  }
  if (args.replace_all !== undefined && typeof args.replace_all !== 'boolean') {
    return undefined
  }
  return nonEmptyTrimmedString(args.file_path)
}

function extractStrReplaceMutationPath(args: UnknownRecord): string | undefined {
  const { command } = args
  if (command === 'create' && typeof args.file_text === 'string') {
    return nonEmptyTrimmedString(args.path)
  }
  if (
    command === 'str_replace' &&
    typeof args.old_str === 'string' &&
    args.old_str.length > 0 &&
    (args.new_str === undefined || typeof args.new_str === 'string')
  ) {
    return nonEmptyTrimmedString(args.path)
  }
  if (
    command === 'insert' &&
    Number.isSafeInteger(args.insert_line) &&
    Number(args.insert_line) >= 0 &&
    typeof args.new_str === 'string'
  ) {
    return nonEmptyTrimmedString(args.path)
  }
  return undefined
}

function extractToolMutationPath(toolName: unknown, rawArguments: unknown): string | undefined {
  if (typeof rawArguments !== 'string') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(rawArguments)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  if (toolName === 'write' && typeof parsed.content === 'string') {
    return nonEmptyTrimmedString(parsed.file_path)
  }
  if (toolName === 'edit') return extractEditMutationPath(parsed)
  if (toolName === 'str_replace_editor') return extractStrReplaceMutationPath(parsed)
  return undefined
}

function resolveTurnIndex(data: UnknownRecord, activeTurn: number | undefined): number | undefined {
  if (typeof data.turn === 'number' && Number.isSafeInteger(data.turn) && data.turn >= 0) {
    return data.turn
  }
  return activeTurn
}

function recordToolResult(
  data: UnknownRecord,
  turn: number,
  pendingCalls: Map<string, PendingMutationCall>,
  turnPaths: Set<string>,
): void {
  if (!isRecord(data.message)) return
  const source = data.message.source
  if (!isRecord(source) || source.kind !== 'tool' || typeof source.callId !== 'string') return
  const call = pendingCalls.get(source.callId)
  pendingCalls.delete(source.callId)
  if (call === undefined || call.turn !== turn) return
  const firstResult: unknown = Array.isArray(data.message.content)
    ? data.message.content[0]
    : undefined
  if (
    isRecord(firstResult) &&
    firstResult.type === 'tool-result' &&
    (firstResult.isError === undefined || firstResult.isError === false)
  ) {
    turnPaths.add(call.path)
  }
}

function collectDeliverablePaths(data: UnknownRecord, turnPaths: Set<string>): void {
  if (typeof data.callId !== 'string' || data.callId.length === 0 || !Array.isArray(data.files)) {
    return
  }
  for (const entry of data.files) {
    if (!isRecord(entry)) continue
    const path = nonEmptyTrimmedString(entry.path)
    const validDescription =
      entry.description === undefined || typeof entry.description === 'string'
    if (path !== undefined && validDescription) {
      turnPaths.add(path)
    }
  }
}

/**
 * 扫描规范化会话事件流，将每轮成功执行的文件写入/编辑及显式交付物路径映射到后续非中断助手回复序号。
 * 仅采信成功变更与正式交付事件，排除普通正文提及、只读查询与失败调用。
 */
export function projectSessionFileReferences(
  events: readonly CanonicalSessionEvent[],
): ReadonlyMap<number, readonly string[]> {
  const replyReferences = new Map<number, readonly string[]>()
  const turnFileSets = new Map<number, Set<string>>()
  const pendingCalls = new Map<string, PendingMutationCall>()
  let activeTurn: number | undefined

  for (const event of events) {
    if (!isRecord(event.data)) continue
    const data = event.data
    const turn = resolveTurnIndex(data, activeTurn)
    if (event.type === 'turn/start') activeTurn = turn
    if (event.type === 'turn/end') activeTurn = undefined
    if (turn === undefined || (event.surfaceOp !== undefined && event.surfaceOp !== 'append')) {
      continue
    }

    let turnPaths = turnFileSets.get(turn)
    if (turnPaths === undefined) {
      turnPaths = new Set<string>()
      turnFileSets.set(turn, turnPaths)
    }

    if (event.type === 'tool/call' && typeof data.callId === 'string') {
      const targetPath = extractToolMutationPath(data.name, data.arguments)
      if (targetPath !== undefined) pendingCalls.set(data.callId, { turn, path: targetPath })
      else pendingCalls.delete(data.callId)
      continue
    }

    if (event.type === 'tool/result' && event.surfaceOp === 'append') {
      recordToolResult(data, turn, pendingCalls, turnPaths)
      continue
    }

    if (event.type === 'deliverables/presented') {
      collectDeliverablePaths(data, turnPaths)
      continue
    }

    if (event.type === 'assistant/message' && data.interrupted !== true && turnPaths.size > 0) {
      replyReferences.set(event.seq, [...turnPaths])
    }
  }

  return replyReferences
}
