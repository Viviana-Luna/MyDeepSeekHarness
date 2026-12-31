/**
 * ACP 引擎常驻连接池：按 `profileId` 复用单个已握手的外部 ACP 进程与 JSON-RPC 通道，
 * 通过 `sessionId` 多路复用分发 `session/update` 与 `session/request_permission`，
 * 消除每次新建会话、切换历史会话与刷新列表时的冷启动延迟（秒级降至毫秒级）。
 * 运行在后台 Runtime；由 `AcpService` 统一持有并在停用、改配或退出时完整回收所有进程树。
 */
import type { AcpEngineProfile } from '../types.d.ts'
import { buildInitializeParams, INITIALIZE_TIMEOUT_MS } from './probe.ts'
import { buildLaunchArgs } from './profiles.ts'
import { resolveAcpExecutable, spawnAcpProcess, type ManagedAcpProcess } from './process-runner.ts'
import { JsonRpcStdioTransport } from './protocol.ts'
import { ACP_TERMINAL_METHODS } from './terminal-host.ts'
import { parseInitializeResult, type ParsedInitializeResult } from './update-normalizer.ts'

/** 挂载在共享 ACP 引擎连接上的单个活动会话回调契约。 */
export interface AcpConnectionSessionHandler {
  onUpdate(params: unknown): void
  onPermissionRequest(params: unknown, signal: AbortSignal): Promise<Record<string, unknown>>
  onElicitationRequest(params: unknown, signal: AbortSignal): Promise<Record<string, unknown>>
  onTerminalRequest?(
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>
  onConnectionLost(detail: string): void
}

function extractSessionIdFromParams(params: unknown): string | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null
  const record = params as Record<string, unknown>
  if (typeof record.sessionId === 'string' && record.sessionId) return record.sessionId
  if (typeof record.session_id === 'string' && record.session_id) return record.session_id
  return null
}

function launchSignature(executablePath: string, args: readonly string[]): string {
  return JSON.stringify([executablePath, ...args])
}

function profileLaunchSignature(profile: AcpEngineProfile, args: readonly string[]): string {
  return JSON.stringify([profile.command, profile.builtin, ...args])
}

const DEFAULT_IDLE_REAP_MS = 5 * 60_000
const IDLE_SWEEP_INTERVAL_MS = 60_000

/** 标识因本机缺少对应 ACP 可执行文件而无法建立连接的强类型错误，供前端自动安装判定使用。 */
export class AcpExecutableNotFoundError extends Error {
  readonly executableMissing = true
}

/** 单个已握手且可多会话复用的外部 ACP 引擎常驻连接。 */
export class AcpEngineConnection {
  readonly profileId: string
  readonly executablePath: string
  readonly signature: string
  readonly profileSignature: string
  readonly initInfo: ParsedInitializeResult
  readonly transport: JsonRpcStdioTransport
  private readonly proc: ManagedAcpProcess
  private readonly handlers = new Map<string, AcpConnectionSessionHandler>()
  private readonly bufferedUpdates = new Map<string, unknown[]>()
  private readonly closedSessionIds = new Set<string>()
  private lastUsedAt = Date.now()
  private closed = false
  private closing: Promise<void> | undefined

  /** 由 `AcpEnginePool` 在完成 `initialize` 握手后构造，不建议外部直接实例化。 */
  constructor(input: {
    readonly profileId: string
    readonly executablePath: string
    readonly signature: string
    readonly profileSignature: string
    readonly initInfo: ParsedInitializeResult
    readonly proc: ManagedAcpProcess
    readonly transport: JsonRpcStdioTransport
    readonly onExited: (connection: AcpEngineConnection) => void
  }) {
    this.profileId = input.profileId
    this.executablePath = input.executablePath
    this.signature = input.signature
    this.profileSignature = input.profileSignature
    this.initInfo = input.initInfo
    this.proc = input.proc
    this.transport = input.transport
    this.wire(input.onExited)
  }

