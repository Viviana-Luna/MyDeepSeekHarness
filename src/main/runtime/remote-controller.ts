/**
 * 主进程扩展 Remote IPC 桥接控制器。
 * 运行在 Electron 主进程；将受信任本地 renderer 的 `mydsh:remote:*` 调用与流订阅转发至
 * 后台 Runtime，管理并发上限、单调调用取消编号、Runtime 重启后的订阅自动恢复，以及页面
 * 导航/崩溃时的短连接回收与窗口关闭时的 ACP 会话统一释放。
 */

import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { parseRemoteRequest, type ValidatedRemoteRequest } from './remote-arguments.ts'
import type { MydshRuntimeSupervisor } from './runtime-supervisor.ts'

export { isPermittedRemoteEndpoint } from './remote-arguments.ts'

const MAX_CONCURRENT_CALLS = 128
const MAX_CONCURRENT_STREAMS = 64
const MONOTONIC_CALL_ID_PATTERN = /^[1-9][0-9]{0,11}$/u
const STREAM_ID_PATTERN = /^[0-9]{1,12}$/u
const REMOTE_CHANNELS = ['call', 'cancel-call', 'follow', 'cancel'] as const

interface ActiveSubscription {
  readonly request: ValidatedRemoteRequest
  attempt: AbortController | undefined
}

interface RemoteCallReply {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly message: string }
}

class RemoteBridgeController {
  // 窗口触发 closed 时 win.webContents getter 已不可访问，清理必须复用安装时捕获的引用。
  private readonly contents: WebContents
  private readonly streams = new Map<string, ActiveSubscription>()
  private readonly calls = new Map<string, AbortController>()
  private pageLifetime = new AbortController()
  private lastCallId = 0
  private ordinarySequence = 0
  private hasUsedSsh = false
  private hasUsedDatabase = false
  private hasUsedAcp = false
  private unsubscribeRuntime: (() => void) | undefined

  constructor(
    private readonly win: BrowserWindow,
    private readonly runtime: MydshRuntimeSupervisor,
    private readonly assertSender: (event: IpcMainInvokeEvent, window: BrowserWindow) => void,
  ) {
    this.contents = win.webContents
  }

  install(): () => void {
    this.unsubscribeRuntime = this.runtime.subscribe(state => {
      for (const [id, subscription] of this.streams) {
        if (state.kind === 'ready') this.launchStreamAttempt(id, subscription)
        else this.abortStreamAttempt(subscription)
      }
    })
    // 外链跳转可能在 will-navigate 被拦截；仅当主文档真正切换或渲染进程崩溃时清理页面态。
    this.contents.on('did-navigate', this.handlePageReset)
    this.contents.on('render-process-gone', this.handlePageReset)
    this.registerIpcHandlers()
    return () => this.dispose()
  }

  private registerIpcHandlers(): void {
    ipcMain.handle('mydsh:remote:call', (event, endpoint: unknown, args: unknown, id: unknown) =>
      this.handleRemoteCall(event, endpoint, args, id),
    )
    ipcMain.handle('mydsh:remote:cancel-call', (event, id: unknown) => {
      this.assertSender(event, this.win)
      if (typeof id !== 'string' || !MONOTONIC_CALL_ID_PATTERN.test(id)) {
        throw new Error('插件 Remote 取消标识无效')
      }
      this.calls.get(id)?.abort(new Error('单次 Remote 调用已取消'))
    })
    ipcMain.handle(
      'mydsh:remote:follow',
      (event, id: unknown, endpoint: unknown, args: unknown) => {
        this.handleRemoteFollow(event, id, endpoint, args)
      },
    )
    ipcMain.handle('mydsh:remote:cancel', (event, id: unknown) => {
      this.assertSender(event, this.win)
      if (typeof id !== 'string') return
      const existing = this.streams.get(id)
      if (existing !== undefined) this.abortStreamAttempt(existing)
      this.streams.delete(id)
    })
  }

  private markDomainUsage(endpoint: string): void {
    if (endpoint.startsWith('mydshSsh/')) this.hasUsedSsh = true
    else if (endpoint.startsWith('mydshDatabase/')) this.hasUsedDatabase = true
    else if (endpoint.startsWith('mydshAcp/')) this.hasUsedAcp = true
  }

  private allocateCallKey(id: unknown): string {
    if (id === undefined) {
      this.ordinarySequence += 1
      return `ordinary-${String(this.ordinarySequence)}`
    }
    if (
      typeof id !== 'string' ||
      !MONOTONIC_CALL_ID_PATTERN.test(id) ||
      Number(id) <= this.lastCallId
    ) {
      throw new Error('插件 Remote 调用标识无效或已经使用')
    }
    // 同一页面生命周期内调用编号严格递增，防止迟到的取消请求误杀复用编号的新调用。
    this.lastCallId = Number(id)
    return id
  }

