/**
 * macOS 长按 Command+Q 退出协调器与悬浮提示胶囊：运行在 Electron 主进程。
 * 短按 ⌘Q 时居中弹出高对比度提示胶囊并在松手后短暂停留淡出，连续按住达到阈值后触发优雅退出；
 * 菜单栏鼠标点击「退出」或系统菜单事件不经过长按延迟，直接走原有退出流程。
 */
import { BrowserWindow, screen } from 'electron'
import { PRODUCT_NAME } from '../../shared/product.ts'
import { installCommandQMonitor, type CommandQMonitorPhase } from '../window-controls.ts'

/** 长按 ⌘Q 触发退出的默认按住时长（毫秒）。 */
export const HOLD_TO_QUIT_DURATION_MS = 800

/** 短按松手后提示胶囊额外停留的时长（毫秒）。 */
export const HOLD_TO_QUIT_HINT_LINGER_MS = 1_100

/** 无原生监听回退模式下连续按 ⌘Q 确认退出的时间窗口（毫秒）。 */
export const FALLBACK_DOUBLE_PRESS_WINDOW_MS = 1_200

const HUD_WIDTH = 320
const HUD_HEIGHT = 92
const HUD_FADE_OUT_MS = 180
const HUD_IDLE_DESTROY_MS = 15_000

/** 长按退出提示浮层的当前渲染阶段。 */
export interface HoldToQuitHudState {
  readonly phase: 'holding' | 'hint' | 'hidden'
  readonly durationMs: number
}

/** 创建长按 ⌘Q 退出状态机的配置项。 */
export interface HoldToQuitStateMachineOptions {
  readonly isEnabled: () => boolean
  readonly onStateChange: (state: HoldToQuitHudState) => void
  readonly onTriggerQuit: () => void
  readonly holdDurationMs?: number | undefined
  readonly lingerDurationMs?: number | undefined
  readonly fallbackWindowMs?: number | undefined
  readonly setTimer?: ((callback: () => void, delayMs: number) => unknown) | undefined
  readonly clearTimer?: ((handle: unknown) => void) | undefined
}

/** 长按 ⌘Q 退出状态机对外暴露的事件处理接口。 */
export interface HoldToQuitStateMachine {
  handleNativeEvent(phase: CommandQMonitorPhase): boolean
  handleMenuQuitClick(triggeredByAccelerator: boolean): void
  dispose(): void
}

/** 安装 macOS 长按 ⌘Q 退出保护的入参。 */
export interface MacHoldToQuitOptions {
  readonly window: BrowserWindow
  readonly headless: boolean
  readonly isQuitting: () => boolean
  readonly isShortcutCapturing: () => boolean
  readonly isDark: () => boolean
  readonly onRequestQuit: () => void
}

/** macOS 长按 ⌘Q 退出控制器。 */
export interface MacHoldToQuitController {
  handleMenuQuitClick(triggeredByAccelerator: boolean): void
  dispose(): void
}

interface HoldToQuitOverlay {
  sync(state: HoldToQuitHudState): void
  dispose(): void
}

interface MachineState {
  disposed: boolean
  holding: boolean
  latched: boolean
  fallbackArmed: boolean
  holdTimer: unknown
  lingerTimer: unknown
}

