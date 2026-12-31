/**
 * 超薄本地 `stdio` MCP 服务端桥：由外部 ACP 进程按 `mcpServers` 拉起，将 MCP `tools/list` 与
 * `tools/call` 经本地 Unix Socket / Windows Named Pipe 与会话级受控租约转发至 `@mydsh/cli-bridge`。
 * 运行在独立 Node 子进程（零外部依赖，可安全复制到临时目录以兼容 `runtime.asar`）；不持有任何凭据。
 */
import { createConnection } from 'node:net'
import { StringDecoder } from 'node:string_decoder'

const PROTOCOL_VERSION = '2024-11-05'
const MAX_LINE_BYTES = 16 * 1024 * 1024
const PIPE_RETRY_DELAYS_MS = [20, 40, 80, 120, 160] as const

interface BridgeImagePayload {
  readonly dataBase64: string
  readonly mediaType: string
  readonly filePath: string
}

interface BridgeToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

interface BridgeResponse {
  readonly ok: boolean
  readonly output?: string
  readonly error?: string
  readonly tools?: readonly BridgeToolDescriptor[]
  readonly image?: BridgeImagePayload
}

interface JsonRpcRequest {
  readonly id?: unknown
  readonly method?: unknown
  readonly params?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTransientPipeError(error: unknown): boolean {
  if (process.platform !== 'win32' || !(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return code === 'EBUSY' || code === 'ENOENT' || code === 'EAGAIN'
}

function callBridgeOnce(
  endpoint: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<BridgeResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('MCP 工具请求已取消'))
      return
    }
    const socket = createConnection(endpoint)
    let buffer = ''
    let settled = false
    let connected = false
    const onAbort = (): void => {
      finish(() => reject(new Error('MCP 工具请求已取消')))
    }
    const finish = (action: () => void): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      socket.destroy()
      action()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.setEncoding('utf8')
    socket.once('connect', () => {
      connected = true
      socket.write(`${JSON.stringify(payload)}\n`)
    })
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (
        buffer.length * 3 > MAX_LINE_BYTES &&
        Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES
      ) {
        finish(() => reject(new Error('MyDSH 工具返回超过本地 IPC 上限')))
        return
      }
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const line = buffer.slice(0, newline)
      finish(() => {
        try {
          resolve(JSON.parse(line) as BridgeResponse)
        } catch {
          reject(new Error('无法解析 MyDSH 桥接响应'))
        }
      })
    })
    socket.once('error', error => {
      finish(() => {
        if (!connected && isTransientPipeError(error)) reject(error)
        else reject(new Error(`连接 MyDSH 本地工具桥失败：${error.message}`))
      })
    })
    socket.once('end', () => {
      finish(() => reject(new Error('MyDSH 本地工具桥提前关闭了连接')))
    })
  })
}

async function callBridge(
  endpoint: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<BridgeResponse> {
  for (let attempt = 0; attempt <= PIPE_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Windows 命名管道并发繁忙时需串行指数退避。
      return await callBridgeOnce(endpoint, payload, signal)
    } catch (error) {
      const delay = PIPE_RETRY_DELAYS_MS[attempt]
      if (signal?.aborted || delay === undefined || !isTransientPipeError(error)) throw error
      // oxlint-disable-next-line no-await-in-loop -- 退避等待后重连同一本地管道。
      await new Promise(resolveDelay => setTimeout(resolveDelay, delay))
    }
  }
  throw new Error('MyDSH 本地工具桥管道持续繁忙')
}

function writeJsonRpc(frame: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}

async function handleToolCall(
  endpoint: string,
  lease: string,
  params: unknown,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const name = isRecord(params) && typeof params.name === 'string' ? params.name : ''
  const args = isRecord(params) && isRecord(params.arguments) ? params.arguments : {}
  const response = await callBridge(
    endpoint,
    {
      lease,
      mode: 'mcp-call',
      toolName: name,
      arguments: args,
    },
    signal,
  )
  if (!response.ok) {
    return {
      isError: true,
      content: [{ type: 'text', text: response.error ?? 'MyDSH 工具调用失败' }],
    }
  }
  const content: Record<string, unknown>[] = []
  if (response.output) {
    content.push({ type: 'text', text: response.output })
  }
  if (response.image) {
    content.push({
      type: 'image',
      data: response.image.dataBase64,
      mimeType: response.image.mediaType,
    })
  }
  if (content.length === 0) {
    content.push({ type: 'text', text: '操作已完成' })
  }
  return { content, isError: false }
}

