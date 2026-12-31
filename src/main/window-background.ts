/**
 * 跨平台桌面窗口原生圆角与背景合成装配器（运行在 Electron 主进程）：
 * - Windows：统一协调 26 DIP 窗口点击区域（`window-shape.ts`）、DirectComposition 矢量圆角背景视觉
 *   （`window-background.node`）与 8 向边框缩放子类化（`window-resize.ts`）；
 * - macOS：通过 `window-controls.ts` 为透明窗口维护 26pt 连续超椭圆圆角（`kCACornerCurveContinuous`），
 *   并在全屏切换时自动归零与恢复。
 * 持有原生视觉对象、窗口事件监听与缩放子类化资源，由 `dispose()` 保证全部按序释放。
 */
import { createRequire } from 'node:module'
import type { BrowserWindow } from 'electron'
import { DESKTOP_WINDOW_CORNER_RADIUS, type DesktopCanvasClip } from '../shared/window.ts'
import { disposeMacWindowCornerRadius, setMacWindowCornerRadius } from './window-controls.ts'
import { installWindowResize } from './window-resize.ts'
import { installWindowShape, type WindowShapeController } from './window-shape.ts'

/** 安装跨平台窗口圆角与背景合成控制器时的可选回调。 */
export interface WindowBackgroundOptions {
  readonly readFullScreen?: () => boolean
  readonly onShapeChanged?: () => void
}

/** 跨平台窗口圆角与背景合成控制器对外句柄。 */
export interface WindowBackgroundController {
  setEnabled(value: boolean): void
  refreshShape(): void
  dispose(): void
  readCornerRadius(): number
  readClip(): DesktopCanvasClip | undefined
}

interface NativeBackdropAddon {
  readonly update: (
    handle: Buffer,
    radius: number,
    logicalWidth: number,
  ) => DesktopCanvasClip | undefined
  readonly dispose: (handle: Buffer) => void
}

interface MacCornerSyncHandle {
  refresh(): void
  dispose(): void
}

interface WindowsBackdropBridge {
  enable(radius: number, logicalWidth: number): void
  sync(radius: number, logicalWidth: number): void
  release(): void
  readClip(): DesktopCanvasClip | undefined
}

function runAllCleanupSteps(steps: readonly (() => void)[]): void {
  let firstError: unknown
  let hasError = false
  for (const step of steps) {
    try {
      step()
    } catch (error) {
      if (!hasError) {
        firstError = error
        hasError = true
      }
    }
  }
  if (hasError) throw firstError
}

function createMacCornerCoordinator(
  win: BrowserWindow,
  readFullScreen?: () => boolean,
): MacCornerSyncHandle {
  let disposed = false

  const applyRadius = (isFullScreen: boolean): void => {
    if (disposed || win.isDestroyed()) return
    try {
      setMacWindowCornerRadius(win, isFullScreen ? 0 : DESKTOP_WINDOW_CORNER_RADIUS)
    } catch (error) {
      console.warn('应用 macOS 连续窗口圆角失败，已保留系统默认圆角：', error)
    }
  }

  const refresh = (): void => {
    if (disposed || win.isDestroyed()) return
    applyRadius(readFullScreen?.() ?? win.isFullScreen())
  }

  const handleEnterFullScreen = (): void => {
    applyRadius(true)
  }

  const handleLeaveFullScreen = (): void => {
    // 原生 leave-full-screen 到达时以窗口真实全屏态为准，防止外部锁存状态晚一步清零把圆角误覆写为 0。
    applyRadius(win.isFullScreen())
  }

  win.on('enter-full-screen', handleEnterFullScreen)
  win.on('leave-full-screen', handleLeaveFullScreen)
  refresh()

  return {
    refresh,
    dispose(): void {
      if (disposed) return
      disposed = true
      win.removeListener('enter-full-screen', handleEnterFullScreen)
      win.removeListener('leave-full-screen', handleLeaveFullScreen)
      try {
        disposeMacWindowCornerRadius(win)
      } catch (error) {
        console.warn('释放 macOS 窗口圆角监听失败：', error)
      }
    },
  }
}