const HUD_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
  html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;-webkit-user-select:none;pointer-events:none}
  .pill{position:relative;overflow:hidden;display:inline-flex;align-items:center;justify-content:center;padding:13px 26px;border-radius:16px;font-size:17px;font-weight:500;letter-spacing:.01em;line-height:1.25;white-space:nowrap;color:#f3f4f6;background:rgba(36,37,41,.94);border:1px solid rgba(255,255,255,.15);box-shadow:0 12px 32px rgba(0,0,0,.42),inset 0 1px 0 rgba(255,255,255,.08);opacity:0;transform:scale(.96);transition:opacity 140ms ease-out,transform 140ms ease-out}
  .pill[data-theme="light"]{color:#181a20;background:rgba(248,249,252,.95);border:1px solid rgba(15,23,42,.12);box-shadow:0 12px 28px rgba(15,23,42,.18),inset 0 1px 0 rgba(255,255,255,.85)}
  .pill[data-visible="true"]{opacity:1;transform:scale(1)}
  .bar{position:absolute;left:14px;right:14px;bottom:4px;height:2px;border-radius:999px;background:rgba(255,255,255,.72);transform-origin:left center;transform:scaleX(0);opacity:0}
  .pill[data-theme="light"] .bar{background:rgba(15,23,42,.55)}
</style></head><body>
  <div id="pill" class="pill" data-theme="dark" data-visible="false"><span id="label"></span><span id="bar" class="bar"></span></div>
  <script>
    window.__setHoldQuit=function(phase,durationMs,isDark,labelText){
      var pill=document.getElementById('pill');
      var label=document.getElementById('label');
      var bar=document.getElementById('bar');
      if(!pill||!label||!bar)return;
      pill.dataset.theme=isDark?'dark':'light';
      label.textContent=labelText;
      if(phase==='hidden'){
        pill.dataset.visible='false';
        bar.style.transition='none';
        bar.style.opacity='0';
        bar.style.transform='scaleX(0)';
        return;
      }
      pill.dataset.visible='true';
      if(phase==='holding'&&durationMs>0){
        bar.style.transition='none';
        bar.style.opacity='1';
        bar.style.transform='scaleX(0)';
        void bar.offsetWidth;
        bar.style.transition='transform '+durationMs+'ms linear';
        bar.style.transform='scaleX(1)';
      }else{
        bar.style.transition='none';
        bar.style.opacity='0';
        bar.style.transform='scaleX(0)';
      }
    };
  </script>
</body></html>`

function clearMachineTimers(state: MachineState, clearTimer: (handle: unknown) => void): void {
  if (state.holdTimer !== null) {
    clearTimer(state.holdTimer)
    state.holdTimer = null
  }
  if (state.lingerTimer !== null) {
    clearTimer(state.lingerTimer)
    state.lingerTimer = null
  }
}

function createMachineState(): MachineState {
  return {
    disposed: false,
    holding: false,
    latched: false,
    fallbackArmed: false,
    holdTimer: null,
    lingerTimer: null,
  }
}

function resetMachineFlags(state: MachineState, clearTimer: (handle: unknown) => void): void {
  clearMachineTimers(state, clearTimer)
  state.holding = false
  state.latched = false
  state.fallbackArmed = false
}

function defaultSetTimer(callback: () => void, ms: number): unknown {
  return setTimeout(callback, ms)
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>)
}

/** 创建纯状态机管理长按 ⌘Q 计时、短按提示与菜单点击回退逻辑。 */
export function createHoldToQuitStateMachine(
  options: HoldToQuitStateMachineOptions,
): HoldToQuitStateMachine {
  const holdDurationMs = options.holdDurationMs ?? HOLD_TO_QUIT_DURATION_MS
  const lingerDurationMs = options.lingerDurationMs ?? HOLD_TO_QUIT_HINT_LINGER_MS
  const fallbackWindowMs = options.fallbackWindowMs ?? FALLBACK_DOUBLE_PRESS_WINDOW_MS
  const setTimer = options.setTimer ?? defaultSetTimer
  const clearTimer = options.clearTimer ?? defaultClearTimer
  const state = createMachineState()
  const emitHidden = (): void => options.onStateChange({ phase: 'hidden', durationMs: 0 })

  const startHolding = (): boolean => {
    if (state.disposed || !options.isEnabled()) return false
    resetMachineFlags(state, clearTimer)
    state.holding = true
    options.onStateChange({ phase: 'holding', durationMs: holdDurationMs })
    state.holdTimer = setTimer(() => {
      state.holdTimer = null
      if (state.disposed) return
      state.holding = false
      emitHidden()
      if (!options.isEnabled()) return
      // 退出触发后锁存本次按键周期，防止关闭确认弹窗阻塞退出期间系统自动重复事件反复重开 HUD。
      state.latched = true
      options.onTriggerQuit()
    }, holdDurationMs)
    return true
  }

  const cancelHolding = (): boolean => {
    if (state.latched) {
      state.latched = false
      return true
    }
    if (!state.holding) return false
    state.holding = false
    clearMachineTimers(state, clearTimer)
    options.onStateChange({ phase: 'hint', durationMs: 0 })
    state.lingerTimer = setTimer(() => {
      state.lingerTimer = null
      if (!state.disposed) emitHidden()
    }, lingerDurationMs)
    return true
  }

  return {
    handleNativeEvent(phase) {
      if (state.disposed) return false
      if (phase === 'down') return startHolding()
      if (phase === 'repeat') return state.holding || state.latched ? true : startHolding()
      return cancelHolding()
    },
    handleMenuQuitClick(triggeredByAccelerator) {
      if (state.disposed) return
      if (!triggeredByAccelerator || (options.isEnabled() && state.fallbackArmed)) {
        resetMachineFlags(state, clearTimer)
        emitHidden()
        options.onTriggerQuit()
        return
      }
      if (!options.isEnabled()) return
      clearMachineTimers(state, clearTimer)
      state.fallbackArmed = true
      options.onStateChange({ phase: 'hint', durationMs: 0 })
      state.lingerTimer = setTimer(() => {
        state.lingerTimer = null
        state.fallbackArmed = false
        if (!state.disposed) emitHidden()
      }, fallbackWindowMs)
    },
    dispose() {
      if (state.disposed) return
      state.disposed = true
      resetMachineFlags(state, clearTimer)
      emitHidden()
    },
  }
}

function resolveHudBounds(primaryWindow: BrowserWindow): Electron.Rectangle {
  const anchor =
    !primaryWindow.isDestroyed() && primaryWindow.isVisible() && !primaryWindow.isMinimized()
      ? primaryWindow.getBounds()
      : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  return {
    x: Math.round(anchor.x + (anchor.width - HUD_WIDTH) / 2),
    y: Math.round(anchor.y + anchor.height * 0.44 - HUD_HEIGHT / 2),
    width: HUD_WIDTH,
    height: HUD_HEIGHT,
  }
}

function createHudWindow(bounds: Electron.Rectangle): BrowserWindow {
  const win = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  win.setIgnoreMouseEvents(true)
  win.setAlwaysOnTop(true, 'pop-up-menu')
  // 跳过 macOS 进程类型变换，避免悬浮提示窗把主应用从 Regular 误切为 Accessory（从 Dock / Cmd+Tab / Switch 消失）。
  win.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  })
  win.webContents.on('will-navigate', event => event.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  return win
}

interface OverlayRuntime {
  readonly window: BrowserWindow
  readonly headless: boolean
  readonly isDark: () => boolean
  readonly labelText: string
  win: BrowserWindow | null
  readyPromise: Promise<void> | null
  hideTimer: ReturnType<typeof setTimeout> | null
  destroyTimer: ReturnType<typeof setTimeout> | null
  generation: number
  disposed: boolean
}

function clearOverlayTimers(rt: OverlayRuntime): void {
  if (rt.hideTimer !== null) {
    clearTimeout(rt.hideTimer)
    rt.hideTimer = null
  }
  if (rt.destroyTimer !== null) {
    clearTimeout(rt.destroyTimer)
    rt.destroyTimer = null
  }
}

function destroyOverlayWindow(rt: OverlayRuntime): void {
  clearOverlayTimers(rt)
  const current = rt.win
  rt.win = null
  rt.readyPromise = null
  if (current !== null && !current.isDestroyed()) current.destroy()
}

function applyOverlayScript(
  rt: OverlayRuntime,
  target: BrowserWindow,
  state: HoldToQuitHudState,
): void {
  if (target.isDestroyed() || target.webContents.isDestroyed()) return
  const script = `window.__setHoldQuit?.(${JSON.stringify(state.phase)}, ${String(state.durationMs)}, ${JSON.stringify(rt.isDark())}, ${JSON.stringify(rt.labelText)})`
  void target.webContents.executeJavaScript(script, true).catch(() => undefined)
}

function showOverlayWindow(rt: OverlayRuntime, state: HoldToQuitHudState, gen: number): void {
  const bounds = resolveHudBounds(rt.window)
  if (rt.win === null || rt.win.isDestroyed()) {
    rt.win = createHudWindow(bounds)
    const url = `data:text/html;charset=utf-8,${encodeURIComponent(HUD_HTML)}`
    rt.readyPromise = rt.win.loadURL(url).catch(() => undefined)
  } else {
    rt.win.setBounds(bounds)
  }
  const target = rt.win
  void (rt.readyPromise ?? Promise.resolve()).then(() => {
    if (rt.disposed || gen !== rt.generation || rt.win !== target || target.isDestroyed()) return
    applyOverlayScript(rt, target, state)
    if (!target.isVisible()) target.showInactive()
  })
}

function createHoldToQuitOverlay(options: {
  readonly window: BrowserWindow
  readonly headless: boolean
  readonly isDark: () => boolean
}): HoldToQuitOverlay {
  const rt: OverlayRuntime = {
    ...options,
    labelText: `长按 ⌘Q 退出 ${PRODUCT_NAME}`,
    win: null,
    readyPromise: null,
    hideTimer: null,
    destroyTimer: null,
    generation: 0,
    disposed: false,
  }
  return {
    sync(state) {
      if (rt.disposed || rt.headless) return
      rt.generation += 1
      clearOverlayTimers(rt)
      if (state.phase === 'hidden') {
        if (rt.win === null || rt.win.isDestroyed()) return
        applyOverlayScript(rt, rt.win, state)
        rt.hideTimer = setTimeout(() => {
          rt.hideTimer = null
          if (rt.win !== null && !rt.win.isDestroyed()) rt.win.hide()
        }, HUD_FADE_OUT_MS)
        rt.destroyTimer = setTimeout(() => {
          rt.destroyTimer = null
          destroyOverlayWindow(rt)
        }, HUD_IDLE_DESTROY_MS)
        return
      }
      showOverlayWindow(rt, state, rt.generation)
    },
    dispose() {
      if (rt.disposed) return
      rt.disposed = true
      rt.generation += 1
      destroyOverlayWindow(rt)
    },
  }
}

/** 在 macOS 上挂载长按 ⌘Q 退出拦截与提示浮层；其他平台直接透传立即退出。 */
export function installMacHoldToQuit(options: MacHoldToQuitOptions): MacHoldToQuitController {
  if (process.platform !== 'darwin') {
    return {
      handleMenuQuitClick: () => options.onRequestQuit(),
      dispose: () => undefined,
    }
  }
  const overlay = createHoldToQuitOverlay({
    window: options.window,
    headless: options.headless,
    isDark: options.isDark,
  })
  const machine = createHoldToQuitStateMachine({
    isEnabled: () => !options.isQuitting() && !options.isShortcutCapturing(),
    onStateChange: state => overlay.sync(state),
    onTriggerQuit: options.onRequestQuit,
  })
  const uninstallMonitor = options.headless
    ? null
    : installCommandQMonitor(phase => machine.handleNativeEvent(phase))

  return {
    handleMenuQuitClick: triggeredByAccelerator =>
      machine.handleMenuQuitClick(triggeredByAccelerator),
    dispose() {
      uninstallMonitor?.()
      machine.dispose()
      overlay.dispose()
    },
  }
}
