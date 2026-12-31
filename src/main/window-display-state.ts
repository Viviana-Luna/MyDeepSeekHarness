/**
 * 桌面窗口全屏、最大化与还原状态协调器（运行在 Electron 主进程）：
 * 统一封装跨平台显示态迁移，解决 Windows 无厚边框（`thickFrame: false`）窗口在全屏期间
 * `isFullScreen()` 恒返回 false、最大化态无法直接进入全屏以及退出全屏边界丢失的问题，
 * 同时在 macOS 上等待异步 Space 动画结束后再执行全屏转最大化与圆角状态翻转。
 * 持有一次性的 macOS `leave-full-screen` 延迟最大化监听，由 `clearPendingMaximize()` 释放。
 */
import type { BrowserWindow, Event as ElectronEvent, Input, Rectangle } from 'electron'
import {
  matchElectronInput,
  resolveShortcut,
  type DesktopShortcutOverrides,
} from '../shared/shortcuts.ts'

/** 构造窗口显示态协调器所需的宿主依赖。 */
export interface WindowDisplayCoordinatorOptions {
  readonly win: BrowserWindow
  readonly platform: string
  readonly publish: () => void
  readonly onTransition: () => void
  readonly getShortcuts?: () => DesktopShortcutOverrides | undefined
  readonly isShortcutCapturing?: () => boolean
}

function captureOptionalBounds(win: BrowserWindow): Rectangle | undefined {
  return typeof win.getBounds === 'function' ? win.getBounds() : undefined
}

function restoreBoundsIfDrifted(win: BrowserWindow, expected: Rectangle): void {
  if (typeof win.getBounds !== 'function' || typeof win.setBounds !== 'function') return
  const current = win.getBounds()
  const unchanged =
    current.x === expected.x &&
    current.y === expected.y &&
    current.width === expected.width &&
    current.height === expected.height
  if (!unchanged) win.setBounds(expected)
}

/**
 * 跨平台窗口全屏与最大化状态机：
 * 对外提供统一的全屏查询、全屏/最大化切换、窗口事件回调与 Windows 全屏快捷键处理。
 */
export class WindowDisplayCoordinator {
  private latchedFullScreen: boolean
  private remaximizeAfterFullScreen = false
  private savedNormalBounds: Rectangle | undefined
  private inTransition = false
  private deferredMacMaximize: (() => void) | undefined

  constructor(private readonly options: WindowDisplayCoordinatorOptions) {
    this.latchedFullScreen = options.win.isFullScreen()
  }

  readonly isFullScreen = (): boolean => this.latchedFullScreen || this.options.win.isFullScreen()

  readonly toggleFullScreen = (): void => {
    if (this.isFullScreen()) this.exitFullScreen()
    else this.enterFullScreen()
  }

  readonly toggleMaximize = (): void => {
    const { win } = this.options
    if (!win.isResizable() || !win.isMaximizable()) throw new Error('当前窗口不能最大化')
    if (this.isFullScreen()) {
      this.leaveFullScreenToMaximize()
      return
    }
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  }

  readonly clearPendingMaximize = (): void => {
    if (this.deferredMacMaximize === undefined) return
    this.options.win.removeListener('leave-full-screen', this.deferredMacMaximize)
    this.deferredMacMaximize = undefined
  }

  readonly handleEnterFullScreen = (): void => {
    this.latchedFullScreen = true
    this.notifyIfIdle()
  }

  readonly handleLeaveFullScreen = (): void => {
    this.latchedFullScreen = false
    this.notifyIfIdle()
  }

  readonly handleMaximizeBoundary = (): void => {
    if (this.latchedFullScreen && !this.options.win.isFullScreen()) {
      this.latchedFullScreen = false
    }
    this.notifyIfIdle()
  }

  readonly handleBeforeInputEvent = (event: ElectronEvent, input: Input): void => {
    const { win, platform, getShortcuts, isShortcutCapturing } = this.options
    if (platform !== 'win32' || isShortcutCapturing?.() === true) return
    const shortcut = resolveShortcut('toggleFullscreen', getShortcuts?.(), platform)
    if (!matchElectronInput(input, shortcut, platform)) return
    event.preventDefault()
    if (typeof win.isFullScreenable === 'function' && !win.isFullScreenable()) return
    this.toggleFullScreen()
  }

  private runTransition(mutate: () => void): void {
    this.inTransition = true
    try {
      mutate()
    } finally {
      this.inTransition = false
    }
    this.options.onTransition()
    this.options.publish()
  }

  private notifyIfIdle(): void {
    if (this.inTransition) return
    this.options.onTransition()
    this.options.publish()
  }

  private enterFullScreen(): void {
    const { win, platform } = this.options
    if (typeof win.isFullScreenable === 'function' && !win.isFullScreenable()) {
      throw new Error('当前窗口不能切换全屏')
    }
    this.clearPendingMaximize()
    this.remaximizeAfterFullScreen = win.isMaximized()
    this.runTransition(() => {
      // Windows 无厚边框窗口在最大化态直接调用 setFullScreen(true) 会被系统忽略，须先还原。
      if (platform === 'win32' && win.isMaximized()) win.unmaximize()
      this.savedNormalBounds = captureOptionalBounds(win)
      // macOS 原生全屏切换异步执行，等待 enter-full-screen 事件再翻转，避免提前清零 26pt 圆角。
      if (platform === 'win32') this.latchedFullScreen = true
      win.setFullScreen(true)
    })
  }

  private exitFullScreen(): void {
    const { win, platform } = this.options
    this.clearPendingMaximize()
    const shouldRemaximize = this.remaximizeAfterFullScreen
    const normalBounds = this.savedNormalBounds
    this.remaximizeAfterFullScreen = false
    this.savedNormalBounds = undefined
    this.runTransition(() => {
      if (platform === 'win32') this.latchedFullScreen = false
      win.setFullScreen(false)
      if (platform !== 'win32') return
      if (normalBounds !== undefined) restoreBoundsIfDrifted(win, normalBounds)
      if (shouldRemaximize) win.maximize()
    })
  }

  private leaveFullScreenToMaximize(): void {
    const { win, platform } = this.options
    const normalBounds = this.savedNormalBounds
    this.remaximizeAfterFullScreen = false
    this.savedNormalBounds = undefined
    this.runTransition(() => {
      if (platform === 'win32') this.latchedFullScreen = false
      win.setFullScreen(false)
      if (platform === 'darwin') {
        this.clearPendingMaximize()
        // macOS 退出原生全屏存在异步动画窗口，等退出事件落稳后再最大化避免被系统吞掉。
        this.deferredMacMaximize = () => {
          this.deferredMacMaximize = undefined
          if (!win.isDestroyed()) win.maximize()
        }
        win.once('leave-full-screen', this.deferredMacMaximize)
        return
      }
      if (platform === 'win32' && normalBounds !== undefined) {
        restoreBoundsIfDrifted(win, normalBounds)
      }
      win.maximize()
    })
  }
}