  /** 返回当前常驻连接是否仍处于可用状态。 */
  isAlive(): boolean {
    return !this.closed
  }

  /** 刷新最近活跃时间，供连接池空闲回收器判断。 */
  markUsed(): void {
    this.lastUsedAt = Date.now()
  }

  /** 返回当前是否有尚未关闭的活动会话挂载在该连接上。 */
  hasActiveSessions(): boolean {
    return this.handlers.size > 0
  }

  /** 返回自上次使用以来的空闲毫秒数。 */
  idleDurationMs(now = Date.now()): number {
    return Math.max(0, now - this.lastUsedAt)
  }

  /** 注册一个远端会话的消息与权限回调，并立即补发在注册前缓冲的同会话更新。 */
  registerSession(remoteSessionId: string, handler: AcpConnectionSessionHandler): void {
    this.markUsed()
    this.closedSessionIds.delete(remoteSessionId)
    this.handlers.set(remoteSessionId, handler)
    const pending = this.bufferedUpdates.get(remoteSessionId)
    if (pending) {
      this.bufferedUpdates.delete(remoteSessionId)
      for (const params of pending) handler.onUpdate(params)
    }
  }

  /** 解除指定远端会话在共享连接上的路由登记。 */
  unregisterSession(remoteSessionId: string, handler: AcpConnectionSessionHandler): void {
    if (this.handlers.get(remoteSessionId) === handler) {
      this.handlers.delete(remoteSessionId)
    }
    this.bufferedUpdates.delete(remoteSessionId)
    this.closedSessionIds.add(remoteSessionId)
    if (this.closedSessionIds.size > 64) {
      const oldest = this.closedSessionIds.values().next().value
      if (oldest) this.closedSessionIds.delete(oldest)
    }
    this.markUsed()
  }

  /** 关闭当前常驻连接并彻底释放底层子进程树。 */
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closing = (async () => {
      this.closed = true
      this.handlers.clear()
      this.bufferedUpdates.clear()
      this.closedSessionIds.clear()
      this.transport.close('ACP 引擎连接已关闭')
      await this.proc.close()
    })()
    return this.closing
  }

  private resolveHandler(params: unknown): AcpConnectionSessionHandler | null {
    const sid = extractSessionIdFromParams(params)
    if (sid) return this.handlers.get(sid) ?? null
    if (this.handlers.size === 1) return this.handlers.values().next().value ?? null
    return null
  }

  private bufferEarlyUpdate(params: unknown): void {
    const sid = extractSessionIdFromParams(params)
    // 已注销会话在途残留的尾部通知直接丢弃，避免下次重新打开同一会话时冲刷出过期碎片。
    if (!sid || this.closedSessionIds.has(sid)) return
    const list = this.bufferedUpdates.get(sid) ?? []
    if (list.length >= 128) list.shift()
    list.push(params)
    this.bufferedUpdates.set(sid, list)
    if (this.bufferedUpdates.size > 16) {
      const oldestKey = this.bufferedUpdates.keys().next().value
      if (oldestKey) this.bufferedUpdates.delete(oldestKey)
    }
  }

  private wire(onExited: (connection: AcpEngineConnection) => void): void {
    this.transport.onNotification((method, params) => {
      if (method !== 'session/update') return
      const handler = this.resolveHandler(params)
      if (handler) {
        handler.onUpdate(params)
        return
      }
      this.bufferEarlyUpdate(params)
    })
    this.transport.onServerRequest(async (method, params, signal) => {
      if (method === 'session/request_permission') {
        const handler = this.resolveHandler(params)
        if (!handler) return { outcome: { outcome: 'cancelled' } }
        return handler.onPermissionRequest(params, signal)
      }
      if (method === 'elicitation/create') {
        const handler = this.resolveHandler(params)
        if (!handler) return { action: 'cancel' }
        return handler.onElicitationRequest(params, signal)
      }
      if (ACP_TERMINAL_METHODS.has(method)) {
        const handler = this.resolveHandler(params)
        if (handler?.onTerminalRequest) {
          return handler.onTerminalRequest(method, params, signal)
        }
      }
      const error = new Error(`客户端未实现方法：${method}`) as Error & { code?: number }
      error.code = -32601
      throw error
    })
    const handleExit = (detail: string): void => {
      if (this.closed) return
      this.closed = true
      onExited(this)
      const active = [...this.handlers.values()]
      this.handlers.clear()
      this.bufferedUpdates.clear()
      this.closedSessionIds.clear()
      this.transport.close(detail)
      for (const handler of active) handler.onConnectionLost(detail)
    }
    void this.proc.exited.then(
      ({ code, signal }) => {
        const tail = this.proc.stderrTail()
        const reason = String(code ?? signal ?? '未知')
        const detail = tail
          ? `ACP 进程意外退出（退出码 ${reason}）：${tail.slice(0, 300)}`
          : `ACP 进程意外退出（退出码 ${reason}）`
        handleExit(detail)
      },
      error => {
        handleExit(error instanceof Error ? error.message : String(error))
      },
    )
  }
}

