/**
 * ACP 客户端托管终端宿主：实现标准 Agent Client Protocol 的 5 个终端反向 RPC
 * （`terminal/create`、`terminal/output`、`terminal/wait_for_exit`、`terminal/kill`、`terminal/release`）。
 * 运行在后台 Runtime；每个会话持有独立实例，维护 256 KiB 实时分块输出环、进程树终止与桌面非消费观测接口，
 * 会话关闭调用 `dispose()` 时强制终止全部运行中子进程树并清空缓存。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type {
  AcpKillTerminalRequest,
  AcpReadTerminalOutputRequest,
  AcpTerminalOutputChunk,
  AcpTerminalOutputRead,
  AcpTerminalStatus,
  AcpTerminalSummary,
} from '../types.d.ts'
import { buildSanitizedChildEnv } from './process-runner.ts'

/** 校验桌面端托管终端增量输出读取请求并返回规范化参数。 */
export function assertAcpTerminalOutputRequest(
  request: AcpReadTerminalOutputRequest,
): AcpReadTerminalOutputRequest {
  if (!request || typeof request !== 'object') throw new Error('ACP 终端输出读取参数必须是对象')
  if (!Number.isSafeInteger(request.from) || request.from < 0) {
    throw new Error('ACP 终端输出偏移无效')
  }
  return request
}

/** 校验桌面端托管终端终止请求并返回规范化参数。 */
export function assertAcpKillTerminalRequest(
  request: AcpKillTerminalRequest,
): AcpKillTerminalRequest {
  if (!request || typeof request !== 'object') throw new Error('ACP 终端终止参数必须是对象')
  return request
}

/** ACP 协议标准的 5 个客户端托管终端反向 RPC 方法集合。 */
export const ACP_TERMINAL_METHODS: ReadonlySet<string> = new Set([
  'terminal/create',
  'terminal/output',
  'terminal/wait_for_exit',
  'terminal/kill',
  'terminal/release',
])

const MAX_TRACKED_TERMINALS = 48
const MAX_RUNNING_TERMINALS = 12
const MAX_RING_BYTES = 256 * 1024
const OUTPUT_NOTIFY_COALESCE_MS = 50
const FORCE_KILL_DELAY_MS = 1_500
const SHELL_SYNTAX_PATTERN = /[|&;<>()$`\\"'\n]/u

interface StoredChunk {
  readonly at: number
  readonly byteLength: number
  readonly text: string
  readonly channel: 'stdout' | 'stderr'
}

interface ManagedAcpTerminal {
  readonly terminalId: string
  readonly command: string
  readonly cwd: string
  readonly outputByteLimit: number
  readonly startedAt: number
  child: ChildProcess | null
  status: AcpTerminalStatus
  exitCode: number | null
  signal: string | null
  finishedAt: number | undefined
  released: boolean
  userKilled: boolean
  chunks: StoredChunk[]
  retainedBytes: number
  totalBytes: number
  truncated: boolean
  readonly exitWaiters: Set<() => void>
  notifyTimer: ReturnType<typeof setTimeout> | undefined
  killTimer: ReturnType<typeof setTimeout> | undefined
}

/** 构造会话级托管终端宿主所需的目录解析与事件通知回调。 */
export interface AcpTerminalHostOptions {
  readonly getDefaultCwd: () => string
  readonly onStateChanged: (summary: AcpTerminalSummary) => void
  readonly onOutputChanged: (terminalId: string, total: number) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOptionalString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return null
}

function parseArgsList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is string => typeof item === 'string')
}

function parseEnvOverrides(raw: unknown): Record<string, string> {
  const overrides: Record<string, string> = {}
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isRecord(entry)) continue
      if (typeof entry.name !== 'string' || typeof entry.value !== 'string') continue
      const key = entry.name.trim()
      if (key === '' || key.includes('=') || key.includes('\0')) continue
      overrides[key] = entry.value
    }
    return overrides
  }
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (key === '' || key.includes('=') || key.includes('\0') || typeof value !== 'string') {
        continue
      }
      overrides[key] = value
    }
  }
  return overrides
}

function formatDisplayCommand(command: string, args: readonly string[]): string {
  if (args.length === 0) return command
  const formattedArgs = args.map(arg => (/[\s"'$`\\]/u.test(arg) ? JSON.stringify(arg) : arg))
  return `${command} ${formattedArgs.join(' ')}`
}

