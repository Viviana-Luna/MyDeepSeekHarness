/**
 * 跨进程共享的输入校验工具。
 *
 * 主进程、后台和 renderer 在信任边界处都要判断 IPC、Remote、文件中读到的未知数据。
 * 统一使用这里的实现，避免各文件各写一份后语义悄悄分叉。
 * 本模块保持平台与框架无关，不依赖 Node、Electron 或 React（由 verify-architecture 检查）。
 */

/** 尚未校验字段的普通对象：键为字符串，值类型未知。 */
export type UnknownRecord = Record<string, unknown>

/**
 * 判断值是否是可以按键读取字段的普通对象。
 * null 和数组都不算对象，避免把 JSON 数组误当成对象读取字段。
 */
export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 值是普通对象时原样返回，否则返回 null。
 * 适合逐层读取可选字段：`asRecord(value)?.field`。
 */
export function asRecord(value: unknown): UnknownRecord | null {
  return isRecord(value) ? value : null
}

/**
 * 读取长度在 1 到 maximum 之间的字符串，不满足时返回 null，由调用方决定如何报错。
 * 长度按 UTF-16 码元计算，与 `String#length` 一致；不会去除首尾空白。
 */
export function boundedString(value: unknown, maximum: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : null
}

function exactUtf8ByteLength(text: string): number {
  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

function measureStringBytes(text: string): number {
  return exactUtf8ByteLength(text) + 2
}

/**
 * 无需构造整段 JSON 字符串即可校验对象可序列化且不超过字节上限，并在越界时立即短路。
 * 保持纯 JS 实现，可供主进程、后台 Runtime 与 renderer 共用。
 */
export function assertBoundedPayload(
  value: unknown,
  limit: number,
  message = '运行消息超过允许的大小或不是可序列化数据',
): void {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    throw new Error(message)
  }
  const seen = new WeakSet<object>()
  let total = 0
  const visit = (node: unknown): void => {
    if (total > limit) throw new Error(message)
    if (node === null || node === undefined) {
      total += 4
      return
    }
    const kind = typeof node
    if (kind === 'string') {
      total += measureStringBytes(node as string)
      if (total > limit) throw new Error(message)
      return
    }
    if (kind === 'number') {
      total += Number.isFinite(node as number) ? String(node).length : 4
      return
    }
    if (kind === 'boolean') {
      total += node ? 4 : 5
      return
    }
    if (kind === 'bigint') throw new Error(message)
    if (kind !== 'object') return
    if (node instanceof Uint8Array || ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
      total += node.byteLength
      if (total > limit) throw new Error(message)
      return
    }
    if (node instanceof Map || node instanceof Set) throw new Error(message)
    if (seen.has(node as object)) throw new Error(message)
    seen.add(node as object)
    try {
      if (Array.isArray(node)) {
        total += 2
        for (const item of node) {
          total += 1
          visit(item)
        }
        return
      }
      total += 2
      for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
        total += measureStringBytes(key) + 2
        visit(item)
      }
    } finally {
      seen.delete(node as object)
    }
  }
  visit(value)
  if (total > limit) throw new Error(message)
}
