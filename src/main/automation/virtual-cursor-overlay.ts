/**
 * 桌面 Computer Use 紧凑型模拟 AI 光标覆盖层：运行在 Electron 主进程。
 * 使用 `240×120` 透明点击穿透浮窗呈现发光指针、点击波纹与动作标签，相比全屏透明窗大幅降低合成开销；
 * 支持多步复用、截帧期间引用计数隐身以及急停/空闲自动销毁。拥有悬浮 `BrowserWindow` 与动画定时器，由 `dispose()` 回收。
 */
import { BrowserWindow } from 'electron'
import type { LogicalRect } from './computer-use-policy.ts'

const OVERLAY_WIDTH = 240
const OVERLAY_HEIGHT = 120
const POINTER_ANCHOR_X = 28
const POINTER_ANCHOR_Y = 28
const IDLE_FADE_DELAY_MS = 2_200
const FADE_OUT_DURATION_MS = 150
const IDLE_TEARDOWN_MS = 15_000
const DRAG_FOLLOW_DELAY_MS = 80

/** 模拟 AI 光标视觉反馈事件载荷。 */
export interface VirtualCursorActionEvent {
  readonly kind: 'click' | 'drag' | 'scroll' | 'key'
  readonly x: number
  readonly y: number
  readonly toX?: number
  readonly toY?: number
  readonly deltaX?: number
  readonly deltaY?: number
  readonly clickCount?: number
  readonly button?: 'left' | 'right' | 'middle'
  readonly label: string
  readonly targetBounds?: LogicalRect
}

/** 模拟 AI 光标主进程控制器契约。 */
export interface VirtualCursorOverlayController {
  showAction(event: VirtualCursorActionEvent): Promise<void>
  setCaptureHidden(hidden: boolean): void
  hide(): void
  dispose(): void
}

const CURSOR_DOCUMENT = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>',
  `html,body{margin:0;padding:0;width:${OVERLAY_WIDTH}px;height:${OVERLAY_HEIGHT}px;`,
  'overflow:hidden;background:transparent;pointer-events:none;-webkit-user-select:none}',
  `#stage{position:relative;width:${OVERLAY_WIDTH}px;height:${OVERLAY_HEIGHT}px;opacity:0;transition:opacity 140ms ease}`,
  '#stage.visible{opacity:1}',
  '#pointer{position:absolute;left:26px;top:26px;display:block;',
  'filter:drop-shadow(0 2px 5px rgba(15,23,42,.55)) drop-shadow(0 0 6px rgba(56,189,248,.48))}',
  '#tag{position:absolute;left:44px;top:44px;display:inline-flex;align-items:center;gap:5px;',
  'padding:3px 8px;border-radius:999px;background:rgba(15,23,42,.9);',
  'border:1px solid rgba(56,189,248,.58);color:#f8fafc;',
  'font:600 11px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;',
  'white-space:nowrap;box-shadow:0 3px 10px rgba(15,23,42,.4)}',
  '.beacon{width:6px;height:6px;border-radius:50%;background:#38bdf8;box-shadow:0 0 6px #38bdf8}',
  '.ripple{position:absolute;left:28px;top:28px;width:12px;height:12px;margin:-6px 0 0 -6px;',
  'border-radius:50%;border:2px solid #38bdf8;box-shadow:0 0 8px rgba(56,189,248,.7);',
  'animation:expand 460ms cubic-bezier(.16,1,.3,1) forwards}',
  '.ripple.secondary{border-color:#f59e0b;box-shadow:0 0 8px rgba(245,158,11,.7)}',
  '@keyframes expand{0%{transform:scale(.55);opacity:.95}100%{transform:scale(3.1);opacity:0}}',
  '</style></head><body>',
  '<div id="stage"><div id="ripples"></div>',
  '<svg id="pointer" width="24" height="24" viewBox="0 0 24 24" fill="none">',
  '<path d="M2.5 2.2L19.6 11.4L12.1 13.1L8.9 20.4L2.5 2.2Z" fill="#0f172a" stroke="#38bdf8" stroke-width="1.8" stroke-linejoin="round"/>',
  '</svg><div id="tag"><span class="beacon"></span><span id="caption">AI</span></div></div>',
  '<script>(function(){',
  'var stage=document.getElementById("stage"),caption=document.getElementById("caption"),ripples=document.getElementById("ripples");',
  'function emitRing(isRight,delay){setTimeout(function(){var el=document.createElement("div");',
  'el.className=isRight?"ripple secondary":"ripple";ripples.appendChild(el);',
  'setTimeout(function(){el.remove();},480);},delay);}',
  'window.__mydshVirtualCursor={',
  'trigger:function(ev){stage.classList.add("visible");caption.textContent=ev.label||"AI";',
  'var n=ev.kind==="click"?Math.max(1,Math.min(3,ev.clickCount||1)):1;',
  'for(var i=0;i<n;i+=1)emitRing(ev.button==="right",i*95);},',
  'dismiss:function(){stage.classList.remove("visible");}};',
  '})();</script></body></html>',
].join('')

const CURSOR_DATA_URL = `data:text/html;charset=utf-8,${encodeURIComponent(CURSOR_DOCUMENT)}`

