/**
 * 后台连接工具输出预算与有界分页模块：运行在后台 Runtime，负责游标签名、分页裁剪与错误边界截断。
 * 纯函数工具，不持有网络连接、文件句柄或跨调用状态。
 */
import { createHash } from 'node:crypto'

/** 单次连接工具输出上限（48 KiB），低于 50,000 字节 spill 门槛，预留 JSON 与分页包装开销。 */
export const CONNECTION_TOOL_BYTES = 48 * 1024

const MAX_CURSOR_LENGTH = 100
const MAX_PAGE_OFFSET = 1_000_000
const MAX_ERROR_MESSAGE_CHARS = 1_500

/** 根据查询范围对象生成 24 位十六进制游标键；仅用于范围校验，不承载权限信息。 */
export function connectionPageKey(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)
}

/**
 * 解析并校验游标偏移量；游标缺失时返回 0。
 * @throws 游标格式非法、签名键不匹配或偏移越界时抛出。
 */
export function connectionPageOffset(cursor: string | null | undefined, key: string): number {
  if (cursor === undefined || cursor === null) return 0
  if (typeof cursor !== 'string' || cursor.length > MAX_CURSOR_LENGTH) {
    throw new Error('分页游标无效，请重新读取第一页')
  }
  const parts = cursor.split(':')
  const rawOffset = parts[1] ?? ''
  const offset = Number(rawOffset)
  const isValid =
    parts.length === 2 &&
    parts[0] === key &&
    /^\d+$/u.test(rawOffset) &&
    Number.isSafeInteger(offset) &&
    offset <= MAX_PAGE_OFFSET
  if (!isValid) {
    throw new Error('分页范围已变化，请重新读取第一页')
  }
  return offset
}

function buildPageEnvelope<T>(input: {
  slice: T[]
  totalCount: number
  sliceStart: number
  cursorBase: number
  key: string
}): { items: T[]; next_cursor: string | null; truncated: boolean } {
  const truncated = input.sliceStart + input.slice.length < input.totalCount
  const nextCursor = truncated ? `${input.key}:${input.cursorBase + input.slice.length}` : null
  return { items: input.slice, next_cursor: nextCursor, truncated }
}

/**
 * 对完整结果集执行受字节预算约束的分页切片；单项超出上限时直接拒绝，不截断字段结构。
 * @throws 分页条数越界、游标失效或单个条目超出 48 KiB 预算时抛出。
 */
export function connectionPage<T>(
  items: readonly T[],
  request: { cursor?: string | null; limit?: number },
  context: { key: string; defaultLimit: number; maxLimit: number; baseOffset?: number },
): { items: T[]; next_cursor: string | null; truncated: boolean } {
  const limit = request.limit ?? context.defaultLimit
  if (!Number.isInteger(limit) || limit < 1 || limit > context.maxLimit) {
    throw new Error(`分页数量必须在 1 至 ${context.maxLimit} 之间`)
  }
  const sliceStart =
    context.baseOffset === undefined ? connectionPageOffset(request.cursor, context.key) : 0
  if (sliceStart > items.length) {
    throw new Error('分页范围已变化，请重新读取第一页')
  }
  const cursorBase = context.baseOffset ?? sliceStart
  const candidate = items.slice(sliceStart, sliceStart + limit)
  const makeEnvelope = () =>
    buildPageEnvelope({
      slice: candidate,
      totalCount: items.length,
      sliceStart,
      cursorBase,
      key: context.key,
    })
  let envelope = makeEnvelope()
  while (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > CONNECTION_TOOL_BYTES) {
    candidate.pop()
    if (candidate.length === 0) {
      throw new Error('RESULT_TOO_LARGE：单个结构项目超过工具输出上限')
    }
    envelope = makeEnvelope()
  }
  return envelope
}

/**
 * 将表格查询结果的行数组裁剪至字节预算内，并同步更新行数与截断标记。
 * @throws 即使清空所有行仍超过字节预算时抛出。
 */
export function boundTableRows<
  T extends { rows: unknown[][]; rowCount: number; truncated: boolean },
>(result: T, maxBytes = CONNECTION_TOOL_BYTES): T {
  const bounded: T = { ...result, rows: [...result.rows] }
  while (bounded.rows.length > 0 && Buffer.byteLength(JSON.stringify(bounded), 'utf8') > maxBytes) {
    bounded.rows.pop()
    bounded.rowCount = bounded.rows.length
    bounded.truncated = true
  }
  if (Buffer.byteLength(JSON.stringify(bounded), 'utf8') > maxBytes) {
    throw new Error('RESULT_TOO_LARGE：单行结果超过工具输出上限，请缩小查询列或使用 LIMIT')
  }
  return bounded
}

/**
 * 将工具结构化结果序列化为单段文本块，确保展示文本与结构化值共享同一字节上限。
 * @throws 序列化后的 UTF-8 长度超过 48 KiB 时抛出。
 */
export function renderConnectionOutput(value: unknown): { type: 'text'; text: string }[] {
  const serialized = JSON.stringify(value)
  if (Buffer.byteLength(serialized, 'utf8') > CONNECTION_TOOL_BYTES) {
    throw new Error('RESULT_TOO_LARGE：工具结果超过输出上限')
  }
  return [{ type: 'text', text: serialized }]
}

function sanitizeToolError(error: unknown): Error {
  // 丢弃原始 cause，防止上游驱动在嵌套异常中附带完整远端载荷绕过输出上限。
  const message =
    error instanceof Error
      ? error.message.slice(0, MAX_ERROR_MESSAGE_CHARS)
      : '连接操作失败，请检查配置与权限后重试'
  return new Error(message)
}

/**
 * 执行连接工具逻辑并在边界收敛异常文本，防止超长服务端错误触发额外输出转储。
 * @throws 业务失败时抛出经过长度裁剪的新 Error 实例。
 */
export async function runConnectionTool<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    throw sanitizeToolError(error)
  }
}