  private async handleRemoteCall(
    event: IpcMainInvokeEvent,
    endpoint: unknown,
    args: unknown,
    id: unknown,
  ): Promise<unknown> {
    this.assertSender(event, this.win)
    const request = parseRemoteRequest(endpoint, args)
    this.markDomainUsage(request.endpoint)
    if (this.calls.size >= MAX_CONCURRENT_CALLS) {
      throw new Error('插件 Remote 调用超过并发上限')
    }
    const key = this.allocateCallKey(id)
    const controller = new AbortController()
    this.calls.set(key, controller)
    try {
      const signal = AbortSignal.any([this.pageLifetime.signal, controller.signal])
      const result = (await this.runtime.call(
        request.endpoint,
        request.payload,
        signal,
      )) as RemoteCallReply
      if (!result.ok) throw new Error(result.error?.message ?? '插件 Remote 调用失败')
      return result.value
    } finally {
      if (this.calls.get(key) === controller) this.calls.delete(key)
    }
  }

  private handleRemoteFollow(
    event: IpcMainInvokeEvent,
    id: unknown,
    endpoint: unknown,
    args: unknown,
  ): void {
    this.assertSender(event, this.win)
    if (
      typeof id !== 'string' ||
      !STREAM_ID_PATTERN.test(id) ||
      this.streams.has(id) ||
      this.streams.size >= MAX_CONCURRENT_STREAMS
    ) {
      throw new Error('插件事件订阅无效或超过上限')
    }
    const request = parseRemoteRequest(endpoint, args)
    this.markDomainUsage(request.endpoint)
    const subscription: ActiveSubscription = { request, attempt: undefined }
    this.streams.set(id, subscription)
    this.launchStreamAttempt(id, subscription)
  }

  private abortStreamAttempt(subscription: ActiveSubscription): void {
    const attempt = subscription.attempt
    subscription.attempt = undefined
    attempt?.abort()
  }

  private launchStreamAttempt(id: string, subscription: ActiveSubscription): void {
    if (
      subscription.attempt !== undefined ||
      this.streams.get(id) !== subscription ||
      this.runtime.getState().kind !== 'ready'
    ) {
      return
    }
    const controller = new AbortController()
    subscription.attempt = controller
    const isCurrent = (): boolean =>
      this.streams.get(id) === subscription &&
      subscription.attempt === controller &&
      !controller.signal.aborted

    const pushFrame = (frame: Record<string, unknown>): void => {
      if (!isCurrent() || this.win.isDestroyed()) return
      try {
        this.contents.send('mydsh:remote:frame', { id, ...frame })
      } catch {
        this.abortStreamAttempt(subscription)
        this.streams.delete(id)
      }
    }

    const finalizeAttempt = (terminalFrame: Record<string, unknown>): void => {
      if (!isCurrent()) return
      // Runtime 断开由状态订阅统一接管重连，不向 preload 发终结帧，保留页面订阅意图。
      if (this.runtime.getState().kind === 'ready') {
        pushFrame(terminalFrame)
        this.streams.delete(id)
      }
      subscription.attempt = undefined
    }

    void this.runtime
      .follow(
        subscription.request.endpoint,
        subscription.request.payload,
        controller.signal,
        async value => {
          pushFrame({ type: 'item', value })
        },
      )
      .then(
        () => finalizeAttempt({ type: 'end' }),
        error =>
          finalizeAttempt({
            type: 'error',
            message: error instanceof Error ? error.message : String(error),
          }),
      )
  }

  private clearPageTransactions(): void {
    this.pageLifetime.abort()
    this.pageLifetime = new AbortController()
    for (const controller of this.calls.values()) controller.abort()
    this.calls.clear()
    this.lastCallId = 0
    this.ordinarySequence = 0
    for (const subscription of this.streams.values()) {
      this.abortStreamAttempt(subscription)
    }
    this.streams.clear()
  }

  // 页面重载或崩溃只关闭页面级短连接；ACP 会话常驻后台 Runtime，由重载后前端重连，仅在窗口关闭时统一释放。
  private closePageConnections(): void {
    if (this.runtime.getState().kind === 'ready') {
      if (this.hasUsedSsh) {
        void this.runtime.call('mydshSsh/closeAll', { args: {} }).catch(() => {})
      }
      if (this.hasUsedDatabase) {
        void this.runtime.call('mydshDatabase/closeAll', { args: {} }).catch(() => {})
      }
    }
    this.hasUsedSsh = false
    this.hasUsedDatabase = false
  }

  private closeAcpSessions(): void {
    if (this.hasUsedAcp && this.runtime.getState().kind === 'ready') {
      void this.runtime.call('mydshAcp/closeAll', { args: {} }).catch(() => {})
    }
    this.hasUsedAcp = false
  }

  private readonly handlePageReset = (): void => {
    this.clearPageTransactions()
    this.closePageConnections()
  }

  private dispose(): void {
    this.unsubscribeRuntime?.()
    this.unsubscribeRuntime = undefined
    this.clearPageTransactions()
    this.closePageConnections()
    this.closeAcpSessions()
    this.contents.removeListener('did-navigate', this.handlePageReset)
    this.contents.removeListener('render-process-gone', this.handlePageReset)
    for (const suffix of REMOTE_CHANNELS) {
      ipcMain.removeHandler(`mydsh:remote:${suffix}`)
    }
  }
}

/**
 * 安装主进程扩展 Remote IPC 处理器，返回窗口关闭时调用的完整释放函数。
 */
export function installRemoteController(
  win: BrowserWindow,
  runtime: MydshRuntimeSupervisor,
  assertSender: (event: IpcMainInvokeEvent, window: BrowserWindow) => void,
): () => void {
  return new RemoteBridgeController(win, runtime, assertSender).install()
}