function shouldSpawnViaShell(command: string, args: readonly string[]): boolean {
  if (args.length > 0) return false
  if (SHELL_SYNTAX_PATTERN.test(command)) return true
  if (/\s/u.test(command) && !existsSync(command)) return true
  return false
}

function truncateTailUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 }
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return { text, truncated: false }
  let start = buffer.length - maxBytes
  // 跳过被截断的 UTF-8 续字节（10xxxxxx），保证返回合法字符串不出现乱码替换符。
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1
  return { text: buffer.subarray(start).toString('utf8'), truncated: true }
}

function terminateChildTree(child: ChildProcess | null, force: boolean): void {
  if (child === null || child.pid === undefined || child.killed) return
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.unref()
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程已退出时忽略异常。
      }
    }
    return
  }
  const sig = force ? 'SIGKILL' : 'SIGTERM'
  try {
    process.kill(-child.pid, sig)
  } catch {
    try {
      child.kill(sig)
    } catch {
      // 进程已退出时忽略异常。
    }
  }
}

function toSummary(entry: ManagedAcpTerminal): AcpTerminalSummary {
  return {
    terminalId: entry.terminalId,
    command: entry.command,
    cwd: entry.cwd,
    status: entry.status,
    ...(entry.exitCode === null ? {} : { exitCode: entry.exitCode }),
    ...(entry.signal === null ? {} : { signal: entry.signal }),
    startedAt: entry.startedAt,
    ...(entry.finishedAt === undefined ? {} : { finishedAt: entry.finishedAt }),
    outputTotal: entry.totalBytes,
  }
}

/** 单个 ACP 会话拥有的客户端托管终端池，承接协议反向 RPC 与桌面实时观察。 */
export class AcpTerminalHost {
  private readonly terminals = new Map<string, ManagedAcpTerminal>()
  private readonly options: AcpTerminalHostOptions
  private disposed = false

  constructor(options: AcpTerminalHostOptions) {
    this.options = options
  }

