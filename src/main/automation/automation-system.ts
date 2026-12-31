/**
 * 主进程自动化总控中心：运行在 Electron 主进程，统筹自动化策略读写、实时接管状态机、
 * 全局急停中断、受信任 renderer IPC 通道与后台 Runtime `automation.*` 路由分发。
 * 拥有悬浮急停控制器、活动任务取消集合及各执行驱动的释放回调，退出时由 `dispose()` 统一回收。
 */
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  AUTOMATION_CHANNELS,
  createIdleTakeoverState,
  type AutomationDetectedBrowser,
  type AutomationPermissionStatus,
  type AutomationRuntimeStatus,
  type AutomationSettings,
  type AutomationSettingsPatch,
  type AutomationTakeoverState,
} from '../../shared/automation.ts'
import { isRecord } from '../../shared/validation.ts'
import {
  createAutomationSettingsStore,
  type AutomationSettingsStore,
} from './automation-settings.ts'
import { createTakeoverOverlay, type TakeoverOverlayController } from './takeover-overlay.ts'

/** 主进程自动化执行器注册表，供内置浏览器、外置浏览器与桌面操控驱动挂载能力。 */
export interface AutomationDriverRegistry {
  callEmbeddedBrowser?(
    action: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
  ): Promise<unknown>
  callExternalBrowser?(
    action: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
  ): Promise<unknown>
  callComputerUse?(
    action: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
  ): Promise<unknown>
  detectExternalBrowsers?(): Promise<AutomationDetectedBrowser[]>
  testExternalBrowser?(settings: AutomationSettings): Promise<{
    ok: boolean
    browser: string
    targetCount: number
    mode: 'managed' | 'attached'
  }>
  externalStatus?(): { connected: boolean; targetLabel: string | null }
  checkPermissions?(): Promise<AutomationPermissionStatus>
  openPermissionSettings?(kind: 'accessibility' | 'screen-recording'): Promise<boolean>
  stopEmbedded?(): Promise<void>
  stopExternal?(): Promise<void>
  releaseInputs?(): void
  dispose?(): Promise<void>
}

/** 自动化总控主进程实例契约。 */
export interface AutomationSystemController {
  readSettings(): AutomationSettings
  updateSettings(patch: AutomationSettingsPatch): AutomationSettings
  getTakeoverState(): AutomationTakeoverState
  stopTakeover(reason?: string): Promise<void>
  handleRuntimeCall(
    method: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>
  attachWindow(options: {
    window: BrowserWindow
    assertSender(event: IpcMainInvokeEvent): void
  }): () => void
  registerDrivers(drivers: Partial<AutomationDriverRegistry>): void
  dispose(): Promise<void>
}

type ActiveTakeoverKind = Exclude<AutomationTakeoverState['kind'], null>

interface ActiveTaskDescriptor {
  readonly kind: ActiveTakeoverKind
  readonly sessionId: string | null
  readonly targetLabel: string
}

const IPC_INVOKE_CHANNELS = [
  AUTOMATION_CHANNELS.readSettings,
  AUTOMATION_CHANNELS.updateSettings,
  AUTOMATION_CHANNELS.status,
  AUTOMATION_CHANNELS.stopTakeover,
  AUTOMATION_CHANNELS.checkPermissions,
  AUTOMATION_CHANNELS.openPermissionSettings,
  AUTOMATION_CHANNELS.detectBrowsers,
  AUTOMATION_CHANNELS.testExternalBrowser,
] as const

const EMBEDDED_PREFIX = 'automation.browser.embedded.'
const EXTERNAL_PREFIX = 'automation.browser.external.'
const COMPUTER_PREFIX = 'automation.computer.'

function buildFallbackPermissionStatus(): AutomationPermissionStatus {
  const platform =
    process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'other'
  return {
    platform,
    supported: platform === 'darwin' || platform === 'win32',
    nativeLoaded: false,
    accessibility: false,
    screenRecording: false,
    note:
      platform === 'other' ? '桌面操控目前仅支持 macOS 与 Windows。' : '尚未加载桌面操控原生模块。',
  }
}

function resolveTaskDescriptor(
  method: string,
  payload: Record<string, unknown>,
): ActiveTaskDescriptor {
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : null
  const customLabel =
    typeof payload.targetLabel === 'string' && payload.targetLabel.length > 0
      ? payload.targetLabel
      : null
  if (method.startsWith(EMBEDDED_PREFIX)) {
    return { kind: 'embedded-browser', sessionId, targetLabel: customLabel ?? '内置浏览器' }
  }
  if (method.startsWith(EXTERNAL_PREFIX)) {
    return { kind: 'external-browser', sessionId, targetLabel: customLabel ?? '外置浏览器' }
  }
  return { kind: 'computer-use', sessionId, targetLabel: customLabel ?? '桌面操控' }
}

function clearAutomationIpcHandlers(): void {
  for (const channel of IPC_INVOKE_CHANNELS) {
    ipcMain.removeHandler(channel)
  }
}

class TakeoverTracker {
  private readonly activeTasks = new Map<AbortController, ActiveTaskDescriptor>()
  private readonly onStateChange: (snapshot: AutomationTakeoverState) => void
  private current: AutomationTakeoverState = createIdleTakeoverState()

