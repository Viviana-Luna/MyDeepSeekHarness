/**
 * 外置浏览器会话生命周期管理器：运行在 Electron 主进程，负责托管/附着双模式连接、
 * 单飞连接锁、空闲超时自动回收、子进程安全终止以及页面级 CDP 引擎池。
 * 拥有托管 Chromium 子进程、浏览器与页面级 WebSocket 传输及空闲定时器，由 `stop()` / `dispose()` 统一释放。
 */
import type { ChildProcess } from 'node:child_process'
import type { AutomationSettings } from '../../shared/automation.ts'
import { createCdpPageEngine, type CdpPageEngine } from './cdp-engine.ts'
import type { CdpTransport, ImageScaler } from './cdp-transport.ts'
import {
  assertExternalUrlAllowed,
  isExternalChildAlive,
  launchManagedBrowserProcess,
  queryLoopbackJson,
  resolveManagedBrowserExecutable,
  terminateExternalChildBestEffort,
} from './external-browser-discovery.ts'
import { connectExternalCdpTransport } from './external-cdp-transport.ts'

const MANAGED_IDLE_STOP_MS = 5 * 60_000
const BROWSER_CLOSE_RPC_TIMEOUT_MS = 1500
const CHILD_TERM_DELAY_MS = 500
const CHILD_KILL_DELAY_MS = 2200

/** DevTools `/json/list` 返回的页面目标摘要。 */
export interface DevToolsPageTarget {
  readonly id: string
  readonly type: string
  readonly title?: string
  readonly url?: string
  readonly webSocketDebuggerUrl?: string
}

interface DevToolsVersionInfo {
  readonly Browser?: string
  readonly webSocketDebuggerUrl?: string
}

/** 页面级 CDP 传输与引擎绑定槽位。 */
export interface ExternalPageSlot {
  readonly tabId: string
  readonly engine: CdpPageEngine
  readonly transport: CdpTransport
}

async function waitForChildExitOrKill(child: ChildProcess): Promise<void> {
  if (!isExternalChildAlive(child)) return
  await new Promise<void>(resolve => {
    let finished = false
    const done = () => {
      if (finished) return
      finished = true
      clearTimeout(termTimer)
      clearTimeout(killTimer)
      child.removeListener('exit', done)
      resolve()
    }
    child.once('exit', done)
    const termTimer = setTimeout(() => terminateExternalChildBestEffort(child), CHILD_TERM_DELAY_MS)
    const killTimer = setTimeout(() => {
      if (isExternalChildAlive(child)) {
        try {
          child.kill('SIGKILL')
        } catch {
          // 忽略子进程恰好在强杀前退出的竞态。
        }
      }
      done()
    }, CHILD_KILL_DELAY_MS)
  })
}

/** 外置浏览器主进程会话管理器，承接驱动底层的进程与连接状态。 */
export class ExternalBrowserSession {
  readonly authorizedTabs = new Set<string>()
  activeTabId: string | null = null

  private readonly profileDirectory: string
  private readonly headless: boolean
  private readonly scaler: ImageScaler | undefined
  private readonly pageSlots = new Map<string, Omit<ExternalPageSlot, 'tabId'>>()

  private mode: 'managed' | 'attached' | null = null
  private port: number | null = null
  private browserName: string | null = null
  private executablePath: string | null = null
  private child: ChildProcess | null = null
  private browserTransport: CdpTransport | null = null
  private connectInFlight: Promise<void> | null = null
  private sessionAbort = new AbortController()
  private activeCalls = 0
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(options: { profileDirectory: string; headless: boolean; scaler?: ImageScaler }) {
    this.profileDirectory = options.profileDirectory
    this.headless = options.headless
    this.scaler = options.scaler
  }

  getMode(): 'managed' | 'attached' | null {
    return this.mode
  }

  getBrowserName(): string | null {
    return this.browserName
  }

  isConnected(): boolean {
    return Boolean(this.browserTransport?.isAlive())
  }

  getStatus(): { connected: boolean; targetLabel: string | null } {
    const connected = this.isConnected()
    const targetLabel =
      connected && this.browserName
        ? `${this.browserName}${this.port ? ` (127.0.0.1:${this.port})` : ''}`
        : null
    return { connected, targetLabel }
  }

  beginCall(): void {
    this.clearIdleTimer()
    this.activeCalls += 1
  }

  endCall(): void {
    this.activeCalls = Math.max(0, this.activeCalls - 1)
    if (this.activeCalls === 0) this.scheduleManagedIdleStop()
  }

