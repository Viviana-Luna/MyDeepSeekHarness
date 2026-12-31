/**
 * 跨进程共享的输入校验工具。
 *
 * 运行于 Electron 主进程、后台运行时与 renderer 之间，用于统一校验来自 IPC、Remote 与本地文件的不可信数据。
 * 本模块无任何平台依赖，也不持有需要释放的运行时资源。
 */

/** 键值结构尚未经过领域校验的普通对象。 */
export type UnknownRecord = Record<string, unknown>

const DEFAULT_PAYLOAD_ERROR = '运行消息超过允许的大小或不是可序列化数据'

/**
 * 判断未知值是否为可按键访问的普通对象（排除 null 与数组）。
 */
export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 当未知值为普通对象时原样返回，否则返回 null，便于链式安全读取。
 */
export function asRecord(value: unknown): UnknownRecord | null {
  return isRecord(value) ? value : null
}

/**
 * 校验非空字符串且 UTF-16 码元长度不超过上限；不裁剪首尾空白，不满足时返回 null。
 */
export function boundedString(value: unknown, maximum: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : null
}

function measureUtf8Bytes(text: string): number {
  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const codeUnit = text.charCodeAt(index)
    if (codeUnit < 0x80) {
      bytes += 1
      continue
    }
    if (codeUnit < 0x800) {
      bytes += 2
      continue
    }
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && index + 1 < text.length) {
      const trailing = text.charCodeAt(index + 1)
      if (trailing >= 0xdc00 && trailing <= 0xdfff) {
        bytes += 4
        index += 1
        continue
      }
    }
    bytes += 3
  }
  return bytes
}

function isSkippablePropertyValue(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol'
}

class PayloadBudgetMeter {
  private totalBytes = 0
  private readonly activePath = new WeakSet<object>()
  private readonly limit: number
  private readonly message: string

  constructor(limit: number, message: string) {
    this.limit = limit
    this.message = message
  }

  private addBytes(delta: number): void {
    this.totalBytes += delta
    if (this.totalBytes > this.limit) {
      throw new Error(this.message)
    }
  }

  private measureQuotedString(text: string): void {
    this.addBytes(measureUtf8Bytes(text) + 2)
  }

  private measureContainer(container: object): void {
    if (
      container instanceof Uint8Array ||
      ArrayBuffer.isView(container) ||
      container instanceof ArrayBuffer
    ) {
      this.addBytes(container.byteLength)
      return
    }
    if (container instanceof Map || container instanceof Set || this.activePath.has(container)) {
      throw new Error(this.message)
    }
    // 仅追踪当前祖先链，放行无环共享引用并阻断循环引用。
    this.activePath.add(container)
    try {
      if (Array.isArray(container)) {
        this.addBytes(2)
        for (const element of container) {
          this.addBytes(1)
          this.measureNode(element)
        }
        return
      }
      this.addBytes(2)
      for (const [key, entry] of Object.entries(container)) {
        if (isSkippablePropertyValue(entry)) continue
        this.measureQuotedString(key)
        this.addBytes(2)
        this.measureNode(entry)
      }
    } finally {
      this.activePath.delete(container)
    }
  }

  measureNode(node: unknown): void {
    if (this.totalBytes > this.limit) {
      throw new Error(this.message)
    }
    if (node === null || node === undefined) {
      this.addBytes(4)
      return
    }
    const kind = typeof node
    if (kind === 'string') {
      this.measureQuotedString(node as string)
      return
    }
    if (kind === 'number') {
      this.addBytes(Number.isFinite(node as number) ? String(node).length : 4)
      return
    }
    if (kind === 'boolean') {
      this.addBytes(node ? 4 : 5)
      return
    }
    if (kind === 'bigint') {
      throw new Error(this.message)
    }
    if (kind === 'object') {
      this.measureContainer(node as object)
    }
  }
}

/**
 * 在不构造完整 JSON 字符串的前提下验证载荷可序列化且体积不超过字节上限，越界时立即短路。
 * @throws 载荷不可序列化、包含循环引用/受限内置容器或超出 limit 时抛出错误。
 */
export function assertBoundedPayload(
  value: unknown,
  limit: number,
  message = DEFAULT_PAYLOAD_ERROR,
): void {
  if (isSkippablePropertyValue(value)) {
    throw new Error(message)
  }
  const meter = new PayloadBudgetMeter(limit, message)
  meter.measureNode(value)
}