interface InflightConnectEntry {
  readonly signature: string
  readonly controller: AbortController
  promise: Promise<AcpEngineConnection>
  waiters: number
  settled: boolean
}

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('ACP 引擎连接请求已取消')
}

function waitWithCallerSignal(
  entry: InflightConnectEntry,
  signal: AbortSignal | undefined,
  onAbandoned: () => void,
): Promise<AcpEngineConnection> {
  if (signal?.aborted) return Promise.reject(toAbortError(signal))
  entry.waiters += 1
  if (!signal) {
    return entry.promise.finally(() => {
      entry.waiters = Math.max(0, entry.waiters - 1)
    })
  }
  return new Promise<AcpEngineConnection>((resolve, reject) => {
    let finished = false
    const onAbort = (): void => {
      if (finished) return
      finished = true
      entry.waiters = Math.max(0, entry.waiters - 1)
      if (!entry.settled && entry.waiters === 0) onAbandoned()
      reject(toAbortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void entry.promise.then(
      conn => {
        if (finished) return
        finished = true
        signal.removeEventListener('abort', onAbort)
        entry.waiters = Math.max(0, entry.waiters - 1)
        resolve(conn)
      },
      error => {
        if (finished) return
        finished = true
        signal.removeEventListener('abort', onAbort)
        entry.waiters = Math.max(0, entry.waiters - 1)
        reject(error)
      },
    )
  })
}

/** 管理每个 ACP 引擎配置的常驻复用连接，支持并发去重、异常自动重建与无活动会话后的空闲回收。 */
export class AcpEnginePool {
  private readonly connections = new Map<string, AcpEngineConnection>()
  private readonly connecting = new Map<string, InflightConnectEntry>()
  private readonly idleReapMs: number
  private idleSweepTimer: ReturnType<typeof setInterval> | undefined
  private disposeEpoch = 0

  /** @param idleReapMs 无活动会话时自动回收常驻引擎进程的空闲毫秒数（默认 5 分钟）。 */
  constructor(idleReapMs = DEFAULT_IDLE_REAP_MS) {
    this.idleReapMs = idleReapMs
  }

  private ensureIdleSweeper(): void {
    if (this.idleSweepTimer !== undefined || this.idleReapMs <= 0) return
    const intervalMs = Math.min(
      IDLE_SWEEP_INTERVAL_MS,
      Math.max(500, Math.floor(this.idleReapMs / 2)),
    )
    this.idleSweepTimer = setInterval(() => {
      this.reapIdleConnections()
    }, intervalMs)
    this.idleSweepTimer.unref?.()
  }

  private stopIdleSweeperIfEmpty(): void {
    if (this.connections.size === 0 && this.idleSweepTimer !== undefined) {
      clearInterval(this.idleSweepTimer)
      this.idleSweepTimer = undefined
    }
  }

  private reapIdleConnections(): void {
    const now = Date.now()
    for (const [profileId, conn] of this.connections) {
      if (!conn.isAlive()) {
        this.connections.delete(profileId)
        continue
      }
      if (!conn.hasActiveSessions() && conn.idleDurationMs(now) >= this.idleReapMs) {
        this.connections.delete(profileId)
        void conn.close().catch(() => undefined)
      }
    }
    this.stopIdleSweeperIfEmpty()
  }

  private cancelInflight(profileId: string, entry: InflightConnectEntry): void {
    if (this.connecting.get(profileId) === entry) this.connecting.delete(profileId)
    if (!entry.settled) entry.controller.abort(new Error('ACP 引擎连接已取消'))
  }

  private startInflightConnection(input: {
    readonly profile: AcpEngineProfile
    readonly executablePath: string
    readonly args: readonly string[]
    readonly signature: string
    readonly profileSignature: string
    readonly cwd: string
    readonly epoch: number
  }): InflightConnectEntry {
    const controller = new AbortController()
    const entry: InflightConnectEntry = {
      signature: input.signature,
      controller,
      promise: Promise.resolve() as unknown as Promise<AcpEngineConnection>,
      waiters: 0,
      settled: false,
    }
    const task = this.connect({
      ...input,
      signal: controller.signal,
    }).then(
      async conn => {
        entry.settled = true
        if (this.disposeEpoch !== input.epoch || this.connecting.get(input.profile.id) !== entry) {
          await conn.close()
          throw new Error('ACP 引擎连接已取消')
        }
        this.connecting.delete(input.profile.id)
        this.connections.set(input.profile.id, conn)
        this.ensureIdleSweeper()
        return conn
      },
      error => {
        entry.settled = true
        if (this.connecting.get(input.profile.id) === entry)
          this.connecting.delete(input.profile.id)
        throw error
      },
    )
    // 防止全部等待方中途取消后底层握手失败变成未处理 Rejection。
    void task.catch(() => undefined)
    entry.promise = task
    this.connecting.set(input.profile.id, entry)
    return entry
  }

  /** 获取或按需建立指定引擎的常驻连接；同签名并发请求共享同一次握手且彼此隔离取消信号。 */
  async acquire(
    profile: AcpEngineProfile,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<AcpEngineConnection> {
    if (signal?.aborted) throw toAbortError(signal)
    const startEpoch = this.disposeEpoch
    const args = buildLaunchArgs(profile)
    const profileSignature = profileLaunchSignature(profile, args)
    // 命中已有常驻连接时跳过磁盘 PATH 扫描，消除高频同步 statSync。
    const existing = this.connections.get(profile.id)
    if (existing && existing.isAlive() && existing.profileSignature === profileSignature) {
      existing.markUsed()
      return existing
    }
    const executablePath = await resolveAcpExecutable(profile.command, profile.builtin)
    if (signal?.aborted) throw toAbortError(signal)
    if (this.disposeEpoch !== startEpoch) throw new Error('ACP 引擎连接已取消')
    if (!executablePath) {
      throw new AcpExecutableNotFoundError(
        profile.builtin === 'antigravity'
          ? '未检测到本机 agy CLI（支持自动安装官方 Antigravity CLI 或手动指定路径）'
          : `未找到可执行文件：${profile.command}`,
      )
    }
    const signature = launchSignature(executablePath, args)
    const current = this.connections.get(profile.id)
    if (current && current.isAlive() && current.signature === signature) {
      current.markUsed()
      return current
    }
    if (current) {
      this.connections.delete(profile.id)
      await current.close()
    }
    const inflight = this.connecting.get(profile.id)
    if (inflight && inflight.signature === signature) {
      return waitWithCallerSignal(inflight, signal, () => this.cancelInflight(profile.id, inflight))
    }
    if (inflight) {
      this.cancelInflight(profile.id, inflight)
      await inflight.promise.then(
        stale => stale.close(),
        () => undefined,
      )
      if (signal?.aborted) throw toAbortError(signal)
    }
    const entry = this.startInflightConnection({
      profile,
      executablePath,
      args,
      signature,
      profileSignature,
      cwd,
      epoch: startEpoch,
    })
    return waitWithCallerSignal(entry, signal, () => this.cancelInflight(profile.id, entry))
  }

  /** 释放单个引擎的常驻连接与在途握手（如配置变更、停用或删除引擎时）。 */
  async disposeProfile(profileId: string): Promise<void> {
    const inflight = this.connecting.get(profileId)
    if (inflight) this.cancelInflight(profileId, inflight)
    const conn = this.connections.get(profileId)
    this.connections.delete(profileId)
    this.stopIdleSweeperIfEmpty()
    await Promise.allSettled([
      conn ? conn.close() : Promise.resolve(),
      inflight
        ? inflight.promise.then(
            created => created.close(),
            () => undefined,
          )
        : Promise.resolve(),
    ])
  }

  /** 关闭并清理池中全部常驻引擎进程树与在途握手。 */
  async disposeAll(): Promise<void> {
    this.disposeEpoch += 1
    if (this.idleSweepTimer !== undefined) {
      clearInterval(this.idleSweepTimer)
      this.idleSweepTimer = undefined
    }
    const allInflight = [...this.connecting.entries()]
    this.connecting.clear()
    for (const [, entry] of allInflight) {
      if (!entry.settled) entry.controller.abort(new Error('ACP 引擎连接已取消'))
    }
    const all = [...this.connections.values()]
    this.connections.clear()
    await Promise.allSettled([
      ...all.map(conn => conn.close()),
      ...allInflight.map(([, entry]) =>
        entry.promise.then(
          created => created.close(),
          () => undefined,
        ),
      ),
    ])
  }

  private async connect(input: {
    readonly profile: AcpEngineProfile
    readonly executablePath: string
    readonly args: readonly string[]
    readonly signature: string
    readonly profileSignature: string
    readonly cwd: string
    readonly signal?: AbortSignal
  }): Promise<AcpEngineConnection> {
    let proc: ManagedAcpProcess | undefined
    let transport: JsonRpcStdioTransport | undefined
    try {
      if (input.signal?.aborted) throw toAbortError(input.signal)
      proc = await spawnAcpProcess({
        command: input.executablePath,
        args: input.args,
        cwd: input.cwd,
        builtin: input.profile.builtin,
      })
      if (input.signal?.aborted) throw toAbortError(input.signal)
      transport = new JsonRpcStdioTransport(proc.stdin, proc.stdout)
      const raw = await transport.request('initialize', buildInitializeParams(), {
        timeoutMs: INITIALIZE_TIMEOUT_MS,
        ...(input.signal ? { signal: input.signal } : {}),
      })
      const initInfo = parseInitializeResult(raw)
      return new AcpEngineConnection({
        profileId: input.profile.id,
        executablePath: proc.executablePath,
        signature: input.signature,
        profileSignature: input.profileSignature,
        initInfo,
        proc,
        transport,
        onExited: exited => {
          if (this.connections.get(input.profile.id) === exited) {
            this.connections.delete(input.profile.id)
            this.stopIdleSweeperIfEmpty()
          }
        },
      })
    } catch (error) {
      const tail = proc?.stderrTail() ?? ''
      const base = error instanceof Error ? error.message : String(error)
      transport?.close('ACP 连接握手失败')
      await proc?.close(500)
      throw new Error(tail ? `${base}（${tail.slice(0, 300)}）` : base, { cause: error })
    }
  }
}
