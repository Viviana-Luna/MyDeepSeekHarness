/**
 * 桌面接管全局急停控制器与顶部悬浮状态胶囊：运行在 Electron 主进程。
 * 负责在自动化接管激活期注册跨平台急停快捷键，并在 Computer Use 期间复用轻量级顶置停止胶囊，
 * 避免每步销毁重建渲染进程引发卡顿；拥有悬浮 `BrowserWindow`、全局快捷键与延迟回收定时器，
 * 在急停、空闲超时或退出时由 `dispose()` 统一注销与销毁。
 */
import { BrowserWindow, globalShortcut, screen } from 'electron'
import {
  AUTOMATION_KILL_SWITCH_SHORTCUT,
  formatKillSwitchLabel,
  type AutomationTakeoverState,
} from '../../shared/automation.ts'

const PILL_WIDTH = 420
const PILL_HEIGHT = 42
const TOP_MARGIN_PX = 10
const COOLDOWN_HIDE_MS = 1_500
const COOLDOWN_DESTROY_MS = 12_000
const STOP_ACTION_URL = 'mydsh-stop://now'

/** 全局急停快捷键与顶部悬浮状态胶囊控制器契约。 */
export interface TakeoverOverlayController {
  sync(state: AutomationTakeoverState): void
  dispose(): void
}

const PILL_DOCUMENT = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>',
  'html,body{margin:0;padding:0;background:transparent;overflow:hidden;',
  'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-user-select:none}',
  '.bar{display:flex;align-items:center;gap:10px;height:36px;padding:0 10px 0 14px;',
  'border-radius:999px;background:rgba(20,22,28,.92);border:1px solid rgba(255,255,255,.16);',
  'color:#f4f6fa;font-size:12px;box-sizing:border-box}',
  '.pulse{width:8px;height:8px;border-radius:50%;background:#f59e0b;flex:none}',
  '.caption{max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.kbd{color:#9ca3af;font-size:11px;flex:none}',
  '.abort{display:inline-flex;align-items:center;height:24px;padding:0 10px;border-radius:999px;',
  'background:#ef4444;color:#fff;text-decoration:none;font-weight:600;font-size:11px;flex:none}',
  '.abort:hover{background:#dc2626}',
  '</style></head><body>',
  '<div class="bar"><span class="pulse"></span>',
  '<span id="caption" class="caption">AI 自动化执行中</span>',
  '<span id="kbd" class="kbd"></span>',
  `<a class="abort" href="${STOP_ACTION_URL}">停止</a></div>`,
  '<script>window.__updateTakeoverPill=function(caption,kbd){',
  'document.getElementById("caption").textContent=caption;',
  'document.getElementById("kbd").textContent=kbd;};</script>',
  '</body></html>',
].join('')

const PILL_DATA_URL = `data:text/html;charset=utf-8,${encodeURIComponent(PILL_DOCUMENT)}`

function buildPillWindow(onStopClick: () => void): BrowserWindow {
  const { workArea } = screen.getPrimaryDisplay()
  const win = new BrowserWindow({
    width: PILL_WIDTH,
    height: PILL_HEIGHT,
    x: Math.round(workArea.x + (workArea.width - PILL_WIDTH) / 2),
    y: workArea.y + TOP_MARGIN_PX,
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
  // 采用 pop-up-menu 层级（macOS layer 101），保证置顶的同时纳入原生防自锁 Z 序检查，避免 AI 误点停止按钮。
  win.setAlwaysOnTop(true, 'pop-up-menu')
  // macOS 全屏置顶必须显式跳过进程类型切换，防止主应用被降级为 Accessory 而脱离 Dock 与 Cmd+Tab 切换器。
  win.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  })
  win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault()
    if (url === STOP_ACTION_URL) onStopClick()
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  return win
}

