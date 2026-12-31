/**
 * Electron 主进程运行核心监督器。
 * 运行在 Electron 主进程；唯一拥有应用内置 `utilityProcess` 运行核心子进程的启动准备、
 * 版本握手、RPC/事件流背压收发、系统能力回调桥与分级退出清理。
 * 退出前须由 `stop()` 或 `shutdown()` 终止子进程并释放全部在途请求与原生对话框。
 */

import { utilityProcess, type UtilityProcess } from 'electron'
import { recoverDshImport } from '../../runtime/import/dsh-import.ts'
import type { RuntimeInstallProgress } from '../../shared/runtime-install.ts'
import { assertBoundedPayload, isRecord } from '../../shared/validation.ts'
import {
  ensureRuntimeInstalled,
  resolveMydshHome,
  type InstalledRuntime,
} from './runtime-install.ts'
import { RuntimeMainCallBridge } from './runtime-main-calls.ts'
import { RuntimePendingChannel, type OutgoingRuntimeRequest } from './runtime-pending-channel.ts'
import {
  buildRuntimeForkEnv,
  ChildTerminationCoordinator,
  RuntimeLogRingBuffer,
} from './runtime-process-termination.ts'
import type {
  RuntimeDiagnostics,
  RuntimeState,
  RuntimeSupervisorOptions,
} from './runtime-supervisor-types.ts'

export type { RuntimeDiagnostics, RuntimeState, RuntimeSupervisorOptions }

const MAX_MESSAGE_BYTES = 64 * 1024 * 1024
const STARTUP_TIMEOUT_MS = 60_000

interface IncomingChildMessage {
  readonly type: string
  readonly id?: string
  readonly version?: string
  readonly method?: string
  readonly payload?: Record<string, unknown>
  readonly value?: unknown
  readonly result?: {
    readonly ok: boolean
    readonly value?: unknown
    readonly error?: { readonly message: string }
  }
  readonly error?: { readonly message: string }
  readonly message?: string
}

interface StartupHandshakeHooks {
  readonly child: UtilityProcess
  readonly startedAt: number
  readonly coreCheckedAt: number
  readonly logs: RuntimeLogRingBuffer
  readonly timer: ReturnType<typeof setTimeout>
  readonly resolveReady: () => void
  readonly rejectStartup: (error: unknown) => void
  readonly setStartupFailure: (error: Error) => void
}

function progressToConnectingState(progress: RuntimeInstallProgress): RuntimeState {
  const phase = progress.phase === 'ready' ? 'starting' : progress.phase
  const message = progress.phase === 'ready' ? '正在启动 MyDSH 运行核心…' : progress.message
  return {
    kind: 'connecting',
    phase,
    message,
    diagnostics: { phase, attempt: 1, maxAttempts: 1, logs: [] },
  }
}

/**
 * 主进程唯一运行核心监督器：负责离线核心就地准备、子进程拉起与通信、事件流背压和退出清理。
 */
export class MydshRuntimeSupervisor {
  private child: UtilityProcess | undefined
  private installation: InstalledRuntime | undefined
  private state: RuntimeState = {
    kind: 'connecting',
    phase: 'idle',
    message: '正在准备运行核心',
    diagnostics: { phase: 'idle', attempt: 0, maxAttempts: 1, logs: [] },
  }
  private readonly stateListeners = new Set<(state: RuntimeState) => void>()
  private readonly pluginListeners = new Set<() => void>()
  private readonly termination = new ChildTerminationCoordinator()
  private readonly mainCalls: RuntimeMainCallBridge
  private readonly channel: RuntimePendingChannel
  private startingTask: Promise<void> | undefined
  private stoppingTask: Promise<void> | undefined
  private installAbortController: AbortController | undefined
  private isStopping = false
  private isClosing = false

  constructor(private readonly options: RuntimeSupervisorOptions) {
    this.mainCalls = new RuntimeMainCallBridge(options)
    this.channel = new RuntimePendingChannel(
      () => this.mainCalls.token,
      (targetChild, message) => this.safePostTo(targetChild, message),
    )
  }