function createCursorWindow(x: number, y: number): BrowserWindow {
  const win = new BrowserWindow({
    x: Math.round(x - POINTER_ANCHOR_X),
    y: Math.round(y - POINTER_ANCHOR_Y),
    width: OVERLAY_WIDTH,
    height: OVERLAY_HEIGHT,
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
  // 使用 screen-saver 层级（macOS layer 1000），既浮于所有应用上方又被原生层窗口遮挡统计自动排除。
  win.setAlwaysOnTop(true, 'screen-saver')
  // macOS 全屏置顶必须跳过进程类型变换，防止虚拟光标浮层导致主应用从 Dock 与切换器消失。
  win.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  return win
}

function moveCursorWindow(win: BrowserWindow, x: number, y: number): void {
  // 通过 setBounds 同时锚定宽高，避免 Windows 跨不同 DPI 显示器平移透明窗口时尺寸漂移。
  win.setBounds(
    {
      x: Math.round(x - POINTER_ANCHOR_X),
      y: Math.round(y - POINTER_ANCHOR_Y),
      width: OVERLAY_WIDTH,
      height: OVERLAY_HEIGHT,
    },
    false,
  )
}

class VirtualCursorManager implements VirtualCursorOverlayController {
  private readonly headless: boolean
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  private win: BrowserWindow | null = null
  private ready: Promise<void> | null = null
  private captureHideDepth = 0
  private disposed = false

  constructor(headless: boolean) {
    this.headless = headless
  }

  async showAction(event: VirtualCursorActionEvent): Promise<void> {
    if (this.disposed || this.headless) return
    try {
      this.clearAllTimers()
      const active = await this.ensureWindowAt(event.x, event.y)
      if (!active || active.isDestroyed() || active.webContents.isDestroyed()) return

      const payload = {
        kind: event.kind,
        label: event.label,
        ...(event.clickCount !== undefined ? { clickCount: event.clickCount } : {}),
        ...(event.button !== undefined ? { button: event.button } : {}),
      }
      const script = `window.__mydshVirtualCursor?.trigger(${JSON.stringify(payload)})`
      void active.webContents.executeJavaScript(script, true).catch(() => {})

      this.scheduleIdleTeardown(active)
      const endX = event.toX ?? event.x
      const endY = event.toY ?? event.y
      if (event.kind === 'drag' && (endX !== event.x || endY !== event.y)) {
        this.scheduleTimer(DRAG_FOLLOW_DELAY_MS, () => {
          if (!this.disposed && this.win === active && !active.isDestroyed()) {
            moveCursorWindow(active, endX, endY)
          }
        })
      }
    } catch {
      // 模拟光标仅用于视觉提示，其渲染异常绝不阻断真实桌面操控执行。
    }
  }

  setCaptureHidden(hidden: boolean): void {
    this.captureHideDepth = hidden
      ? this.captureHideDepth + 1
      : Math.max(0, this.captureHideDepth - 1)
    if (this.win && !this.win.isDestroyed()) {
      this.win.setOpacity(this.captureHideDepth > 0 ? 0 : 1)
    }
  }

  hide(): void {
    this.teardownWindow()
  }

  dispose(): void {
    this.disposed = true
    this.teardownWindow()
  }

  private scheduleTimer(delayMs: number, task: () => void): void {
    const handle = setTimeout(() => {
      this.timers.delete(handle)
      task()
    }, delayMs)
    this.timers.add(handle)
  }

  private clearAllTimers(): void {
    for (const handle of this.timers) clearTimeout(handle)
    this.timers.clear()
  }

  private teardownWindow(): void {
    this.clearAllTimers()
    const current = this.win
    this.win = null
    this.ready = null
    if (current && !current.isDestroyed()) current.destroy()
  }

  private async ensureWindowAt(x: number, y: number): Promise<BrowserWindow | null> {
    if (this.disposed || this.headless) return null
    if (!this.win || this.win.isDestroyed()) {
      const created = createCursorWindow(x, y)
      this.win = created
      const loading = created.loadURL(CURSOR_DATA_URL).catch(() => {})
      this.ready = loading
      await loading
      if (this.disposed || this.win !== created || created.isDestroyed()) return null
      created.setOpacity(this.captureHideDepth > 0 ? 0 : 1)
      created.showInactive()
      return created
    }
    const existing = this.win
    if (this.ready) await this.ready
    if (this.disposed || this.win !== existing || existing.isDestroyed()) return null
    moveCursorWindow(existing, x, y)
    existing.setOpacity(this.captureHideDepth > 0 ? 0 : 1)
    if (!existing.isVisible()) existing.showInactive()
    return existing
  }

  private scheduleIdleTeardown(target: BrowserWindow): void {
    this.scheduleTimer(IDLE_FADE_DELAY_MS, () => {
      if (this.win !== target || target.isDestroyed()) return
      if (!target.webContents.isDestroyed()) {
        void target.webContents
          .executeJavaScript('window.__mydshVirtualCursor?.dismiss()', true)
          .catch(() => {})
      }
      // 预留淡出动画窗口后再隐藏浮窗，避免视觉突兀闪断。
      this.scheduleTimer(FADE_OUT_DURATION_MS, () => {
        if (this.win === target && !target.isDestroyed()) target.hide()
      })
    })
    this.scheduleTimer(IDLE_TEARDOWN_MS, () => {
      this.teardownWindow()
    })
  }
}

/** 创建轻量级模拟 AI 光标覆盖层控制器；headless 环境下自动退化为无副作用空操作。 */
export function createVirtualCursorOverlay(options?: {
  headless?: boolean
}): VirtualCursorOverlayController {
  return new VirtualCursorManager(options?.headless === true)
}
