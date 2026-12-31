/**
 * 原生 MCP Streamable HTTP 与 SSE 纯出站 `fetch` 客户端传输层：
 * 严格仅发起出站 HTTP/SSE 请求，绝不开启任何本地监听端口。
 * 支持 Streamable HTTP（POST JSON / 流式 SSE 响应 + `Mcp-Session-Id`）与传统 SSE（同源 GET 端点发现 + POST），
 * 强制同源重定向守卫、响应体字节上限、CRLF/LF 断帧兼容与完整等待器回收。
 */
import type { McpJsonRpcTransport } from './stdio-transport.ts'

/** 供单测注入的最小 `fetch` 函数签名。 */
export type McpFetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** 出站 HTTP / SSE 传输构造参数。 */
export interface HttpMcpTransportOptions {
  readonly transport: 'http' | 'sse'
  readonly url: string
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly timeoutMs?: number | undefined
  readonly fetchImpl?: McpFetchLike | undefined
}

const DEFAULT_HTTP_TIMEOUT_MS = 30_000
const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024
const MAX_SSE_BUFFER_CHARS = 16 * 1024 * 1024
const SSE_BLOCK_SEPARATOR = /\r?\n\r?\n/u

// 独立工作区包无法直接导入 src/shared/validation.ts，因此保留最小对象守卫。
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonRpcResponseMessage(payload: unknown): payload is Record<string, unknown> {
  if (!isPlainRecord(payload)) return false
  if (typeof payload.method === 'string') return false
  return Object.hasOwn(payload, 'result') || Object.hasOwn(payload, 'error')
}

function parseJsonRpcEnvelope(payload: unknown): unknown {
  if (!isJsonRpcResponseMessage(payload)) throw new Error('MCP HTTP 响应格式无效')
  if (isPlainRecord(payload.error)) {
    const msg = typeof payload.error.message === 'string' ? payload.error.message : 'MCP 调用失败'
    throw new Error(msg)
  }
  return payload.result
}

function resolveSameOriginEndpoint(rawEndpoint: string, baseUrl: string): string {
  let base: URL
  let resolved: URL
  try {
    base = new URL(baseUrl)
    resolved = new URL(rawEndpoint, base)
  } catch {
    throw new Error('MCP SSE 返回了无效的 endpoint 地址')
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    throw new Error('MCP SSE endpoint 仅允许 http:// 或 https:// 协议')
  }
  if (resolved.origin !== base.origin) {
    throw new Error('出于安全限制，拒绝将 MCP SSE POST 请求跨源重定向到其他站点')
  }
  return resolved.toString()
}

function parseSseBlockData(block: string): { readonly eventName: string; readonly data: string } {
  let eventName = 'message'
  const dataLines: string[] = []
  for (const line of block.split(/\r?\n/u)) {
    if (line.startsWith('event:')) eventName = line.slice('event:'.length).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trim())
  }
  return { eventName, data: dataLines.join('\n') }
}

function extractMatchingSsePayload(
  block: string,
  expectedId: number,
): { readonly matched: boolean; readonly payload?: Record<string, unknown> } {
  const { data } = parseSseBlockData(block)
  if (!data) return { matched: false }
  try {
    const parsed = JSON.parse(data) as unknown
    if (!isJsonRpcResponseMessage(parsed)) return { matched: false }
    if (typeof parsed.id === 'number' && parsed.id === expectedId) {
      return { matched: true, payload: parsed }
    }
    return { matched: false, payload: parsed }
  } catch {
    return { matched: false }
  }
}

async function readResponseTextBounded(response: Response, maxBytes: number): Promise<string> {
  const declaredLen = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new Error('MCP HTTP 响应体积超过 16 MiB 安全上限')
  }
  if (!response.body) {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('MCP HTTP 响应体积超过 16 MiB 安全上限')
    }
    return text
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let totalBytes = 0
  let text = ''
  try {
    while (true) {
      // oxlint-disable-next-line no-await-in-loop -- 流式累加并在超限时立即取消读取。
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('MCP HTTP 响应体积超过 16 MiB 安全上限')
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } finally {
    reader.releaseLock()
  }
  return text
}

