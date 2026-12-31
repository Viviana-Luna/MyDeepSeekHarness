/**
 * ACP `stdio` `ndjson` JSON-RPC 2.0 传输层：负责出站请求关联、超时取消、单向通知及服务端反向请求分发。
 * 运行在后台 Runtime；仅绑定调用方传入的可读写流，由 `close()` 统一拒绝全部在途请求并移除监听器。
 */
import type { Readable, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

/** 单行 JSON-RPC 帧上限（32 MiB），兼顾会话回放时的内联图片块并防止异常进程耗尽内存。 */
const MAX_LINE_BYTES = 32 * 1024 * 1024

/** 出站 JSON-RPC 请求的可选超时与取消控制。 */
export interface JsonRpcRequestOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

/** 处理来自外部 ACP 服务端单向通知的回调函数。 */
export type JsonRpcNotificationHandler = (method: string, params: unknown) => void

/** 处理来自外部 ACP 服务端反向请求（如 `session/request_permission`）的回调函数。 */
export type JsonRpcServerRequestHandler = (
  method: string,
  params: unknown,
  signal: AbortSignal,
) => Promise<unknown>

interface PendingOutbound {
  resolve(value: unknown): void
  reject(error: Error): void
  cleanup(): void
}

interface IncomingEnvelope {
  readonly jsonrpc?: unknown
  readonly id?: unknown
  readonly method?: unknown
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function formatRpcError(rawError: unknown): Error {
  if (!isRecord(rawError)) return new Error('ACP 服务端返回未知错误')
  const code = typeof rawError.code === 'number' ? rawError.code : null
  const message =
    typeof rawError.message === 'string' && rawError.message.trim()
      ? rawError.message.trim()
      : 'ACP 请求失败'
  const detail =
    isRecord(rawError.data) && typeof rawError.data.details === 'string'
      ? `（${rawError.data.details}）`
      : ''
  const error = new Error(code === null ? `${message}${detail}` : `[${code}] ${message}${detail}`)
  if (code !== null) (error as Error & { code?: number }).code = code
  return error
}

/** 面向 `stdio` 行分隔 JSON-RPC 2.0 的双向协议客户端。 */
export class JsonRpcStdioTransport {
  private readonly stdin: Writable
  private readonly stdout: Readable
  private readonly decoder = new StringDecoder('utf8')
  private readonly pending = new Map<number, PendingOutbound>()
  private readonly inboundAbort = new AbortController()
  private buffer = ''
  private nextId = 1
  private closed = false
  private notificationHandler: JsonRpcNotificationHandler = () => undefined
  private serverRequestHandler: JsonRpcServerRequestHandler = async method => {
    const error = new Error(`客户端未实现方法：${method}`) as Error & { code?: number }
    error.code = -32601
    throw error
  }

  /**
   * 绑定外部子进程的 `stdin` 与 `stdout` 流并开始接收 JSON-RPC 帧。
   * 调用方负责在子进程退出或销毁前调用 `close()`。
   */
  constructor(stdin: Writable, stdout: Readable) {
    this.stdin = stdin
    this.stdout = stdout
    this.stdin.on('error', this.onStdinError)
    this.stdout.on('data', this.onData)
    this.stdout.once('end', this.onEnd)
    this.stdout.once('error', this.onStreamError)
  }

  /** 注册服务端通知监听器。 */
  onNotification(handler: JsonRpcNotificationHandler): void {
    this.notificationHandler = handler
  }

  /** 注册服务端反向请求处理器。 */
  onServerRequest(handler: JsonRpcServerRequestHandler): void {
    this.serverRequestHandler = handler
  }

  /** 发送出站 JSON-RPC 请求并等待服务端结果；支持超时与取消信号。 */
  request(method: string, params?: unknown, options: JsonRpcRequestOptions = {}): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('ACP 通信通道已关闭'))
    if (options.signal?.aborted) return Promise.reject(new Error('ACP 请求已取消'))
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => {
        const item = this.pending.get(id)
        if (!item) return
        this.pending.delete(id)
        item.cleanup()
        reject(new Error('ACP 请求已取消'))
      }
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          const item = this.pending.get(id)
          if (!item) return
          this.pending.delete(id)
          item.cleanup()
          reject(new Error(`ACP 请求超时（${method}）`))
        }, options.timeoutMs)
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, { resolve, reject, cleanup })
      try {
        this.writeFrame({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
      } catch (error) {
        this.pending.delete(id)
        cleanup()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  /** 发送单向 JSON-RPC 通知（不等待返回）。 */
  notify(method: string, params?: unknown): void {
    if (this.closed) return
    this.writeFrame({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  /** 关闭传输层并拒绝全部尚未结算的出站与入站请求。 */
  close(reason = 'ACP 通道已关闭'): void {
    if (this.closed) return
    this.closed = true
    this.stdin.off('error', this.onStdinError)
    this.stdout.off('data', this.onData)
    this.stdout.off('end', this.onEnd)
    this.stdout.off('error', this.onStreamError)
    this.inboundAbort.abort(new Error(reason))
    const error = new Error(reason)
    for (const item of this.pending.values()) {
      item.cleanup()
      item.reject(error)
    }
    this.pending.clear()
  }

  private writeFrame(frame: Record<string, unknown>): void {
    if (this.closed || this.stdin.destroyed || !this.stdin.writable) {
      throw new Error('ACP 进程输入流不可写')
    }
    this.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.closed) return
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    this.drainBuffer()
    if (this.closed) return
    // UTF-8 单码元最多 3 字节；先用字符数快速短路，避免大帧分片到达时 O(N^2) 重复扫描字节长度。
    if (
      this.buffer.length * 3 > MAX_LINE_BYTES &&
      Buffer.byteLength(this.buffer, 'utf8') > MAX_LINE_BYTES
    ) {
      this.close('ACP 服务端单行输出超过 32 MiB 上限')
    }
  }

  private readonly onEnd = (): void => {
    this.close('ACP 服务端已关闭输出流')
  }

  private readonly onStreamError = (error: Error): void => {
    this.close(`ACP 输出流异常：${error.message}`)
  }

  private readonly onStdinError = (error: Error): void => {
    this.close(`ACP 输入流异常：${error.message}`)
  }

  private drainBuffer(): void {
    let start = 0
    let newlineIndex = this.buffer.indexOf('\n', start)
    while (newlineIndex >= 0) {
      const sliceLen = newlineIndex - start
      if (
        sliceLen * 3 > MAX_LINE_BYTES &&
        Buffer.byteLength(this.buffer.slice(start, newlineIndex), 'utf8') > MAX_LINE_BYTES
      ) {
        this.buffer = ''
        this.close('ACP 服务端单行输出超过 32 MiB 上限')
        return
      }
      const rawLine = this.buffer.slice(start, newlineIndex).trim()
      start = newlineIndex + 1
      if (rawLine) this.handleRawLine(rawLine)
      if (this.closed) {
        this.buffer = ''
        return
      }
      newlineIndex = this.buffer.indexOf('\n', start)
    }
    if (start > 0) this.buffer = this.buffer.slice(start)
  }

  private handleRawLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      // 忽略外部 CLI 混入的非 JSON-RPC 诊断文本，避免破坏正常帧流。
      return
    }
    if (!isRecord(parsed)) return
    const message = parsed as IncomingEnvelope
    if (typeof message.method === 'string') {
      if (message.id === undefined || message.id === null) {
        this.notificationHandler(message.method, message.params)
        return
      }
      void this.handleServerRequest(message.id, message.method, message.params)
      return
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      pending.cleanup()
      if (message.error !== undefined) pending.reject(formatRpcError(message.error))
      else pending.resolve(message.result)
    }
  }

  private async handleServerRequest(id: unknown, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.serverRequestHandler(method, params, this.inboundAbort.signal)
      if (this.closed) return
      this.writeFrame({ jsonrpc: '2.0', id, result: result ?? null })
    } catch (error) {
      if (this.closed) return
      const errObj = error as Error & { code?: number }
      const code = typeof errObj.code === 'number' ? errObj.code : -32000
      const message = error instanceof Error ? error.message : String(error)
      try {
        this.writeFrame({ jsonrpc: '2.0', id, error: { code, message } })
      } catch {
        // 写入失败意味着通道已断开，不再重复抛错。
      }
    }
  }
}