  constructor(onStateChange: (snapshot: AutomationTakeoverState) => void) {
    this.onStateChange = onStateChange
  }

  snapshot(): AutomationTakeoverState {
    return { ...this.current }
  }

  enter(
    descriptor: ActiveTaskDescriptor,
    callerSignal: AbortSignal,
  ): { combinedSignal: AbortSignal; release: () => void } {
    const taskController = new AbortController()
    this.activeTasks.set(taskController, descriptor)
    const nextStep = this.current.kind === descriptor.kind ? this.current.stepCount + 1 : 1
    this.current = {
      active: true,
      kind: descriptor.kind,
      sessionId: descriptor.sessionId,
      targetLabel: descriptor.targetLabel,
      stepCount: nextStep,
      killSwitchShortcut: this.current.killSwitchShortcut,
      lastStoppedReason: null,
    }
    this.emit()
    return {
      combinedSignal: AbortSignal.any([callerSignal, taskController.signal]),
      release: () => {
        this.activeTasks.delete(taskController)
        this.reconcileAfterRelease()
      },
    }
  }

  abortTasks(reason: string, onlyKind?: ActiveTakeoverKind): void {
    const stopError = new Error(`AUTOMATION_STOPPED：${reason}`)
    for (const [controller, meta] of this.activeTasks) {
      if (!onlyKind || meta.kind === onlyKind) {
        this.activeTasks.delete(controller)
        controller.abort(stopError)
      }
    }
    if (!onlyKind || this.activeTasks.size === 0) {
      this.current = { ...createIdleTakeoverState(), lastStoppedReason: reason }
      this.emit()
      return
    }
    this.reconcileAfterRelease()
  }

  private reconcileAfterRelease(): void {
    const latest = [...this.activeTasks.values()].at(-1)
    if (latest) {
      this.current = {
        ...this.current,
        active: true,
        kind: latest.kind,
        sessionId: latest.sessionId,
        targetLabel: latest.targetLabel,
      }
      this.emit()
      return
    }
    if (this.current.active) {
      this.current = { ...this.current, active: false }
      this.emit()
    }
  }

  private emit(): void {
    this.onStateChange(this.snapshot())
  }
}

class AutomationSystemHub implements AutomationSystemController {
  private readonly store: AutomationSettingsStore
  private readonly drivers: AutomationDriverRegistry = {}
  private readonly disposers: Array<() => Promise<void>> = []
  private readonly overlay: TakeoverOverlayController
  private readonly tracker: TakeoverTracker
  private hostWindow: BrowserWindow | null = null
  private ipcInstalled = false
  private disposed = false

  constructor(options: { settingsPath: string; headless?: boolean }) {
    this.store = createAutomationSettingsStore(options.settingsPath)
    this.overlay = createTakeoverOverlay({
      headless: options.headless ?? false,
      onEmergencyStop: reason => {
        void this.stopTakeover(reason)
      },
    })
    this.tracker = new TakeoverTracker(state => {
      this.overlay.sync(state)
      this.pushToRenderer(AUTOMATION_CHANNELS.stateChanged, state)
    })
  }

  readSettings(): AutomationSettings {
    return this.store.read()
  }