  /** 按方法名分发 ACP 标准 `terminal/*` 反向 RPC 请求。 */
  async handleRequest(
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.disposed) throw new Error('ACP 会话已关闭，终端宿主不可用')
    if (method === 'terminal/create') return this.create(params)
    if (method === 'terminal/output') return this.output(params)
    if (method === 'terminal/wait_for_exit') return this.waitForExit(params, signal)
    if (method === 'terminal/kill') return this.kill(params)
    if (method === 'terminal/release') return this.release(params)
    const error = new Error(`不支持的 ACP 终端方法：${method}`) as Error & { code?: number }
    error.code = -32601
    throw error
  }

  /** 返回当前会话已记录的全部托管终端摘要（按启动时间倒序）。 */
  listTerminals(): AcpTerminalSummary[] {
    return [...this.terminals.values()]
      .map(toSummary)
      .toSorted((left, right) => right.startedAt - left.startedAt)
  }

  /** 按绝对字节偏移非消费式读取指定托管终端的输出分块，供桌面只读观察标签增量渲染。 */
  readOutput(terminalId: string, fromOffset: number): AcpTerminalOutputRead {
    const entry = this.terminals.get(terminalId)
    if (!entry) return { chunks: [], next: fromOffset, lossy: false }
    const earliest = entry.chunks[0]?.at ?? entry.totalBytes
    const lossy = fromOffset < earliest && entry.truncated
    const chunks: AcpTerminalOutputChunk[] = []
    for (let index = 0; index < entry.chunks.length; index += 1) {
      const stored = entry.chunks[index]!
      const endOffset = stored.at + stored.byteLength
      if (endOffset <= fromOffset) continue
      chunks.push({
        at: stored.at,
        text: stored.text,
        channel: stored.channel,
        ...(index === 0 && lossy ? { gapBefore: true } : {}),
      })
    }
    return {
      chunks,
      next: entry.totalBytes,
      lossy,
    }
  }

  /** 由用户在桌面界面二次确认后精准终止单个运行中的 ACP 托管终端。 */
  killFromUser(terminalId: string): boolean {
    const entry = this.terminals.get(terminalId)
    if (!entry || (entry.status !== 'running' && entry.status !== 'stopping')) return false
    entry.userKilled = true
    this.stopEntry(entry)
    return true
  }

  /** 关闭会话时终止所有仍运行的托管终端并释放计时器与输出缓存。 */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.terminals.values()) {
      if (entry.notifyTimer !== undefined) {
        clearTimeout(entry.notifyTimer)
        entry.notifyTimer = undefined
      }
      if (entry.killTimer !== undefined) {
        clearTimeout(entry.killTimer)
        entry.killTimer = undefined
      }
      if (entry.status === 'running' || entry.status === 'stopping') {
        terminateChildTree(entry.child, true)
        entry.status = 'killed'
        entry.finishedAt = Date.now()
      }
      this.resolveWaiters(entry)
    }
    this.terminals.clear()
  }

  private create(params: unknown): Record<string, unknown> {
    if (!isRecord(params)) throw new Error('terminal/create 参数必须是对象')
    const rawCommand = readOptionalString(params, 'command')
    if (!rawCommand) throw new Error('terminal/create 缺少有效的 command')
    const activeCount = [...this.terminals.values()].filter(
      item => item.status === 'running' || item.status === 'stopping',
    ).length
    if (activeCount >= MAX_RUNNING_TERMINALS) {
      throw new Error(`当前 ACP 会话同时运行的终端数已达上限（${String(MAX_RUNNING_TERMINALS)}）`)
    }
    const args = parseArgsList(params.args)
    const cwd = readOptionalString(params, 'cwd') ?? this.options.getDefaultCwd()
    const rawLimit = params.outputByteLimit ?? params.output_byte_limit
    const outputByteLimit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(MAX_RING_BYTES, Math.floor(rawLimit))
        : MAX_RING_BYTES
    const env = {
      ...buildSanitizedChildEnv(),
      ...parseEnvOverrides(params.env),
    }
    const terminalId = `acp-term-${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const useShell = shouldSpawnViaShell(rawCommand, args)
    const child = spawn(rawCommand, args, {
      cwd,
      env,
      shell: useShell,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    const entry: ManagedAcpTerminal = {
      terminalId,
      command: formatDisplayCommand(rawCommand, args),
      cwd,
      outputByteLimit,
      startedAt: Date.now(),
      child,
      status: 'running',
      exitCode: null,
      signal: null,
      finishedAt: undefined,
      released: false,
      userKilled: false,
      chunks: [],
      retainedBytes: 0,
      totalBytes: 0,
      truncated: false,
      exitWaiters: new Set(),
      notifyTimer: undefined,
      killTimer: undefined,
    }
    this.evictOldestIfNeeded()
    this.terminals.set(terminalId, entry)
    this.attachChildEvents(entry, child)
    this.options.onStateChanged(toSummary(entry))
    return { terminalId }
  }

  private output(params: unknown): Record<string, unknown> {
    const entry = this.requireTerminal(params)
    const joined = entry.chunks.map(chunk => chunk.text).join('')
    const clipped = truncateTailUtf8(joined, entry.outputByteLimit)
    const exitStatus =
      entry.status === 'running' || entry.status === 'stopping'
        ? undefined
        : {
            exitCode: entry.exitCode,
            signal: entry.signal,
          }
    return {
      output: clipped.text,
      truncated: entry.truncated || clipped.truncated,
      ...(exitStatus === undefined ? {} : { exitStatus }),
    }
  }

  private waitForExit(params: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    const entry = this.requireTerminal(params)
    if (entry.status !== 'running' && entry.status !== 'stopping') {
      return Promise.resolve({ exitCode: entry.exitCode, signal: entry.signal })
    }
    if (signal.aborted) return Promise.reject(new Error('terminal/wait_for_exit 已取消'))
    return new Promise((resolve, reject) => {
      let settled = false
      const onDone = (): void => {
        if (settled) return
        settled = true
        entry.exitWaiters.delete(onDone)
        signal.removeEventListener('abort', onAbort)
        resolve({ exitCode: entry.exitCode, signal: entry.signal })
      }
      const onAbort = (): void => {
        if (settled) return
        settled = true
        entry.exitWaiters.delete(onDone)
        reject(new Error('terminal/wait_for_exit 已取消'))
      }
      entry.exitWaiters.add(onDone)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private kill(params: unknown): Record<string, unknown> {
    const entry = this.requireTerminal(params)
    this.stopEntry(entry)
    return {}
  }

  private release(params: unknown): Record<string, unknown> {
    const entry = this.requireTerminal(params)
    entry.released = true
    if (entry.status === 'running' || entry.status === 'stopping') {
      this.stopEntry(entry)
    }
    return {}
  }

  private requireTerminal(params: unknown): ManagedAcpTerminal {
    const record = isRecord(params) ? params : {}
    const terminalId = readOptionalString(record, 'terminalId', 'terminal_id')
    if (!terminalId) throw new Error('ACP 终端请求缺少 terminalId')
    const entry = this.terminals.get(terminalId)
    if (!entry) throw new Error(`ACP 托管终端不存在：${terminalId}`)
    return entry
  }

  private attachChildEvents(entry: ManagedAcpTerminal, child: ChildProcess): void {
    child.stdout?.on('data', (chunk: Buffer | string) => {
      this.appendChunk(entry, typeof chunk === 'string' ? chunk : chunk.toString('utf8'), 'stdout')
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      this.appendChunk(entry, typeof chunk === 'string' ? chunk : chunk.toString('utf8'), 'stderr')
    })
    child.once('error', error => {
      this.appendChunk(entry, `\n[启动命令失败] ${error.message}\n`, 'stderr')
      this.settleEntry(entry, null, null, 'failed')
    })
    child.once('close', (code, sig) => {
      let status: AcpTerminalStatus = 'completed'
      if (entry.userKilled || entry.status === 'stopping' || sig !== null) status = 'killed'
      else if (typeof code === 'number' && code !== 0) status = 'failed'
      this.settleEntry(entry, code, sig, status)
    })
  }

  private appendChunk(entry: ManagedAcpTerminal, text: string, channel: 'stdout' | 'stderr'): void {
    if (this.disposed || text.length === 0) return
    const byteLength = Buffer.byteLength(text, 'utf8')
    const at = entry.totalBytes
    entry.totalBytes += byteLength
    entry.chunks.push({ at, byteLength, text, channel })
    entry.retainedBytes += byteLength
    while (entry.retainedBytes > MAX_RING_BYTES && entry.chunks.length > 1) {
      const removed = entry.chunks.shift()!
      entry.retainedBytes -= removed.byteLength
      entry.truncated = true
    }
    this.scheduleOutputNotify(entry)
  }

  private scheduleOutputNotify(entry: ManagedAcpTerminal): void {
    if (entry.notifyTimer !== undefined) return
    entry.notifyTimer = setTimeout(() => {
      entry.notifyTimer = undefined
      if (!this.disposed) this.options.onOutputChanged(entry.terminalId, entry.totalBytes)
    }, OUTPUT_NOTIFY_COALESCE_MS)
    entry.notifyTimer.unref?.()
  }

  private stopEntry(entry: ManagedAcpTerminal): void {
    if (entry.status !== 'running' && entry.status !== 'stopping') return
    entry.status = 'stopping'
    this.options.onStateChanged(toSummary(entry))
    terminateChildTree(entry.child, false)
    if (entry.killTimer === undefined) {
      entry.killTimer = setTimeout(() => {
        entry.killTimer = undefined
        if (entry.status === 'stopping') terminateChildTree(entry.child, true)
      }, FORCE_KILL_DELAY_MS)
      entry.killTimer.unref?.()
    }
  }

  private settleEntry(
    entry: ManagedAcpTerminal,
    code: number | null,
    sig: NodeJS.Signals | null,
    status: AcpTerminalStatus,
  ): void {
    if (entry.status !== 'running' && entry.status !== 'stopping') return
    if (entry.notifyTimer !== undefined) {
      clearTimeout(entry.notifyTimer)
      entry.notifyTimer = undefined
    }
    if (entry.killTimer !== undefined) {
      clearTimeout(entry.killTimer)
      entry.killTimer = undefined
    }
    entry.child = null
    entry.exitCode = code
    entry.signal = sig
    entry.status = status
    entry.finishedAt = Date.now()
    if (!this.disposed) {
      this.options.onOutputChanged(entry.terminalId, entry.totalBytes)
      this.options.onStateChanged(toSummary(entry))
    }
    this.resolveWaiters(entry)
  }

  private resolveWaiters(entry: ManagedAcpTerminal): void {
    const waiters = Array.from(entry.exitWaiters)
    entry.exitWaiters.clear()
    for (const wake of waiters) wake()
  }

  private evictOldestIfNeeded(): void {
    if (this.terminals.size < MAX_TRACKED_TERMINALS) return
    for (const [id, item] of this.terminals) {
      if (item.status !== 'running' && item.status !== 'stopping') {
        this.terminals.delete(id)
        if (this.terminals.size < MAX_TRACKED_TERMINALS) return
      }
    }
  }
}
