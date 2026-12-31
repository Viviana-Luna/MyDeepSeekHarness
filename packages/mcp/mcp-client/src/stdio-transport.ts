/**
 * 原生 MCP `stdio` JSON-RPC 2.0 客户端传输层：通过受管子进程标准输入输出通信，绝不监听任何本地端口。
 * 启动前剥离 MyDSH/DSH 内部环境变量，监听全部管道错误防止拖垮后台进程，支持 Windows `.cmd`/`.bat`
 * 安全包装与跨平台进程树回收。
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

/** 单条 MCP JSON-RPC 客户端传输最小契约。 */
export interface McpJsonRpcTransport {
  request(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>
  notify(method: string, params?: Record<string, unknown>): Promise<void>
  close(): Promise<void>
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanupAbort: () => void
}

const DEFAULT_RPC_TIMEOUT_MS = 30_000
const MAX_STDERR_CHARS = 2_000
const MAX_STDOUT_BUFFER_CHARS = 32 * 1024 * 1024
const INTERNAL_ENV_PREFIXES = ['MYDSH_', 'DSH_', 'ELECTRON_RUN_AS_NODE']
const WIN_CMD_UNSAFE_PATTERN = /[&|<>^%!\r\n"]/u

/** `stdio` 传输启动参数。 */
export interface StdioMcpTransportOptions {
  readonly command: string
  readonly args?: readonly string[] | undefined
  readonly cwd?: string | undefined
  readonly env?: Readonly<Record<string, string>> | undefined
  readonly timeoutMs?: number | undefined
  readonly onUnexpectedExit?: ((error: Error) => void) | undefined
}

function buildSanitizedEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (INTERNAL_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))) continue
    env[key] = value
  }
  if (extra) {
    for (const [key, value] of Object.entries(extra)) env[key] = value
  }
  return env
}

function buildWinBatchArgs(command: string, args: readonly string[]): string[] {
  for (const part of [command, ...args]) {
    if (part.includes('\0') || WIN_CMD_UNSAFE_PATTERN.test(part)) {
      throw new Error('Windows 批处理 MCP 启动命令或参数包含不安全的元字符，请移除特殊符号')
    }
  }
  const line = [command, ...args].map(part => `"${part}"`).join(' ')
  return ['/d', '/s', '/c', `"${line}"`]
}

function buildSpawnCommand(options: StdioMcpTransportOptions): {
  readonly command: string
  readonly args: string[]
  readonly env: NodeJS.ProcessEnv
  readonly verbatimArgs: boolean
} {
  const baseEnv = buildSanitizedEnv(options.env)
  const trimmed = options.command.trim()
  const rawArgs = [...(options.args ?? [])]
  if (trimmed === 'node' && process.env.MYDSH_NODE_EXECUTABLE) {
    baseEnv.ELECTRON_RUN_AS_NODE = '1'
    return {
      command: process.env.MYDSH_NODE_EXECUTABLE,
      args: rawArgs,
      env: baseEnv,
      verbatimArgs: false,
    }
  }
  const lower = trimmed.toLowerCase()
  const isWinBatch =
    process.platform === 'win32' &&
    (/\.(?:cmd|bat)$/iu.test(lower) || lower === 'npx' || lower === 'npm' || lower === 'pnpm')
  if (isWinBatch) {
    return {
      command: process.env.ComSpec ?? 'cmd.exe',
      args: buildWinBatchArgs(trimmed, rawArgs),
      env: baseEnv,
      verbatimArgs: true,
    }
  }
  return {
    command: trimmed,
    args: rawArgs,
    env: baseEnv,
    verbatimArgs: false,
  }
}

function killProcessTree(pid: number | undefined, force: boolean): Promise<void> {
  if (pid === undefined || pid <= 0) return Promise.resolve()
  if (process.platform === 'win32') {
    return new Promise(resolve => {
      execFile(
        'taskkill',
        ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])],
        { windowsHide: true, timeout: 5_000 },
        () => resolve(),
      )
    })
  }
  try {
    process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM')
  } catch {
    try {
      process.kill(pid, force ? 'SIGKILL' : 'SIGTERM')
    } catch {
      // 进程可能已退出。
    }
  }
  return Promise.resolve()
}

/** 基于受管子进程 `stdin/stdout` 的 MCP JSON-RPC 2.0 传输实现。 */
export class StdioMcpTransport implements McpJsonRpcTransport {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, PendingRequest>()
  private readonly decoder = new StringDecoder('utf8')
  private readonly timeoutMs: number
  private readonly onUnexpectedExit?: ((error: Error) => void) | undefined
  private buffer = ''
  private stderrTail = ''
  private nextId = 1
  private closed = false
  private intentionallyClosing = false
  private closingPromise: Promise<void> | null = null