async function readStreamableSseResponse(response: Response, expectedId: number): Promise<unknown> {
  if (!response.body) {
    const text = await readResponseTextBounded(response, MAX_HTTP_BODY_BYTES)
    let fallback: Record<string, unknown> | undefined
    for (const block of text.split(SSE_BLOCK_SEPARATOR)) {
      const hit = extractMatchingSsePayload(block, expectedId)
      if (hit.matched && hit.payload) return parseJsonRpcEnvelope(hit.payload)
      if (hit.payload) fallback = hit.payload
    }
    if (fallback) return parseJsonRpcEnvelope(fallback)
    throw new Error('MCP SSE 响应流中未找到对应的 JSON-RPC 结果')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let totalBytes = 0
  let buffer = ''
  let fallback: Record<string, unknown> | undefined
  try {
    while (true) {
      // oxlint-disable-next-line no-await-in-loop -- 增量消费流式 POST SSE，收到匹配 ID 后立即返回。
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > MAX_HTTP_BODY_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new Error('MCP SSE 响应体积超过 16 MiB 安全上限')
      }
      buffer += decoder.decode(value, { stream: true })
      let match = SSE_BLOCK_SEPARATOR.exec(buffer)
      while (match !== null) {
        const block = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        const hit = extractMatchingSsePayload(block, expectedId)
        if (hit.matched && hit.payload) {
          await reader.cancel().catch(() => undefined)
          return parseJsonRpcEnvelope(hit.payload)
        }
        if (hit.payload) fallback = hit.payload
        match = SSE_BLOCK_SEPARATOR.exec(buffer)
      }
    }
    const tail = buffer + decoder.decode()
    if (tail.trim()) {
      const hit = extractMatchingSsePayload(tail, expectedId)
      if (hit.matched && hit.payload) return parseJsonRpcEnvelope(hit.payload)
      if (hit.payload) fallback = hit.payload
    }
  } finally {
    reader.releaseLock()
  }
  if (fallback) return parseJsonRpcEnvelope(fallback)
  throw new Error('MCP SSE 响应流中未找到对应的 JSON-RPC 结果')
}

function createTimeoutController(
  timeoutMs: number,
  signals: readonly (AbortSignal | undefined)[],
): {
  readonly signal: AbortSignal
  readonly cleanup: () => void
} {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('MCP HTTP 请求超时')), timeoutMs)
  const cleanups: (() => void)[] = []
  for (const sig of signals) {
    if (!sig) continue
    if (sig.aborted) {
      controller.abort(sig.reason)
      break
    }
    const onAbort = () => controller.abort(sig.reason)
    sig.addEventListener('abort', onAbort, { once: true })
    cleanups.push(() => sig.removeEventListener('abort', onAbort))
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      for (const dispose of cleanups) dispose()
    },
  }
}

