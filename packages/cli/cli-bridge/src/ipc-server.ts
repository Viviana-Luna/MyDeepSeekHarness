/**
 * 二级 CLI 桥隔离工具注册表与本地 JSON-line IPC 服务端封装：
 * 持有独立的工具定义/守卫表与 `net.Server` 监听及连接集合，并在 `close()` 时销毁全部活动套接字。
 * 运行在后台 Runtime，仅绑定本地 Unix Domain Socket 或经 ACL 加固的 Windows Named Pipe。
 */
import { createServer, type Server, type Socket } from 'node:net'
import type { ToolDefinition, ToolGuard } from '@deepseek-ai/dsh-tools'
import type { CliToolSchema } from './catalog.ts'
import type { CliBridgeRequest, CliBridgeResponse } from './cli.ts'
import type { McpToolRegistryView } from './mcp-dispatch.ts'
import { hardenWindowsNamedPipe } from './windows-pipe-acl.ts'

/** 单条本地 IPC 请求体积上限（4 MiB），防止恶意或异常管道输入耗尽后台内存。 */
const MAX_IPC_REQUEST_BYTES = 4 * 1024 * 1024

/** 已启动的本地 CLI IPC 服务端句柄，负责统一关闭监听与断开在途连接。 */
export interface CliIpcServerHandle {
  close(): Promise<void>
}

/** 独立于一级模型工具表的隔离工具注册表，仅供二级 CLI 与受控 MCP Bridge 消费。 */
export class IsolatedCliToolRegistry implements McpToolRegistryView {
  private readonly definitions = new Map<string, ToolDefinition>()
  private readonly guards = new Set<ToolGuard>()

  /** 注册一个隔离工具并返回幂等卸载函数。 */
  register(definition: ToolDefinition): () => void {
    this.definitions.set(definition.name, definition)
    return () => {
      if (this.definitions.get(definition.name) === definition) {
        this.definitions.delete(definition.name)
      }
    }
  }

  /** 注册隔离域工具执行守卫并返回注销函数。 */
  guard(fn: ToolGuard): () => void {
    this.guards.add(fn)
    return () => {
      this.guards.delete(fn)
    }
  }

  /** 按工具名称查询已注册的隔离工具定义。 */
  get(toolName: string): ToolDefinition | undefined {
    return this.definitions.get(toolName)
  }

  /** 导出当前隔离注册表中全部工具的深拷贝 Schema 快照。 */
  schemas(): CliToolSchema[] {
    return [...this.definitions.values()].map(item => ({
      name: item.name,
      description: item.description,
      parameters: structuredClone(item.parameters),
    }))
  }

  /** 依次运行已注册守卫，若任一守卫拒绝则返回中文拒绝原因。 */
  checkGuards(execution: Parameters<ToolGuard>[0]): string | undefined {
    for (const guardFn of this.guards) {
      const verdict = guardFn(execution)
      if (verdict !== undefined) {
        return typeof verdict === 'string' ? verdict : verdict.reason
      }
    }
    return undefined
  }
}

function wireSingleConnection(
  socket: Socket,
  sockets: Set<Socket>,
  onRequest: (request: CliBridgeRequest, signal: AbortSignal) => Promise<CliBridgeResponse>,
): void {
  sockets.add(socket)
  const abortController = new AbortController()
  let received = ''
  let dispatched = false

  socket.setEncoding('utf8')
  // 捕获客户端提前复位（ECONNRESET/EPIPE）引发的 socket error，避免未监听错误拖垮后台进程。
  socket.on('error', () => {
    sockets.delete(socket)
    abortController.abort(new Error('CLI 客户端连接异常'))
    if (!socket.destroyed) socket.destroy()
  })
  socket.once('close', () => {
    sockets.delete(socket)
    abortController.abort(new Error('CLI 客户端连接已断开'))
  })
  socket.on('data', (chunk: string) => {
    if (dispatched) return
    received += chunk
    if (Buffer.byteLength(received, 'utf8') > MAX_IPC_REQUEST_BYTES) {
      dispatched = true
      socket.end(`${JSON.stringify({ ok: false, error: 'CLI 请求体积超过 4MiB 上限' })}\n`)
      return
    }
    const lineBreak = received.indexOf('\n')
    if (lineBreak < 0) return
    dispatched = true
    const rawLine = received.slice(0, lineBreak)
    void handleFramedRequest(socket, rawLine, abortController.signal, onRequest)
  })
}

async function handleFramedRequest(
  socket: Socket,
  rawLine: string,
  signal: AbortSignal,
  onRequest: (request: CliBridgeRequest, signal: AbortSignal) => Promise<CliBridgeResponse>,
): Promise<void> {
  let response: CliBridgeResponse
  try {
    const parsed = JSON.parse(rawLine) as CliBridgeRequest
    response = await onRequest(parsed, signal)
  } catch (error) {
    response = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  if (!socket.destroyed && socket.writable) {
    socket.end(`${JSON.stringify(response)}\n`)
  }
}

async function listenOnEndpoint(server: Server, endpoint: string): Promise<void> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(endpoint, () => {
      server.off('error', rejectListen)
      // 监听成功后挂载兜底 error 监听，防止后续运行期管道异常产生未捕获事件。
      server.on('error', () => undefined)
      resolveListen()
    })
  })
}

/**
 * 启动本地 CLI / MCP JSON-line IPC 服务端，并在 Windows 上立即施加受保护管道 ACL。
 * 调用方必须在停用时调用返回句柄的 `close()` 销毁连接并释放监听句柄。
 * @throws 监听失败或 Windows 管道安全描述符加固失败时关闭服务端并抛出错误。
 */
export async function startCliIpcServer(
  endpoint: string,
  onRequest: (request: CliBridgeRequest, signal: AbortSignal) => Promise<CliBridgeResponse>,
): Promise<CliIpcServerHandle> {
  const server = createServer()
  const sockets = new Set<Socket>()
  server.on('connection', socket => {
    wireSingleConnection(socket, sockets, onRequest)
  })

  try {
    await listenOnEndpoint(server, endpoint)
    hardenWindowsNamedPipe(endpoint)
  } catch (error) {
    for (const socket of sockets) socket.destroy()
    server.close()
    throw error
  }

  return {
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolveClose => {
        server.close(() => resolveClose())
      })
    },
  }
}