  updateSettings(patch: AutomationSettingsPatch): AutomationSettings {
    const next = this.store.update(patch)
    if (!next.embeddedBrowser.enabled) {
      void this.stopByKind('用户已关闭内置浏览器控制', 'embedded-browser')
      void this.drivers.stopEmbedded?.().catch(() => {})
    }
    if (!next.externalBrowser.enabled) {
      void this.stopByKind('用户已关闭外置浏览器控制', 'external-browser')
      void this.drivers.stopExternal?.().catch(() => {})
    }
    if (!next.computerUse.enabled) {
      void this.stopByKind('用户已关闭桌面操控', 'computer-use')
    }
    this.pushToRenderer(AUTOMATION_CHANNELS.settingsChanged, next)
    return next
  }

  getTakeoverState(): AutomationTakeoverState {
    return this.tracker.snapshot()
  }

  async stopTakeover(reason = '用户已停止自动化接管'): Promise<void> {
    this.tracker.abortTasks(reason)
    this.drivers.releaseInputs?.()
  }

  registerDrivers(partial: Partial<AutomationDriverRegistry>): void {
    const { dispose, ...rest } = partial
    Object.assign(this.drivers, rest)
    if (dispose) this.disposers.push(dispose)
  }

  attachWindow(options: {
    window: BrowserWindow
    assertSender(event: IpcMainInvokeEvent): void
  }): () => void {
    this.hostWindow = options.window
    if (this.ipcInstalled) clearAutomationIpcHandlers()
    this.ipcInstalled = true
    this.installIpcHandlers(options.assertSender)
    return () => {
      if (this.ipcInstalled) {
        this.ipcInstalled = false
        clearAutomationIpcHandlers()
      }
      if (this.hostWindow === options.window) this.hostWindow = null
    }
  }

  async handleRuntimeCall(
    method: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (this.disposed) throw new Error('自动化服务已关闭')
    if (method === 'automation.status') return this.buildRuntimeStatus()
    if (method === 'automation.stop') {
      const reason = typeof payload.reason === 'string' ? payload.reason : '运行任务请求停止'
      await this.stopTakeover(reason)
      return { stopped: true }
    }
    if (method === 'automation.browser.status') {
      return this.buildBrowserStatus()
    }
    return this.dispatchDriverCall(method, payload, signal)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    await this.stopTakeover('应用正在退出')
    this.overlay.dispose()
    if (this.ipcInstalled) {
      this.ipcInstalled = false
      clearAutomationIpcHandlers()
    }
    this.hostWindow = null
    const cleanup = this.disposers.splice(0).map(fn => fn().catch(() => {}))
    await Promise.all(cleanup)
  }

  private async stopByKind(reason: string, kind: ActiveTakeoverKind): Promise<void> {
    this.tracker.abortTasks(reason, kind)
    if (kind === 'computer-use') this.drivers.releaseInputs?.()
  }

