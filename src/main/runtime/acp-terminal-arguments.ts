/**
 * 主进程 `mydshAcp` 托管终端参数校验器：校验 `readTerminalOutput` 与 `killTerminal` 请求结构、
 * 会话 UUID、安全终端标识及非负整数读取偏移，避免任意字段透传至后台 Runtime。
 */
import { isRecord } from '../../shared/validation.ts'

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const TERMINAL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u

function assertKeysOnly(
  record: Record<string, unknown>,
  allowed: readonly string[],
  errorMessage: string,
): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) throw new Error(errorMessage)
  }
}

/** 校验 `mydshAcp/readTerminalOutput` 请求的会话 ID、终端 ID 与字节偏移。 */
export function checkTerminalOutputRequest(value: unknown): void {
  if (!isRecord(value)) throw new Error('ACP 终端输出读取请求必须是对象')
  assertKeysOnly(value, ['sessionId', 'terminalId', 'from'], 'ACP 终端输出读取字段不在允许范围内')
  if (typeof value.sessionId !== 'string' || !UUID_PATTERN.test(value.sessionId)) {
    throw new Error('ACP 会话标识无效')
  }
  if (typeof value.terminalId !== 'string' || !TERMINAL_ID_PATTERN.test(value.terminalId)) {
    throw new Error('ACP 终端标识无效')
  }
  if (typeof value.from !== 'number' || !Number.isSafeInteger(value.from) || value.from < 0) {
    throw new Error('ACP 终端输出偏移无效')
  }
}

/** 校验 `mydshAcp/killTerminal` 请求的会话 ID 与终端 ID。 */
export function checkKillTerminalRequest(value: unknown): void {
  if (!isRecord(value)) throw new Error('ACP 终端终止请求必须是对象')
  assertKeysOnly(value, ['sessionId', 'terminalId'], 'ACP 终端终止字段不在允许范围内')
  if (typeof value.sessionId !== 'string' || !UUID_PATTERN.test(value.sessionId)) {
    throw new Error('ACP 会话标识无效')
  }
  if (typeof value.terminalId !== 'string' || !TERMINAL_ID_PATTERN.test(value.terminalId)) {
    throw new Error('ACP 终端标识无效')
  }
}