  constructor(options: StdioMcpTransportOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
    this.onUnexpectedExit = options.onUnexpectedExit
    const spec = buildSpawnCommand(options)
    this.child = spawn(spec.command, spec.args, {
      cwd: options.cwd || process.cwd(),
      env: spec.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      ...(spec.verbatimArgs ? { windowsVerbatimArguments: true } : {}),
    })
    // 捕获 stdin/stdout/stderr 异步管道错误（如 EPIPE），避免子进程先退出时击垮后台 utilityProcess。
    this.child.stdin.on('error', error => {
      if (!this.closed) this.failAll(new Error(`MCP 标准输入管道异常：${error.message}`))
    })
    this.child.stdout.on('error', error => {
      if (!this.closed) this.failAll(new Error(`MCP 标准输出管道异常：${error.message}`))
    })
    this.child.stderr.on('error', () => undefined)
    this.child.stdout.on('data', (chunk: Buffer) => this.handleStdout(chunk))
    this.child.stdout.on('end', () => {
      if (!this.closed) this.failAll(new Error('MCP 子进程标准输出已关闭'))
    })
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS)
    })
    this.child.once('error', error => {
      this.failAll(new Error(`启动 MCP 进程失败：${error.message}`))
    })
    this.child.once('exit', (code, signal) => {
      const detail = this.stderrTail.trim()
      const suffix = detail ? `（${detail.slice(0, 240)}）` : ''
      const exitError = new Error(
        `MCP 子进程已退出（code=${String(code ?? signal ?? 'unknown')}）${suffix}`,
      )
      this.failAll(exitError)
      if (!this.intentionallyClosing) {
        this.onUnexpectedExit?.(exitError)
      }
    })
  }

  private handleStdout(chunk: Buffer): void {
    this.buffer += this.decoder.write(chunk)
    if (this.buffer.length > MAX_STDOUT_BUFFER_CHARS) {
      this.buffer = ''
      this.failAll(new Error('MCP 子进程单行输出超过 32 MiB 安全上限'))
      void this.close().catch(() => undefined)
      return
    }
    let start = 0
    let newlineIndex = this.buffer.indexOf('\n', start)
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(start, newlineIndex).trim()
      start = newlineIndex + 1
      if (line.startsWith('{')) this.handleMessageLine(line)
      newlineIndex = this.buffer.indexOf('\n', start)
    }
    if (start > 0) this.buffer = this.buffer.slice(start)
  }

  private handleMessageLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line) as unknown
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const message = parsed as Record<string, unknown>
    // 忽略服务端主动发起的请求/通知，防止服务端自增 id 与客户端挂起请求 id 碰撞劫持结果。
    if (typeof message.method === 'string') return
    if (!Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error')) return
    if (typeof message.id !== 'number' || !Number.isSafeInteger(message.id)) return
    const waiter = this.pending.get(message.id)
    if (!waiter) return
    this.pending.delete(message.id)
    clearTimeout(waiter.timer)
    waiter.cleanupAbort()
    if (message.error && typeof message.error === 'object') {
      const errObj = message.error as { message?: unknown }
      waiter.reject(new Error(typeof errObj.message === 'string' ? errObj.message : 'MCP 调用失败'))
      return
    }
    waiter.resolve(message.result)
  }

  private failAll(error: Error): void {
    this.closed = true
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id)
      clearTimeout(waiter.timer)
      waiter.cleanupAbort()
      waiter.reject(error)
    }
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('MCP stdio 连接已关闭'))
    if (signal?.aborted) return Promise.reject(new Error('MCP 请求已取消'))
    const id = this.nextId++
    const frame = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params ? { params } : {}),
    })
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        clearTimeout(entry.timer)
        reject(new Error('MCP 请求已取消'))
      }
      const timer = setTimeout(() => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        entry.cleanupAbort()
        reject(new Error(`MCP 请求「${method}」超时`))
      }, this.timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        cleanupAbort: () => signal?.removeEventListener('abort', onAbort),
      })
      try {
        this.child.stdin.write(`${frame}\n`, error => {
          if (!error) return
          const entry = this.pending.get(id)
          if (!entry) return
          this.pending.delete(id)
          clearTimeout(entry.timer)
          entry.cleanupAbort()
          reject(new Error(`写入 MCP 子进程失败：${error.message}`))
        })
      } catch (error) {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        clearTimeout(entry.timer)
        entry.cleanupAbort()
        reject(
          new Error(
            `写入 MCP 子进程失败：${error instanceof Error ? error.message : String(error)}`,
          ),
        )
      }
    })
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.closed) return
    const frame = JSON.stringify({
      jsonrpc: '2.0',
      method,
      ...(params ? { params } : {}),
    })
    try {
      this.child.stdin.write(`${frame}\n`, () => undefined)
    } catch {
      // 忽略已退出子进程的写入异常。
    }
  }

  close(): Promise<void> {
    if (this.closingPromise) return this.closingPromise
    this.intentionallyClosing = true
    this.failAll(new Error('MCP 连接已关闭'))
    this.closingPromise = (async () => {
      try {
        this.child.stdin.end()
      } catch {
        // 忽略已关闭管道异常。
      }
      if (this.child.exitCode !== null || this.child.signalCode !== null) return
      await killProcessTree(this.child.pid, false)
      if (this.child.exitCode !== null || this.child.signalCode !== null) return
      await new Promise<void>(resolve => {
        const killer = setTimeout(() => {
          if (this.child.exitCode === null && this.child.signalCode === null) {
            void killProcessTree(this.child.pid, true).finally(() => resolve())
          } else {
            resolve()
          }
        }, 1500)
        this.child.once('exit', () => {
          clearTimeout(killer)
          resolve()
        })
      })
    })()
    return this.closingPromise
  }
}
