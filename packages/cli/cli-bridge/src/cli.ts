/**
 * 二级 CLI 客户端入口：在受管 Shell 子进程内运行，通过本地 Unix Domain Socket 或 Windows Named Pipe
 * 向后台 `@mydsh/cli-bridge` 发送参数并输出结果。
 * 不持有任何业务凭据；离线执行顶层或领域帮助时直接回退静态目录说明。
 */
import { createConnection } from 'node:net'
import { parseCliArgv, type ParsedCliCommand } from './argv-parser.ts'
import { renderDomainHelp, renderRootHelp } from './catalog.ts'

/** MCP `tools/list` 返回的单条工具描述结构。 */
export interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

/** 截图类工具返回给本地 MCP Bridge 的内联图片载荷与落盘路径。 */
export interface CliBridgeImagePayload {
  readonly dataBase64: string
  readonly mediaType: string
  readonly filePath: string
}

/** CLI 或本地 MCP Bridge 发送给后台桥服务端的单次 JSON-line 请求。 */
export interface CliBridgeRequest {
  readonly lease: string
  readonly mode?: 'argv' | 'mcp-list' | 'mcp-call'
  readonly argv?: readonly string[]
  readonly stdin?: string
  readonly toolName?: string
  readonly arguments?: Record<string, unknown>
}

/** 后台桥服务端返回给 CLI 或 MCP Bridge 客户端的单次响应载荷。 */
export interface CliBridgeResponse {
  readonly ok: boolean
  readonly output?: string
  readonly error?: string
  readonly tools?: readonly McpToolDescriptor[]
  readonly image?: CliBridgeImagePayload
}

const IPC_ENV_KEY = 'DSH_MYDSH_IPC'
const LEASE_ENV_KEY = 'DSH_MYDSH_LEASE'
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024
const WINDOWS_PIPE_RETRY_DELAYS_MS = [20, 40, 80, 120, 160] as const

function isTransientWindowsPipeError(error: unknown): boolean {
  if (process.platform !== 'win32' || !(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return code === 'EBUSY' || code === 'ENOENT' || code === 'EAGAIN'
}

async function readStdinWhenRequested(parsed: ParsedCliCommand): Promise<string> {
  if (parsed.kind !== 'invoke') return ''
  if (!parsed.jsonFromStdin && parsed.stdinField === undefined) return ''
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function exchangeSingleIpcFrame(
  endpoint: string,
  request: CliBridgeRequest,
): Promise<CliBridgeResponse> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint)
    let received = ''
    let settled = false
    let connected = false

    const complete = (action: () => void): void => {
      if (settled) return
      settled = true
      socket.destroy()
      action()
    }

    socket.setEncoding('utf8')
    socket.once('connect', () => {
      connected = true
      socket.write(`${JSON.stringify(request)}\n`)
    })
    socket.on('data', (chunk: string) => {
      received += chunk
      if (Buffer.byteLength(received, 'utf8') > MAX_RESPONSE_BYTES) {
        complete(() => reject(new Error('二级工具返回内容超过本地 IPC 大小上限')))
        return
      }
      const lineBreak = received.indexOf('\n')
      if (lineBreak < 0) return
      const frame = received.slice(0, lineBreak)
      complete(() => {
        try {
          resolve(JSON.parse(frame) as CliBridgeResponse)
        } catch {
          reject(new Error('无法解析后台 CLI 桥响应'))
        }
      })
    })
    socket.once('error', error => {
      complete(() => {
        if (!connected && isTransientWindowsPipeError(error)) {
          reject(error)
          return
        }
        reject(new Error(`连接 MyDSH 后台 CLI 桥失败：${error.message}`))
      })
    })
    socket.once('end', () => {
      complete(() => reject(new Error('MyDSH 后台 CLI 桥提前关闭了连接')))
    })
  })
}

async function sendBridgeRequest(
  endpoint: string,
  request: CliBridgeRequest,
): Promise<CliBridgeResponse> {
  for (let attempt = 0; attempt <= WINDOWS_PIPE_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Windows 命名管道并发繁忙时必须按退避序列串行重连。
      return await exchangeSingleIpcFrame(endpoint, request)
    } catch (error) {
      const delay = WINDOWS_PIPE_RETRY_DELAYS_MS[attempt]
      if (delay === undefined || !isTransientWindowsPipeError(error)) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.startsWith('连接 MyDSH 后台 CLI 桥失败：')) throw error
        throw new Error(`连接 MyDSH 后台 CLI 桥失败：${message}`, { cause: error })
      }
      // oxlint-disable-next-line no-await-in-loop -- 等待短退避后再发起下一次连接尝试。
      await new Promise(done => setTimeout(done, delay))
    }
  }
  throw new Error('连接 MyDSH 后台 CLI 桥失败：命名管道持续繁忙')
}

function resolveOfflineHelpText(parsed: ParsedCliCommand): string | undefined {
  if (parsed.kind !== 'help') return undefined
  if (!parsed.domain && !parsed.toolName) return renderRootHelp()
  if (parsed.domain && !parsed.action) return renderDomainHelp(parsed.domain)
  return undefined
}

/**
 * 执行 CLI 客户端主流程并返回标准退出码。
 * 返回值：`0` 表示执行成功或离线帮助输出完成；`1` 表示租约缺失、IPC 失败或工具错误；`2` 表示命令行参数语法错误。
 */
export async function runCliMain(argv = process.argv.slice(2)): Promise<number> {
  let parsed: ParsedCliCommand
  try {
    parsed = parseCliArgv(argv)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }

  const endpoint = process.env[IPC_ENV_KEY]
  const lease = process.env[LEASE_ENV_KEY]
  const offlineHelp = resolveOfflineHelpText(parsed)
  if ((!endpoint || !lease) && offlineHelp !== undefined) {
    process.stdout.write(`${offlineHelp}\n`)
    return 0
  }
  if (!endpoint || !lease) {
    process.stderr.write(
      'mydsh 命令只能在 MyDSH 会话的受管 Shell 工具内运行（缺少活动会话 IPC 租约）。\n',
    )
    return 1
  }

  try {
    const stdin = await readStdinWhenRequested(parsed)
    const response = await sendBridgeRequest(endpoint, { lease, argv, stdin })
    if (!response.ok) {
      process.stderr.write(`${response.error ?? '二级工具调用失败'}\n`)
      return 1
    }
    if (response.output) {
      const terminated = response.output.endsWith('\n') ? response.output : `${response.output}\n`
      process.stdout.write(terminated)
    }
    return 0
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

if (import.meta.main) {
  const exitCode = await runCliMain()
  process.exitCode = exitCode
}
