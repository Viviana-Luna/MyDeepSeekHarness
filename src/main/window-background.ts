/**
 * Windows 原生矢量圆角背景裁剪与无边框边缘缩放装配器：协调 `window-shape.ts` 18 DIP 圆角命中区、
 * WinRT DirectComposition 矢量圆角背景视觉（`window-background.node`）与父子 HWND 8 向缩放子类化。
 * 运行在 Electron 主进程；由 `dispose()` 统一释放原生视觉资源、区域监听与窗口子类化钩子。
 */
import { createRequire } from 'node:module'
import type { BrowserWindow } from 'electron'
import { DESKTOP_WINDOW_CORNER_RADIUS, type DesktopCanvasClip } from '../shared/window.ts'
import { installWindowResize } from './window-resize.ts'
import { installWindowShape } from './window-shape.ts'

interface NativeWindowBackground {
  update: (handle: Buffer, radius: number, logicalWidth: number) => DesktopCanvasClip | undefined
  dispose: (handle: Buffer) => void
}

/**
 * 为目标窗口安装 Windows 原生 18 DIP 矢量圆角背景裁剪与 8 向缩放热区；非 Windows 平台返回无副作用空控制器。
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
  let native: NativeWindowBackground | undefined
  let handle: Buffer | undefined
  let enabled = false
  let disposed = false
  let radius = 0
  let logicalWidth = 0
  let clip: DesktopCanvasClip | undefined
  const resize = installWindowResize(
    win,
    platform,
    options?.readFullScreen === undefined ? undefined : { readFullScreen: options.readFullScreen },
  )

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
      shape.setAntialiasing(false)
    }
  }

  const syncBackdropGeometry = (): void => {
    if (disposed || !enabled || platform !== 'win32' || logicalWidth <= 0 || win.isDestroyed()) {
      return
    }
    try {
      const addon = ensureNative()
      clip = addon.update(handle!, radius, logicalWidth)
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

  const shape = installWindowShape(
    win,
    platform,
    (nextRadius, width) => {
      radius = nextRadius
      logicalWidth = width
      resize.update(radius, logicalWidth)
      syncBackdropGeometry()
      options?.onShapeChanged?.()
    },
    options?.readFullScreen === undefined ? undefined : { readFullScreen: options.readFullScreen },
  )

  return {
    setEnabled(value: boolean): void {
      if (disposed || platform !== 'win32') return
      if (!value) {
        release()
        return
      }
      try {
        if (logicalWidth > 0) {
          const addon = ensureNative()
          clip = addon.update(handle!, radius, logicalWidth)
        }
        enabled = true
        shape.setAntialiasing(true)
      } catch (error) {
        try {
          release()
        } catch (cleanupError) {
          console.warn('释放 Windows 背景失败：', cleanupError)
        }
        throw error
      }
    },
    refreshShape(): void {
      if (!disposed) shape.refresh()
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      try {
        release()
      } finally {
        try {
          shape.dispose()
        } finally {
          resize.dispose()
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
    readClip(): DesktopCanvasClip | undefined {
      return enabled ? clip : undefined
    },
  }
}