function handleCancelNotification(
  method: string,
  params: unknown,
  inFlightControllers: Map<string, AbortController>,
): void {
  if (method !== 'notifications/cancelled' || !isRecord(params)) return
  const requestId = params.requestId
  if (typeof requestId === 'string' || typeof requestId === 'number') {
    const key = String(requestId)
    const controller = inFlightControllers.get(key)
    inFlightControllers.delete(key)
    controller?.abort()
  }
}

async function dispatchMcpMessage(
  endpoint: string,
  lease: string,
  message: JsonRpcRequest,
  inFlightControllers: Map<string, AbortController>,
): Promise<void> {
  const method = typeof message.method === 'string' ? message.method : ''
  const id = message.id
  if (id === undefined || id === null) {
    handleCancelNotification(method, message.params, inFlightControllers)
    return
  }
  const requestKey = typeof id === 'string' || typeof id === 'number' ? String(id) : ''
  const abortController = new AbortController()
  if (requestKey) inFlightControllers.set(requestKey, abortController)
  try {
    if (method === 'initialize') {
      writeJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'mydsh-tools', version: '0.1.0' },
        },
      })
      return
    }
    if (method === 'ping') {
      writeJsonRpc({ jsonrpc: '2.0', id, result: {} })
      return
    }
    if (method === 'tools/list') {
      const response = await callBridge(
        endpoint,
        { lease, mode: 'mcp-list' },
        abortController.signal,
      )
      if (!response.ok) throw new Error(response.error ?? '无法读取 MyDSH 工具目录')
      writeJsonRpc({ jsonrpc: '2.0', id, result: { tools: response.tools ?? [] } })
      return
    }
    if (method === 'tools/call') {
      const result = await handleToolCall(endpoint, lease, message.params, abortController.signal)
      if (!abortController.signal.aborted) {
        writeJsonRpc({ jsonrpc: '2.0', id, result })
      }
      return
    }
    writeJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `未知 MCP 方法：${method}` },
    })
  } catch (error) {
    if (abortController.signal.aborted) return
    writeJsonRpc({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32000,
        message: error instanceof Error ? error.message : String(error),
      },
    })
  } finally {
    if (requestKey && inFlightControllers.get(requestKey) === abortController) {
      inFlightControllers.delete(requestKey)
    }
  }
}

function failOversizedStdin(): void {
  process.stderr.write('mydsh-acp-mcp-bridge 收到超过上限的标准输入消息，已中止。\n')
  process.exit(1)
}

/** 运行超薄 stdio MCP Bridge 主循环，直到父进程关闭标准输入且在途请求结算完成。 */
export function runMcpBridgeMain(): void {
  const endpoint = process.env.MYDSH_MCP_IPC ?? ''
  const lease = process.env.MYDSH_MCP_LEASE ?? ''
  if (!endpoint || !lease) {
    process.stderr.write('mydsh-acp-mcp-bridge 缺少受控本地 IPC 端点或租约环境变量。\n')
    process.exitCode = 1
    return
  }
  const decoder = new StringDecoder('utf8')
  const inFlightControllers = new Map<string, AbortController>()
  const inFlightTasks = new Set<Promise<void>>()
  let buffer = ''
  process.stdin.on('data', (chunk: Buffer | string) => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let newlineIndex = buffer.indexOf('\n')
    while (newlineIndex >= 0) {
      const rawSlice = buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)
      if (
        rawSlice.length * 3 > MAX_LINE_BYTES &&
        Buffer.byteLength(rawSlice, 'utf8') > MAX_LINE_BYTES
      ) {
        failOversizedStdin()
        return
      }
      const line = rawSlice.trim()
      if (line) {
        try {
          const parsed = JSON.parse(line) as JsonRpcRequest
          if (isRecord(parsed)) {
            const task = dispatchMcpMessage(endpoint, lease, parsed, inFlightControllers).finally(
              () => {
                inFlightTasks.delete(task)
              },
            )
            inFlightTasks.add(task)
          }
        } catch {
          // 忽略格式损坏的输入行。
        }
      }
      newlineIndex = buffer.indexOf('\n')
    }
    if (buffer.length * 3 > MAX_LINE_BYTES && Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
      failOversizedStdin()
    }
  })
  process.stdin.on('end', () => {
    void Promise.allSettled(inFlightTasks).then(() => {
      process.stdout.write('', () => {
        process.exit(0)
      })
    })
  })
}

if (import.meta.main) {
  runMcpBridgeMain()
}