  scheduleManagedIdleStop(): void {
    this.clearIdleTimer()
    if (this.disposed || this.mode !== 'managed' || !this.isConnected()) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.activeCalls === 0 && this.mode === 'managed') {
        void this.stop().catch(() => {})
      }
    }, MANAGED_IDLE_STOP_MS)
    this.idleTimer.unref?.()
  }

  async ensureConnected(settings: AutomationSettings, signal?: AbortSignal): Promise<void> {
    if (this.disposed) throw new Error('外置浏览器驱动已释放')
    signal?.throwIfAborted()
    if (this.connectInFlight) await this.connectInFlight
    if (this.disposed) throw new Error('外置浏览器驱动已释放')
    signal?.throwIfAborted()
    if (this.matchesDesiredConnection(settings)) return

    const task = (async () => {
      await this.stop()
      const combined = signal
        ? AbortSignal.any([signal, this.sessionAbort.signal])
        : this.sessionAbort.signal
      if (settings.externalBrowser.mode === 'managed') {
        await this.connectManaged(settings, combined)
      } else {
        await this.connectAttached(settings, combined)
      }
    })()
    this.connectInFlight = task
    try {
      await task
    } finally {
      if (this.connectInFlight === task) this.connectInFlight = null
    }
  }

  async listPageTargets(signal?: AbortSignal): Promise<DevToolsPageTarget[]> {
    if (this.port === null) return []
    const entries = await queryLoopbackJson<DevToolsPageTarget[]>(this.port, '/json/list', signal)
    return entries.filter(item => item.type === 'page' && typeof item.id === 'string')
  }

  async createPageTarget(url: string, signal?: AbortSignal): Promise<string> {
    if (!this.browserTransport?.isAlive()) throw new Error('外置浏览器连接未就绪')
    const created = await this.browserTransport.sendCommand<{ targetId?: string }>(
      'Target.createTarget',
      { url },
      signal,
    )
    if (!created?.targetId) throw new Error('外置浏览器未能创建新标签页')
    this.authorizedTabs.add(created.targetId)
    this.activeTabId = created.targetId
    return created.targetId
  }

  async activateTarget(tabId: string, signal?: AbortSignal): Promise<void> {
    await this.browserTransport
      ?.sendCommand('Target.activateTarget', { targetId: tabId }, signal)
      .catch(() => {})
  }

  async closePageTarget(tabId: string, signal?: AbortSignal): Promise<void> {
    const slot = this.pageSlots.get(tabId)
    this.pageSlots.delete(tabId)
    this.authorizedTabs.delete(tabId)
    await slot?.engine.dispose().catch(() => {})
    await this.browserTransport
      ?.sendCommand('Target.closeTarget', { targetId: tabId }, signal)
      .catch(() => {})
    if (this.activeTabId === tabId) this.activeTabId = null
  }

  async ensurePageEngine(
    requestedTabId: string | undefined,
    settings: AutomationSettings,
    signal?: AbortSignal,
  ): Promise<ExternalPageSlot> {
    const pages = await this.listPageTargets(signal)
    let tabId = requestedTabId ?? this.activeTabId ?? undefined
    if (tabId && !pages.some(page => page.id === tabId)) tabId = undefined
    if (!tabId) {
      if (this.mode === 'managed' && pages[0]) {
        tabId = pages[0].id
        this.authorizedTabs.add(tabId)
      } else {
        // 附着模式下默认新建受管标签，不静默读取用户既有的未授权标签页。
        tabId = await this.createPageTarget('about:blank', signal)
      }
    }
    if (this.mode === 'attached' && !this.authorizedTabs.has(tabId)) {
      throw new Error('PERMISSION_DENIED：附着模式仅允许操控由 AI 新建或已明确授权的标签页')
    }
    const targetMeta =
      pages.find(page => page.id === tabId) ??
      (await this.listPageTargets(signal)).find(page => page.id === tabId)
    if (targetMeta?.url) assertExternalUrlAllowed(targetMeta.url, settings, true)
    this.activeTabId = tabId

    const existing = this.pageSlots.get(tabId)
    if (existing && existing.transport.isAlive()) return { tabId, ...existing }
    if (existing) {
      this.pageSlots.delete(tabId)
      await existing.engine.dispose().catch(() => {})
    }
    const wsUrl =
      targetMeta?.webSocketDebuggerUrl ?? `ws://127.0.0.1:${this.port}/devtools/page/${tabId}`
    const transport = await connectExternalCdpTransport(wsUrl, signal, {
      ...(this.port !== null ? { expectedPort: this.port } : {}),
      requireDevToolsPath: true,
    })
    const engine = createCdpPageEngine({
      transport,
      ...(this.scaler ? { scaler: this.scaler } : {}),
    })
    try {
      await engine.init(signal)
    } catch (error) {
      await engine.dispose().catch(() => {})
      throw error
    }
    this.pageSlots.set(tabId, { engine, transport })
    return { tabId, engine, transport }
  }

  async stop(): Promise<void> {
    this.clearIdleTimer()
    // 先中止正在进行中的连接与启动握手，避免停止期间新拉起的浏览器遗留为孤儿进程。
    this.sessionAbort.abort(new Error('外置浏览器会话已停止'))
    this.sessionAbort = new AbortController()

    const slots = [...this.pageSlots.values()]
    this.pageSlots.clear()
    this.authorizedTabs.clear()
    this.activeTabId = null
    await Promise.all(slots.map(slot => slot.engine.dispose().catch(() => {})))

    const transport = this.browserTransport
    const child = this.child
    const wasManaged = this.mode === 'managed'
    this.browserTransport = null
    this.child = null
    this.mode = null
    this.port = null
    this.browserName = null
    this.executablePath = null

    if (wasManaged && transport?.isAlive()) {
      await transport
        .sendCommand('Browser.close', {}, AbortSignal.timeout(BROWSER_CLOSE_RPC_TIMEOUT_MS))
        .catch(() => {})
    }
    await transport?.close().catch(() => {})

    // 附着模式绝不关闭用户的原始浏览器进程；仅回收应用自身拉起的托管子进程。
    if (wasManaged && child && isExternalChildAlive(child)) {
      await waitForChildExitOrKill(child)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.stop()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private matchesDesiredConnection(settings: AutomationSettings): boolean {
    const desiredMode = settings.externalBrowser.mode
    if (this.mode !== desiredMode || !this.isConnected()) return false
    if (desiredMode === 'attached') {
      return this.port === settings.externalBrowser.attachPort
    }
    const desiredExe = settings.externalBrowser.executablePath?.trim() || null
    const exeMatches = desiredExe === null || this.executablePath === desiredExe
    return isExternalChildAlive(this.child) && exeMatches
  }

  private async connectManaged(settings: AutomationSettings, signal: AbortSignal): Promise<void> {
    const resolved = resolveManagedBrowserExecutable(settings)
    const launched = await launchManagedBrowserProcess(
      resolved.executablePath,
      this.profileDirectory,
      this.headless,
      signal,
    )
    if (this.disposed || signal.aborted) {
      terminateExternalChildBestEffort(launched.child)
      throw new Error('外置浏览器连接已取消')
    }
    let transport: CdpTransport | null = null
    try {
      transport = await connectExternalCdpTransport(launched.wsUrl, signal, {
        expectedPort: launched.port,
        requireDevToolsPath: true,
      })
      if (this.disposed || signal.aborted) {
        await transport.close().catch(() => {})
        terminateExternalChildBestEffort(launched.child)
        throw new Error('外置浏览器连接已取消')
      }
      // 托管隔离浏览器与内置浏览器保持同等下载边界，默认拒绝自动文件下载。
      await transport
        .sendCommand('Browser.setDownloadBehavior', { behavior: 'deny' }, signal)
        .catch(() => {})
      this.mode = 'managed'
      this.port = launched.port
      this.browserName = resolved.name
      this.executablePath = resolved.executablePath
      this.child = launched.child
      this.browserTransport = transport
      launched.child.once('exit', () => {
        if (this.child === launched.child) void this.stop()
      })
    } catch (error) {
      await transport?.close().catch(() => {})
      terminateExternalChildBestEffort(launched.child)
      throw error
    }
  }

  private async connectAttached(settings: AutomationSettings, signal: AbortSignal): Promise<void> {
    const attachPort = settings.externalBrowser.attachPort
    if (attachPort === null) {
      throw new Error('外置浏览器附着模式未配置本机调试端口（127.0.0.1），请先在设置中填写端口号')
    }
    const version = await queryLoopbackJson<DevToolsVersionInfo>(
      attachPort,
      '/json/version',
      signal,
    )
    if (!version.webSocketDebuggerUrl) {
      throw new Error(`端口 127.0.0.1:${attachPort} 未返回合法的 DevTools WebSocket 地址`)
    }
    const transport = await connectExternalCdpTransport(version.webSocketDebuggerUrl, signal, {
      expectedPort: attachPort,
      requireDevToolsPath: true,
    })
    if (this.disposed || signal.aborted) {
      await transport.close().catch(() => {})
      throw new Error('外置浏览器连接已取消')
    }
    this.mode = 'attached'
    this.port = attachPort
    this.browserName = version.Browser ?? `Attached CDP (:${attachPort})`
    this.browserTransport = transport
  }
}
