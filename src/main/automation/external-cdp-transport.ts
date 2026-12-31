/**
 * 外置浏览器 WebSocket CDP 传输层：基于 `ws` 直连本机 loopback DevTools 端点。
 * 运行在 Electron 主进程；拥有 WebSocket 句柄、在途 JSON-RPC 定时器与事件订阅表，
 * 由 `close()` 统一取消在途命令并关闭连接。
 */
import WebSocket, { type RawData } from 'ws'
import type { CdpTransport } from './cdp-transport.ts'
import { assertLoopbackDebugUrl } from './external-browser-discovery.ts'

const HANDSHAKE_TIMEOUT_MS = 5000
const COMMAND_TIMEOUT_MS = 25_000
const GRACEFUL_CLOSE_TIMEOUT_MS = 800

const swallowSocketError = (): void => {}

interface InFlightRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly timer: NodeJS.Timeout
  readonly detachAbort?: () => void
}

function decodeWsPayload(data: RawData): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function dialLoopbackWebSocket(
  wsUrl: string,
  options?: { expectedPort?: number; requireDevToolsPath?: boolean },
  signal?: AbortSignal,
): Promise<WebSocket> {
  const verifiedUrl = assertLoopbackDebugUrl(wsUrl, options).href
  signal?.throwIfAborted()
  return new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(verifiedUrl, { handshakeTimeout: HANDSHAKE_TIMEOUT_MS })
    let settled = false
    const complete = (failure?: unknown) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      socket.removeListener('open', onOpen)
      socket.removeListener('error', onError)
      // 在终止或移交前立即挂载兜底 error 监听，防止取消握手后的异步 error 事件击穿主进程。
      socket.on('error', swallowSocketError)
      if (failure !== undefined) {
        try {
          socket.terminate()
        } catch {
          // 忽略握手终止竞态异常。
        }
        reject(failure)
        return
      }
      resolve(socket)
    }
    const onOpen = () => complete()
    const onError = (error: Error) =>
      complete(new Error(`连接外置浏览器 CDP 失败：${error.message}`, { cause: error }))
    const onAbort = () => complete(signal?.reason ?? new Error('外置浏览器连接已取消'))
    socket.once('open', onOpen)
    socket.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function closeWebSocketWithFallback(socket: WebSocket): Promise<void> {
  if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) {
    return Promise.resolve()
  }
  return new Promise<void>(resolve => {
    const deadline = setTimeout(() => {
      try {
        socket.terminate()
      } catch {
        // 忽略超时强杀时的连接态竞态。
      }
      resolve()
    }, GRACEFUL_CLOSE_TIMEOUT_MS)
    socket.once('close', () => {
      clearTimeout(deadline)
      resolve()
    })
    try {
      socket.close()
    } catch {
      clearTimeout(deadline)
      resolve()
    }
  })
}

class WebSocketCdpTransport implements CdpTransport {
  private readonly socket: WebSocket
  private readonly inflight = new Map<number, InFlightRpc>()
  private readonly subscribers = new Map<string, Set<(params: Record<string, unknown>) => void>>()
  private nextCommandId = 1
  private alive = true

  constructor(socket: WebSocket) {
    this.socket = socket
    socket.on('message', raw => this.handleIncoming(raw))
    socket.on('close', () => this.failAllInFlight(new Error('外置浏览器 CDP 连接已关闭')))
    socket.on('error', error => {
      this.failAllInFlight(new Error(`外置浏览器 CDP 通道异常：${error.message}`, { cause: error }))
    })
    socket.removeListener('error', swallowSocketError)
  }

  sendCommand<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted()
    if (!this.isAlive()) {
      return Promise.reject(new Error('外置浏览器 CDP 连接未就绪或已断开'))
    }
    const id = this.nextCommandId++
    return new Promise<T>((resolve, reject) => {
      const clearAndReject = (error: unknown) => {
        const entry = this.takeInFlight(id)
        if (!entry) return
        entry.reject(error)
      }
      const timer = setTimeout(() => {
        clearAndReject(new Error(`CDP 命令超时：${method}`))
      }, COMMAND_TIMEOUT_MS)
      const onAbort = () => {
        clearAndReject(signal?.reason ?? new Error('浏览器操作已取消'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.inflight.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer,
        ...(signal ? { detachAbort: () => signal.removeEventListener('abort', onAbort) } : {}),
      })
      try {
        const frame = JSON.stringify({ id, method, params: params ?? {} })
        this.socket.send(frame, sendErr => {
          if (sendErr) {
            clearAndReject(new Error(`发送 CDP 命令失败：${sendErr.message}`, { cause: sendErr }))
          }
        })
      } catch (syncError) {
        const detail = syncError instanceof Error ? syncError.message : String(syncError)
        clearAndReject(new Error(`发送 CDP 命令失败：${detail}`, { cause: syncError }))
      }
    })
  }

  onEvent(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    let bucket = this.subscribers.get(method)
    if (!bucket) {
      bucket = new Set()
      this.subscribers.set(method, bucket)
    }
    bucket.add(listener)
    return () => {
      bucket?.delete(listener)
      if (bucket && bucket.size === 0) this.subscribers.delete(method)
    }
  }

  async close(): Promise<void> {
    this.subscribers.clear()
    this.failAllInFlight(new Error('外置浏览器 CDP 连接已主动关闭'))
    await closeWebSocketWithFallback(this.socket)
  }

  isAlive(): boolean {
    return this.alive && this.socket.readyState === WebSocket.OPEN
  }

  private takeInFlight(id: number): InFlightRpc | undefined {
    const entry = this.inflight.get(id)
    if (!entry) return undefined
    this.inflight.delete(id)
    clearTimeout(entry.timer)
    entry.detachAbort?.()
    return entry
  }

  private failAllInFlight(reason: Error): void {
    this.alive = false
    for (const id of this.inflight.keys()) {
      this.takeInFlight(id)?.reject(reason)
    }
  }

  private handleIncoming(raw: RawData): void {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(decodeWsPayload(raw)) as Record<string, unknown>
    } catch {
      return
    }
    if (typeof message.id === 'number') {
      const entry = this.takeInFlight(message.id)
      if (!entry) return
      const errField = message.error as { message?: unknown } | undefined
      if (errField) {
        const text = typeof errField.message === 'string' ? errField.message : 'CDP 命令执行失败'
        entry.reject(new Error(`CDP 错误：${text}`))
      } else {
        entry.resolve(message.result ?? {})
      }
      return
    }
    if (typeof message.method === 'string') {
      const bucket = this.subscribers.get(message.method)
      if (!bucket) return
      const params =
        typeof message.params === 'object' && message.params !== null
          ? (message.params as Record<string, unknown>)
          : {}
      for (const listener of bucket) listener(params)
    }
  }
}

/** 连接本机 loopback CDP WebSocket 端点并返回统一 `CdpTransport` 实例；调用方负责 `close()`。 */
export async function connectExternalCdpTransport(
  wsUrl: string,
  signal?: AbortSignal,
  options?: { expectedPort?: number; requireDevToolsPath?: boolean },
): Promise<CdpTransport> {
  const socket = await dialLoopbackWebSocket(wsUrl, options, signal)
  return new WebSocketCdpTransport(socket)
}