  private pushToRenderer(channel: string, payload: unknown): void {
    const win = this.hostWindow
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload)
    }
  }

  private async buildRuntimeStatus(): Promise<AutomationRuntimeStatus> {
    const external = this.drivers.externalStatus?.() ?? { connected: false, targetLabel: null }
    const permissions = this.drivers.checkPermissions
      ? await this.drivers.checkPermissions()
      : buildFallbackPermissionStatus()
    return {
      settings: this.store.read(),
      takeover: this.tracker.snapshot(),
      permissions,
      externalConnected: external.connected,
      externalTargetLabel: external.targetLabel,
    }
  }

  private buildBrowserStatus(): Record<string, unknown> {
    const settings = this.store.read()
    const external = this.drivers.externalStatus?.() ?? { connected: false, targetLabel: null }
    return {
      embedded: settings.embeddedBrowser,
      external: {
        ...settings.externalBrowser,
        connected: external.connected,
        targetLabel: external.targetLabel,
      },
      takeover: this.tracker.snapshot(),
    }
  }

  private async dispatchDriverCall(
    method: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const settings = this.store.read()
    if (method.startsWith(EMBEDDED_PREFIX)) {
      if (!settings.embeddedBrowser.enabled) {
        throw new Error(
          'PERMISSION_DENIED：内置浏览器控制已关闭，请在「设置 → 浏览器与桌面操控」中开启',
        )
      }
      const invoke = this.drivers.callEmbeddedBrowser
      if (!invoke) throw new Error('内置浏览器自动化驱动尚未就绪')
      const action = method.slice(EMBEDDED_PREFIX.length)
      return this.runTracked(method, payload, signal, combined =>
        invoke(action, payload, combined, settings),
      )
    }
    if (method.startsWith(EXTERNAL_PREFIX)) {
      if (!settings.externalBrowser.enabled) {
        throw new Error(
          'PERMISSION_DENIED：外置浏览器控制已关闭，请在「设置 → 浏览器与桌面操控」中开启',
        )
      }
      const invoke = this.drivers.callExternalBrowser
      if (!invoke) throw new Error('外置浏览器自动化驱动尚未就绪')
      const action = method.slice(EXTERNAL_PREFIX.length)
      return this.runTracked(method, payload, signal, combined =>
        invoke(action, payload, combined, settings),
      )
    }
    if (method.startsWith(COMPUTER_PREFIX)) {
      const action = method.slice(COMPUTER_PREFIX.length)
      if (action !== 'status' && !settings.computerUse.enabled) {
        throw new Error(
          'PERMISSION_DENIED：桌面 Computer Use 已关闭，请在「设置 → 浏览器与桌面操控」中开启',
        )
      }
      const invoke = this.drivers.callComputerUse
      if (!invoke) throw new Error('桌面 Computer Use 驱动尚未就绪')
      return this.runTracked(method, payload, signal, combined =>
        invoke(action, payload, combined, settings),
      )
    }
    throw new Error(`未知的自动化操作：${method}`)
  }

  private async runTracked<T>(
    method: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    work: (combinedSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.disposed) throw new Error('自动化服务已关闭')
    signal.throwIfAborted()
    // 桌面状态探测不触发接管态，避免仅查询权限时弹出悬浮急停胶囊。
    if (method === 'automation.computer.status') return work(signal)
    const { combinedSignal, release } = this.tracker.enter(
      resolveTaskDescriptor(method, payload),
      signal,
    )
    try {
      return await work(combinedSignal)
    } finally {
      release()
    }
  }

  private installIpcHandlers(assertSender: (event: IpcMainInvokeEvent) => void): void {
    ipcMain.handle(AUTOMATION_CHANNELS.readSettings, event => {
      assertSender(event)
      return this.store.read()
    })
    ipcMain.handle(AUTOMATION_CHANNELS.updateSettings, (event, patch: unknown) => {
      assertSender(event)
      if (!isRecord(patch)) throw new Error('自动化配置更新参数必须是对象')
      return this.updateSettings(patch as AutomationSettingsPatch)
    })
    ipcMain.handle(AUTOMATION_CHANNELS.status, event => {
      assertSender(event)
      return this.buildRuntimeStatus()
    })
    ipcMain.handle(AUTOMATION_CHANNELS.stopTakeover, async event => {
      assertSender(event)
      await this.stopTakeover('用户在界面点击停止接管')
      return this.getTakeoverState()
    })
    ipcMain.handle(AUTOMATION_CHANNELS.checkPermissions, event => {
      assertSender(event)
      return this.drivers.checkPermissions
        ? this.drivers.checkPermissions()
        : buildFallbackPermissionStatus()
    })
    ipcMain.handle(AUTOMATION_CHANNELS.openPermissionSettings, (event, kind: unknown) => {
      assertSender(event)
      if (kind !== 'accessibility' && kind !== 'screen-recording') {
        throw new Error('不支持的系统权限项')
      }
      return this.drivers.openPermissionSettings ? this.drivers.openPermissionSettings(kind) : false
    })
    ipcMain.handle(AUTOMATION_CHANNELS.detectBrowsers, event => {
      assertSender(event)
      return this.drivers.detectExternalBrowsers ? this.drivers.detectExternalBrowsers() : []
    })
    ipcMain.handle(AUTOMATION_CHANNELS.testExternalBrowser, event => {
      assertSender(event)
      if (!this.drivers.testExternalBrowser) throw new Error('外置浏览器驱动尚未就绪')
      return this.drivers.testExternalBrowser(this.store.read())
    })
  }
}

/** 创建主进程自动化总控实例；主窗口就绪后调用 `attachWindow` 挂载 IPC 通道。 */
export function createAutomationSystem(options: {
  settingsPath: string
  headless?: boolean
}): AutomationSystemController {
  return new AutomationSystemHub(options)
}