  getState(): RuntimeState {
    return this.state
  }

  get installed(): InstalledRuntime | undefined {
    return this.installation
  }

  subscribe(listener: (state: RuntimeState) => void): () => void {
    this.stateListeners.add(listener)
    listener(this.state)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  onPluginsChanged(listener: () => void): () => void {
    this.pluginListeners.add(listener)
    return () => {
      this.pluginListeners.delete(listener)
    }
  }

  async ensureReady(): Promise<void> {
    if (this.isClosing) throw new Error('MyDSH 正在退出')
    if (this.stoppingTask !== undefined) await this.stoppingTask
    if (this.isClosing) throw new Error('MyDSH 正在退出')
    this.startingTask ??= this.bootRuntime().finally(() => {
      this.startingTask = undefined
    })
    return this.startingTask
  }

  async retry(): Promise<RuntimeState> {
    await this.stop()
    if (!this.isClosing) await this.ensureReady()
    return this.state
  }

  recover(): Promise<RuntimeState> {
    return this.retry()
  }

  /** 永久退出与可恢复的 `stop()` 分离，防止异步导入清理阶段把退出中的应用重新拉起。 */
  async shutdown(): Promise<void> {
    this.isClosing = true
    await this.stop()
  }

  async call(endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.dispatchRequest({
      type: 'call',
      endpoint,
      payload,
      ...(signal === undefined ? {} : { signal }),
    })
  }

  /** 仅主进程受信任模块可用的内部调用通道，物理隔绝插件 Remote 桥路由。 */
  async internalCall(endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.dispatchRequest({
      type: 'internal-call',
      endpoint,
      payload,
      ...(signal === undefined ? {} : { signal }),
    })
  }

  async follow(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    onItem: (value: unknown) => void | Promise<void>,
  ): Promise<void> {
    await this.dispatchRequest({
      type: 'open',
      endpoint,
      payload,
      signal,
      onItem: async value => {
        await onItem(value)
      },
    })
  }

  /** 保留 DSH Connection 的 Fetch-shaped 契约，实际消息仅经 IPC，不建立 HTTP 连接。 */
  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    const envelope = (await request.json()) as {
      readonly rpcId: string
      readonly method: string
      readonly payload: unknown
    }
    const result = await this.call(envelope.method, envelope.payload, request.signal)
    return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result })
  }

  stop(): Promise<void> {
    if (this.stoppingTask !== undefined) return this.stoppingTask
    this.isStopping = true
    this.installAbortController?.abort()
    const pendingPickTask = this.mainCalls.abortAllForStop()

    // 先切换状态通知消费者断开，避免取消请求期间新请求继续发往旧代进程。
    this.publish({
      kind: 'connecting',
      phase: 'stopping',
      message: '正在停止运行核心…',
      diagnostics: { ...this.state.diagnostics, phase: 'stopping' },
    })
    this.channel.rejectAll(new Error('运行核心正在停止'), this.child)

    const runStop = async (): Promise<void> => {
      const targetChild = this.child
      // 子进程终止异常时仍须等待安装中止与原生目录选择器完成清理。
      const settled = await Promise.allSettled([
        targetChild === undefined
          ? Promise.resolve()
          : this.termination.terminate(targetChild, () => this.child),
        this.startingTask,
        pendingPickTask,
      ])
      const failures = settled.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      )
      if (failures.length > 0) {
        throw new AggregateError(
          failures.map(item => item.reason),
          'MyDSH 运行核心停止清理未完成',
        )
      }
      this.publish({
        kind: 'unavailable',
        reason: 'stopped',
        message: '运行核心已停止',
        retryable: !this.isClosing,
        diagnostics: { ...this.state.diagnostics, phase: 'stopped' },
      })
    }

    this.stoppingTask = runStop().finally(() => {
      this.stoppingTask = undefined
    })
    return this.stoppingTask
  }

  private publish(nextState: RuntimeState): void {
    this.state = nextState
    for (const listener of this.stateListeners) listener(nextState)
  }

  private safePostTo(child: UtilityProcess, message: unknown): boolean {
    return this.termination.safePost(this.child, child, message)
  }

  private dispatchRequest(spec: OutgoingRuntimeRequest): Promise<unknown> {
    const activeChild = this.child
    if (
      activeChild === undefined ||
      this.state.kind !== 'ready' ||
      this.isStopping ||
      this.isClosing
    ) {
      return Promise.reject(new Error('MyDSH 运行核心尚未就绪'))
    }
    return this.channel.send(activeChild, spec)
  }

  private async bootRuntime(): Promise<void> {
    if (this.state.kind === 'ready') return
    const startedAt = performance.now()
    this.isStopping = false
    this.installAbortController = new AbortController()
    try {
      // 导入中断恢复必须早于核心准备创建空 data 目录，否则旧数据备份会被误判成新库。
      await recoverDshImport(resolveMydshHome(this.options.mydshHome))
      this.installation = await ensureRuntimeInstalled({
        ...this.options,
        signal: this.installAbortController.signal,
        onProgress: progress => this.publish(progressToConnectingState(progress)),
      })
      if (this.isStopping) return
      const coreCheckedAt = performance.now()
      await this.spawnAndWaitReady(this.installation, startedAt, coreCheckedAt)
    } catch (error) {
      await this.handleBootFailure(error)
    }
  }

  private async handleBootFailure(error: unknown): Promise<void> {
    let reportedError: unknown = error
    const failedChild = this.child
    if (failedChild !== undefined) {
      try {
        await this.termination.terminate(failedChild, () => this.child)
      } catch (cleanupError) {
        reportedError = new AggregateError(
          [error, cleanupError],
          '运行核心启动失败，且退出清理未完成',
        )
      }
    }
    if (!this.isStopping) {
      this.publish({
        kind: 'unavailable',
        reason: 'start-failed',
        message: reportedError instanceof Error ? reportedError.message : String(reportedError),
        retryable: true,
        diagnostics: { ...this.state.diagnostics, phase: 'failed' },
      })
    }
  }

  private spawnAndWaitReady(
    installation: InstalledRuntime,
    startedAt: number,
    coreCheckedAt: number,
  ): Promise<void> {
    const child = utilityProcess.fork(installation.entryPath, [], {
      cwd: installation.mydshHome,
      env: buildRuntimeForkEnv(installation.mydshHome),
      stdio: 'pipe',
      serviceName: 'MyDSH Runtime',
    })
    this.child = child
    const logs = new RuntimeLogRingBuffer()
    child.stdout?.on('data', chunk => logs.append('stdout', String(chunk)))
    child.stderr?.on('data', chunk => logs.append('stderr', String(chunk)))

    return new Promise<void>((resolveReady, rejectStartup) => {
      let startupFailure: Error | undefined
      const timer = setTimeout(() => {
        rejectStartup(new Error('MyDSH 核心启动超时'))
      }, STARTUP_TIMEOUT_MS)

      const hooks: StartupHandshakeHooks = {
        child,
        startedAt,
        coreCheckedAt,
        logs,
        timer,
        resolveReady,
        rejectStartup,
        setStartupFailure: error => {
          startupFailure = error
        },
      }

      child.on('spawn', () => {
        this.options.onSpawned?.(child.pid === undefined ? {} : { pid: child.pid })
      })
      child.on('message', (rawMessage: IncomingChildMessage) => {
        this.handleChildMessage(rawMessage, hooks)
      })
      child.once('exit', code => {
        this.handleChildExit(code, hooks, startupFailure)
      })
    })
  }

  private handleChildMessage(message: IncomingChildMessage, hooks: StartupHandshakeHooks): void {
    const { child } = hooks
    if (child !== this.child) return
    if (!isRecord(message) || typeof message.type !== 'string') {
      hooks.rejectStartup(new Error('运行核心发送了无效消息'))
      void this.termination.terminate(child, () => this.child).catch(() => {})
      return
    }
    try {
      assertBoundedPayload(message, MAX_MESSAGE_BYTES)
    } catch (error) {
      hooks.rejectStartup(error)
      void this.termination.terminate(child, () => this.child).catch(() => {})
      return
    }
    if (message.type === 'ready') {
      this.handleReadyMessage(message, hooks)
      return
    }
    if (message.type === 'failed') {
      clearTimeout(hooks.timer)
      const failure = new Error(message.error?.message ?? 'MyDSH 核心加载失败')
      hooks.setStartupFailure(failure)
      hooks.rejectStartup(failure)
      void this.termination.terminate(child, () => this.child).catch(() => {})
      return
    }
    if (this.handleSidebandMessage(child, message, hooks.logs)) return
    this.channel.handleReply(child, message)
  }

  private handleReadyMessage(message: IncomingChildMessage, hooks: StartupHandshakeHooks): void {
    clearTimeout(hooks.timer)
    if (this.isStopping || this.isClosing) {
      hooks.rejectStartup(new Error('运行核心启动已取消'))
      return
    }
    if (message.version !== this.installation?.manifest.version) {
      hooks.rejectStartup(new Error('运行核心报告的版本与安装清单不一致'))
      return
    }
    console.info('MyDSH 启动耗时（毫秒）：', {
      coreInstall: Math.round(hooks.coreCheckedAt - hooks.startedAt),
      coreLoad: Math.round(performance.now() - hooks.coreCheckedAt),
      total: Math.round(performance.now() - hooks.startedAt),
      installed: this.installation?.installed ?? false,
    })
    this.publish({
      kind: 'ready',
      ownership: 'spawned-by-desktop',
      url: 'mydsh-runtime://local/',
      identity: { reportedVersion: message.version ?? '' },
      diagnostics: {
        phase: 'ready',
        attempt: 1,
        maxAttempts: 1,
        ...(hooks.child.pid === undefined ? {} : { pid: hooks.child.pid }),
        logs: hooks.logs.entries,
      },
    })
    hooks.resolveReady()
  }

  private handleSidebandMessage(
    child: UtilityProcess,
    message: IncomingChildMessage,
    logs: RuntimeLogRingBuffer,
  ): boolean {
    if (message.type === 'log') {
      logs.append('stderr', message.message ?? '')
      return true
    }
    if (message.type === 'plugins-changed') {
      for (const listener of this.pluginListeners) listener()
      return true
    }
    if (message.type === 'cancel-main-call') {
      this.mainCalls.cancel(child, message.id)
      return true
    }
    if (message.type === 'main-call') {
      void this.mainCalls.handle({
        child,
        message,
        isStopping: () => this.isStopping,
        sendReply: reply => {
          this.safePostTo(child, reply)
        },
      })
      return true
    }
    return false
  }

  private handleChildExit(
    code: number,
    hooks: StartupHandshakeHooks,
    startupFailure: Error | undefined,
  ): void {
    const { child, logs, timer, rejectStartup } = hooks
    const isActiveChild = child === this.child
    this.mainCalls.abortForChildExit(child, isActiveChild)
    this.termination.markExited(child)
    clearTimeout(timer)
    const exitError = startupFailure ?? new Error(`MyDSH 运行进程已退出（${String(code)}）`)
    this.channel.rejectAll(exitError)
    if (isActiveChild) this.child = undefined
    if (!this.isStopping) {
      this.publish({
        kind: 'unavailable',
        reason: 'start-failed',
        message: exitError.message,
        retryable: true,
        diagnostics: { phase: 'failed', attempt: 1, maxAttempts: 1, logs: logs.entries },
      })
    }
    rejectStartup(exitError)
  }
}