class TakeoverOverlayManager implements TakeoverOverlayController {
  private readonly headless: boolean
  private readonly onEmergencyStop: (reason: string) => void
  private shortcutBound = false
  private active = false
  private disposed = false
  private revision = 0
  private pillWindow: BrowserWindow | null = null
  private shellReady: Promise<void> | null = null
  private hideTimer: ReturnType<typeof setTimeout> | null = null
  private destroyTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: { onEmergencyStop(reason: string): void; headless?: boolean }) {
    this.headless = options.headless === true
    this.onEmergencyStop = options.onEmergencyStop
  }

  sync(state: AutomationTakeoverState): void {
    if (this.disposed) return
    this.revision += 1
    if (!state.active) {
      this.handleDeactivated(state)
      return
    }
    this.active = true
    this.bindShortcut()
    this.presentOrUpdatePill(state)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.active = false
    this.revision += 1
    this.unbindShortcut()
    this.destroyPillWindow()
  }

  private bindShortcut(): void {
    if (this.shortcutBound || this.headless) return
    try {
      this.shortcutBound = globalShortcut.register(AUTOMATION_KILL_SWITCH_SHORTCUT, () => {
        this.onEmergencyStop('用户触发全局急停快捷键')
      })
    } catch {
      this.shortcutBound = false
    }
  }

  private unbindShortcut(): void {
    if (!this.shortcutBound) return
    this.shortcutBound = false
    try {
      globalShortcut.unregister(AUTOMATION_KILL_SWITCH_SHORTCUT)
    } catch {
      // 应用退出期间全局快捷键子系统可能已卸载，忽略重复注销异常。
    }
  }

  private cancelCooldownTimers(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer)
      this.hideTimer = null
    }
    if (this.destroyTimer) {
      clearTimeout(this.destroyTimer)
      this.destroyTimer = null
    }
  }

  private destroyPillWindow(): void {
    this.cancelCooldownTimers()
    const win = this.pillWindow
    this.pillWindow = null
    this.shellReady = null
    if (win && !win.isDestroyed()) win.destroy()
  }

  private handleDeactivated(state: AutomationTakeoverState): void {
    this.active = false
    if (state.lastStoppedReason !== null || !this.pillWindow || this.pillWindow.isDestroyed()) {
      this.unbindShortcut()
      this.destroyPillWindow()
      return
    }
    // 连续步骤之间短暂保留复温浮窗与快捷键，待浮窗实际隐藏时再解绑热键，使提示与行为一致。
    this.cancelCooldownTimers()
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null
      this.unbindShortcut()
      if (this.pillWindow && !this.pillWindow.isDestroyed()) {
        this.pillWindow.hide()
      }
    }, COOLDOWN_HIDE_MS)
    this.destroyTimer = setTimeout(() => {
      this.destroyTimer = null
      this.unbindShortcut()
      this.destroyPillWindow()
    }, COOLDOWN_DESTROY_MS)
  }

  private presentOrUpdatePill(state: AutomationTakeoverState): void {
    if (this.headless || state.kind !== 'computer-use') {
      this.destroyPillWindow()
      return
    }
    this.cancelCooldownTimers()
    const baseTitle = state.targetLabel ?? 'AI 自动化执行中'
    const caption = state.stepCount > 0 ? `${baseTitle} · 第 ${state.stepCount} 步` : baseTitle
    const hint = formatKillSwitchLabel(state.killSwitchShortcut)

    if (!this.pillWindow || this.pillWindow.isDestroyed()) {
      this.pillWindow = buildPillWindow(() => this.onEmergencyStop('用户点击悬浮停止按钮'))
      this.shellReady = this.pillWindow.loadURL(PILL_DATA_URL).catch(() => {})
    }
    const target = this.pillWindow
    const expectedRev = this.revision
    const ready = this.shellReady ?? Promise.resolve()
    const script = `window.__updateTakeoverPill?.(${JSON.stringify(caption)}, ${JSON.stringify(hint)})`

    void ready.then(() => {
      if (
        this.disposed ||
        !this.active ||
        this.revision !== expectedRev ||
        this.pillWindow !== target ||
        target.isDestroyed() ||
        target.webContents.isDestroyed()
      ) {
        return
      }
      void target.webContents.executeJavaScript(script, true).catch(() => {})
      if (!target.isVisible()) target.showInactive()
    })
  }
}

/**
 * 创建主进程桌面接管急停控制器。
 * 激活态自动注册跨平台急停热键；Computer Use 模式下附带可复用的顶栏停止胶囊，调用方在退出时调用 `dispose()`。
 */
export function createTakeoverOverlay(options: {
  onEmergencyStop(reason: string): void
  headless?: boolean
}): TakeoverOverlayController {
  return new TakeoverOverlayManager(options)
}