/** 基于纯出站 `fetch` 的 MCP Streamable HTTP / SSE 传输客户端。 */
export class OutboundHttpMcpTransport implements McpJsonRpcTransport {
  private readonly transport: 'http' | 'sse'
  private readonly baseUrl: string
  private readonly headers: Record<string, string>
  private readonly timeoutMs: number
  private readonly fetchImpl: McpFetchLike
  private sessionId: string | null = null
  private postEndpoint: string | null = null
  private sseAbort: AbortController | null = null
  private sseReader: ReadableStreamDefaultReader<Uint8Array> | null = null
  private connectingSsePromise: Promise<string> | null = null
  private readonly sseWaiters = new Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (error: Error) => void
    }
  >()
  private nextId = 1
  private closed = false

  constructor(options: HttpMcpTransportOptions) {
    this.transport = options.transport
    this.baseUrl = options.url
    this.headers = { ...options.headers }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    if (this.transport === 'http') this.postEndpoint = this.baseUrl
  }

  private rejectAllSseWaiters(error: Error): void {
    for (const [id, waiter] of this.sseWaiters) {
      this.sseWaiters.delete(id)
      waiter.reject(error)
    }
  }

  private async ensureSseEndpoint(signal?: AbortSignal): Promise<string> {
    if (this.postEndpoint) return this.postEndpoint
    if (this.connectingSsePromise) return this.connectingSsePromise
    const task = this.connectLegacySse(signal).finally(() => {
      if (this.connectingSsePromise === task) this.connectingSsePromise = null
    })
    this.connectingSsePromise = task
    return task
  }

  private async connectLegacySse(signal?: AbortSignal): Promise<string> {
    const lifecycle = new AbortController()
    this.sseAbort = lifecycle
    const { signal: connectSignal, cleanup } = createTimeoutController(this.timeoutMs, [
      lifecycle.signal,
      signal,
    ])
    let response: Response
    try {
      response = await this.fetchImpl(this.baseUrl, {
        method: 'GET',
        headers: { accept: 'text/event-stream', ...this.headers },
        signal: lifecycle.signal,
        redirect: 'manual',
      })
      if (response.status >= 300 && response.status < 400) {
        throw new Error('出于安全限制，MCP SSE 端点拒绝自动跟随跨站重定向')
      }
      if (!response.ok || !response.body) {
        throw new Error(`连接 MCP SSE 端点失败（HTTP ${String(response.status)}）`)
      }
      return await this.consumeLegacySseStream(response.body, connectSignal)
    } catch (error) {
      lifecycle.abort()
      if (this.sseAbort === lifecycle) this.sseAbort = null
      throw error
    } finally {
      cleanup()
    }
  }

  private consumeLegacySseStream(
    body: ReadableStream<Uint8Array>,
    connectSignal: AbortSignal,
  ): Promise<string> {
    const reader = body.getReader()
    this.sseReader = reader
    const decoder = new TextDecoder()
    let buffer = ''
    let resolvedEndpoint = false

    return new Promise((resolveEndpoint, rejectEndpoint) => {
      const onConnectAbort = () => {
        if (resolvedEndpoint) return
        void reader.cancel().catch(() => undefined)
        rejectEndpoint(new Error('等待 MCP SSE endpoint 事件超时或已取消'))
      }
      if (connectSignal.aborted) {
        onConnectAbort()
        return
      }
      connectSignal.addEventListener('abort', onConnectAbort, { once: true })

      const processEventBlock = (block: string) => {
        const { eventName, data } = parseSseBlockData(block)
        if (!data) return
        if (eventName === 'endpoint' && !resolvedEndpoint) {
          const safeEndpoint = resolveSameOriginEndpoint(data, this.baseUrl)
          resolvedEndpoint = true
          connectSignal.removeEventListener('abort', onConnectAbort)
          this.postEndpoint = safeEndpoint
          resolveEndpoint(safeEndpoint)
          return
        }
        try {
          const parsed = JSON.parse(data) as unknown
          if (!isJsonRpcResponseMessage(parsed) || typeof parsed.id !== 'number') return
          const waiter = this.sseWaiters.get(parsed.id)
          if (!waiter) return
          this.sseWaiters.delete(parsed.id)
          try {
            waiter.resolve(parseJsonRpcEnvelope(parsed))
          } catch (error) {
            waiter.reject(error instanceof Error ? error : new Error(String(error)))
          }
        } catch {
          // 忽略非 JSON 事件载荷。
        }
      }

      const pump = async () => {
        try {
          while (!this.closed) {
            // oxlint-disable-next-line no-await-in-loop -- 持续读取单一出站 SSE 响应流。
            const chunk = await reader.read()
            if (chunk.done) break
            buffer += decoder.decode(chunk.value, { stream: true })
            if (buffer.length > MAX_SSE_BUFFER_CHARS) {
              throw new Error('MCP SSE 响应缓冲超过 16 MiB 安全上限')
            }
            let match = SSE_BLOCK_SEPARATOR.exec(buffer)
            while (match !== null) {
              processEventBlock(buffer.slice(0, match.index))
              buffer = buffer.slice(match.index + match[0].length)
              match = SSE_BLOCK_SEPARATOR.exec(buffer)
            }
          }
          if (!resolvedEndpoint) {
            rejectEndpoint(new Error('MCP SSE 流未返回 endpoint 事件'))
          }
          this.rejectAllSseWaiters(new Error('MCP SSE 连接已断开'))
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error))
          if (!resolvedEndpoint) rejectEndpoint(err)
          this.rejectAllSseWaiters(err)
        } finally {
          connectSignal.removeEventListener('abort', onConnectAbort)
          if (this.sseReader === reader) this.sseReader = null
          this.postEndpoint = null
          reader.releaseLock()
        }
      }
      void pump()
    })
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) throw new Error('MCP HTTP 连接已关闭')
    const id = this.nextId++
    const endpoint = this.transport === 'sse' ? await this.ensureSseEndpoint(signal) : this.baseUrl
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.headers,
    }
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params ? { params } : {}),
    })
    const { signal: reqSignal, cleanup } = createTimeoutController(this.timeoutMs, [signal])
    let onReqAbort: (() => void) | undefined
    try {
      const ssePromise =
        this.transport === 'sse'
          ? new Promise<unknown>((resolve, reject) => {
              this.sseWaiters.set(id, { resolve, reject })
              onReqAbort = () => {
                const waiter = this.sseWaiters.get(id)
                if (!waiter) return
                this.sseWaiters.delete(id)
                waiter.reject(new Error('MCP SSE 请求超时或已取消'))
              }
              if (reqSignal.aborted) onReqAbort()
              else reqSignal.addEventListener('abort', onReqAbort, { once: true })
            })
          : null
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body,
        signal: reqSignal,
        redirect: 'manual',
      })
      if (response.status >= 300 && response.status < 400) {
        this.sseWaiters.delete(id)
        throw new Error('出于安全限制，MCP 请求拒绝自动跟随跨站重定向')
      }
      const sid = response.headers.get('mcp-session-id')
      if (sid) this.sessionId = sid
      if (!response.ok) {
        this.sseWaiters.delete(id)
        const detail = (await readResponseTextBounded(response, 4_096).catch(() => '')).slice(
          0,
          240,
        )
        throw new Error(
          `MCP 请求失败（HTTP ${String(response.status)}）：${detail || response.statusText}`,
        )
      }
      if (response.status === 202 && ssePromise) {
        return await ssePromise
      }
      this.sseWaiters.delete(id)
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
      if (contentType.includes('text/event-stream')) {
        return await readStreamableSseResponse(response, id)
      }
      const rawText = await readResponseTextBounded(response, MAX_HTTP_BODY_BYTES)
      return parseJsonRpcEnvelope(JSON.parse(rawText) as unknown)
    } catch (error) {
      this.sseWaiters.delete(id)
      throw error
    } finally {
      if (onReqAbort) reqSignal.removeEventListener('abort', onReqAbort)
      cleanup()
    }
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.closed) return
    const endpoint = this.postEndpoint ?? this.baseUrl
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...this.headers,
    }
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId
    const { signal, cleanup } = createTimeoutController(Math.min(this.timeoutMs, 10_000), [])
    try {
      await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }),
        signal,
        redirect: 'manual',
      }).catch(() => undefined)
    } finally {
      cleanup()
    }
  }

  async close(): Promise<void> {
    this.closed = true
    const reader = this.sseReader
    this.sseReader = null
    this.sseAbort?.abort()
    this.sseAbort = null
    if (reader) {
      await reader.cancel().catch(() => undefined)
    }
    this.postEndpoint = null
    this.rejectAllSseWaiters(new Error('MCP SSE 连接已关闭'))
  }
}
