/**
 * 桌面窗口原生圆角与背景合成装配器：
 * - Windows：协调 `window-shape.ts` 26 DIP 圆角命中区、WinRT DirectComposition 矢量圆角背景视觉
 *   （`window-background.node`）与父子 HWND 8 向缩放子类化；
 * - macOS：通过 `window-controls.ts` 为透明窗口应用 26pt 连续超椭圆圆角（`kCACornerCurveContinuous`），
 *   并在进入/退出全屏时自动切换直角与圆角。
 * 运行在 Electron 主进程；由 `dispose()` 统一释放原生视觉资源、区域监听与窗口子类化钩子。
 */
import { createRequire } from 'node:module'
import type { BrowserWindow } from 'electron'
import { DESKTOP_WINDOW_CORNER_RADIUS, type DesktopCanvasClip } from '../shared/window.ts'
import { disposeMacWindowCornerRadius, setMacWindowCornerRadius } from './window-controls.ts'
import { installWindowResize } from './window-resize.ts'
import { installWindowShape } from './window-shape.ts'

interface NativeWindowBackground {
  update: (handle: Buffer, radius: number, logicalWidth: number) => DesktopCanvasClip | undefined
  dispose: (handle: Buffer) => void
}

function installMacWindowCornerSync(
  win: BrowserWindow,
  readFullScreen?: () => boolean,
): { refresh: () => void; dispose: () => void } {
  let disposed = false
  const sync = (): void => {
    if (disposed || win.isDestroyed()) return
    const isFullScreen = readFullScreen?.() ?? win.isFullScreen()
    try {
      setMacWindowCornerRadius(win, isFullScreen ? 0 : DESKTOP_WINDOW_CORNER_RADIUS)
    } catch (error) {
      console.warn('应用 macOS 连续窗口圆角失败，已保留系统默认圆角：', error)
    }
  }
  win.on('enter-full-screen', sync)
  win.on('leave-full-screen', sync)
  sync()
  return {
    refresh: sync,
    dispose(): void {
      if (disposed) return
      disposed = true
      win.removeListener('enter-full-screen', sync)
      win.removeListener('leave-full-screen', sync)
      try {
        disposeMacWindowCornerRadius(win)
      } catch (error) {
        console.warn('释放 macOS 窗口圆角监听失败：', error)
      }
    },
  }
}

function createWindowsBackdropHandle(
  win: BrowserWindow,
  onFailure: (error: unknown) => void,
  onReleaseAntialiasing: () => void,
) {
  let native: NativeWindowBackground | undefined
  let handle: Buffer | undefined
  let enabled = false
  let clip: DesktopCanvasClip | undefined

  const ensureNative = (): NativeWindowBackground => {
    native ??= createRequire(import.meta.url)('./window-background.node') as NativeWindowBackground
    handle ??= win.getNativeWindowHandle()
    return native
  }
  const release = (): void => {
    enabled = false
    clip = undefined
    try {
      if (native && handle) native.dispose(handle)
    } finally {
      onReleaseAntialiasing()
    }
  }
  const sync = (radius: number, logicalWidth: number): void => {
    if (!enabled || logicalWidth <= 0 || win.isDestroyed()) return
    try {
      clip = ensureNative().update(handle!, radius, logicalWidth)
    } catch (error) {
      if (!enabled) return
      try {
        release()
      } catch (cleanupError) {
        console.warn('释放 Windows 背景失败：', cleanupError)
      }
      onFailure(error)
    }
  }
  const enable = (radius: number, logicalWidth: number): void => {
    try {
      if (logicalWidth > 0) clip = ensureNative().update(handle!, radius, logicalWidth)
      enabled = true
    } catch (error) {
      try {
        release()
      } catch (cleanupError) {
        console.warn('释放 Windows 背景失败：', cleanupError)
      }
      throw error
    }
  }
  return {
    enable,
    release,
    sync,
    readClip: (): DesktopCanvasClip | undefined => (enabled ? clip : undefined),
  }
}

/**
 * 为目标窗口安装跨平台原生 26 DIP 圆角与背景裁剪控制器（Windows 启用 DirectComposition 与 8 向缩放，
 * macOS 启用 `kCACornerCurveContinuous` 连续超椭圆圆角）。
 */
export function installWindowBackground(
  win: BrowserWindow,
  platform: string,
  onFailure: (error: unknown) => void,
  options?: {
    readonly readFullScreen?: () => boolean
    readonly onShapeChanged?: () => void
  },
) {
  let disposed = false
  let radius = 0
  let logicalWidth = 0
  const macCorner =
    platform === 'darwin' ? installMacWindowCornerSync(win, options?.readFullScreen) : undefined
  const resize = installWindowResize(
    win,
    platform,
    options?.readFullScreen === undefined ? undefined : { readFullScreen: options.readFullScreen },
  )
  const shapeRef: { current?: ReturnType<typeof installWindowShape> } = {}
  const backdrop = createWindowsBackdropHandle(win, onFailure, () => {
    shapeRef.current?.setAntialiasing(false)
  })
  const shape = installWindowShape(
    win,
    platform,
    (nextRadius, width) => {
      radius = nextRadius
      logicalWidth = width
      resize.update(radius, logicalWidth)
      if (!disposed && platform === 'win32') backdrop.sync(radius, logicalWidth)
      options?.onShapeChanged?.()
    },
    options?.readFullScreen === undefined ? undefined : { readFullScreen: options.readFullScreen },
  )
  shapeRef.current = shape

  return {
    setEnabled(value: boolean): void {
      if (disposed || platform !== 'win32') return
      if (!value) {
        backdrop.release()
        return
      }
      backdrop.enable(radius, logicalWidth)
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
      try {
        backdrop.release()
      } finally {
        try {
          shape.dispose()
        } finally {
          try {
            resize.dispose()
          } finally {
            macCorner?.dispose()
          }
        }
      }
    },
    readCornerRadius(): number {
      if (platform !== 'win32') {
        const isFullScreen = options?.readFullScreen?.() ?? win.isFullScreen()
        return isFullScreen ? 0 : DESKTOP_WINDOW_CORNER_RADIUS
      }
      return radius
    },
    readClip: backdrop.readClip,
  }
}