function createWindowsBackdropBridge(
  win: BrowserWindow,
  onFailure: (error: unknown) => void,
  onDisableAntialiasing: () => void,
): WindowsBackdropBridge {
  let addon: NativeBackdropAddon | undefined
  let windowHandle: Buffer | undefined
  let enabled = false
  let currentClip: DesktopCanvasClip | undefined

  const ensureBinding = (): { readonly addon: NativeBackdropAddon; readonly handle: Buffer } => {
    addon ??= createRequire(import.meta.url)('./window-background.node') as NativeBackdropAddon
    windowHandle ??= win.getNativeWindowHandle()
    return { addon, handle: windowHandle }
  }

  const release = (): void => {
    enabled = false
    currentClip = undefined
    try {
      if (addon !== undefined && windowHandle !== undefined) addon.dispose(windowHandle)
    } finally {
      onDisableAntialiasing()
    }
  }

  const releaseSafely = (): void => {
    try {
      release()
    } catch (cleanupError) {
      console.warn('释放 Windows 背景失败：', cleanupError)
    }
  }

  return {
    enable(radius: number, logicalWidth: number): void {
      try {
        if (logicalWidth > 0) {
          const binding = ensureBinding()
          currentClip = binding.addon.update(binding.handle, radius, logicalWidth)
        }
        enabled = true
      } catch (error) {
        releaseSafely()
        throw error
      }
    },
    sync(radius: number, logicalWidth: number): void {
      if (!enabled || logicalWidth <= 0 || win.isDestroyed()) return
      try {
        const binding = ensureBinding()
        currentClip = binding.addon.update(binding.handle, radius, logicalWidth)
      } catch (error) {
        if (!enabled) return
        releaseSafely()
        onFailure(error)
      }
    },
    release,
    readClip(): DesktopCanvasClip | undefined {
      return enabled ? currentClip : undefined
    },
  }
}

/**
 * 为目标窗口安装跨平台原生 26 DIP 圆角与背景裁剪控制器。
 * Windows 端同步 DirectComposition 矢量裁剪与 8 向缩放热区，macOS 端维护连续超椭圆圆角。
 * 调用方须在窗口销毁时执行 `dispose()` 释放原生视觉对象与窗口监听。
 */
export function installWindowBackground(
  win: BrowserWindow,
  platform: string,
  onFailure: (error: unknown) => void,
  options?: WindowBackgroundOptions,
): WindowBackgroundController {
  let disposed = false
  let currentRadius = 0
  let currentWidth = 0
  const shapeSlot: { controller?: WindowShapeController } = {}

  const fullScreenOption =
    options?.readFullScreen === undefined ? undefined : { readFullScreen: options.readFullScreen }
  const macCorner =
    platform === 'darwin' ? createMacCornerCoordinator(win, options?.readFullScreen) : undefined
  const resize = installWindowResize(win, platform, fullScreenOption)
  const backdrop = createWindowsBackdropBridge(win, onFailure, () => {
    shapeSlot.controller?.setAntialiasing(false)
  })

  const shape = installWindowShape(
    win,
    platform,
    (nextRadius, nextWidth) => {
      currentRadius = nextRadius
      currentWidth = nextWidth
      resize.update(currentRadius, currentWidth)
      if (!disposed && platform === 'win32') backdrop.sync(currentRadius, currentWidth)
      options?.onShapeChanged?.()
    },
    fullScreenOption,
  )
  shapeSlot.controller = shape

  return {
    setEnabled(value: boolean): void {
      if (disposed || platform !== 'win32') return
      if (!value) {
        backdrop.release()
        return
      }
      backdrop.enable(currentRadius, currentWidth)
      shape.setAntialiasing(true)
    },
    refreshShape(): void {
      if (disposed) return
      shape.refresh()
      macCorner?.refresh()
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      runAllCleanupSteps([
        () => backdrop.release(),
        () => shape.dispose(),
        () => resize.dispose(),
        () => macCorner?.dispose(),
      ])
    },
    readCornerRadius(): number {
      if (platform !== 'win32') {
        const isFullScreen = options?.readFullScreen?.() ?? win.isFullScreen()
        return isFullScreen ? 0 : DESKTOP_WINDOW_CORNER_RADIUS
      }
      return currentRadius
    },
    readClip: backdrop.readClip,
  }
}
