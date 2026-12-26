/**
 * Windows 原生 8 向边框缩放与系统贴边（Aero Snap）子类化控制器：
 * 在保持 26 DIP 圆角与零系统白边的前提下，同步工作台普通/最大化态的原生缩放命中、标题栏光标与贴边能力。
 */
import { createRequire } from 'node:module'
import type { BrowserWindow } from 'electron'

interface NativeWindowResizeMode {
  readonly resize: boolean
  readonly snap: boolean
}

interface NativeWindowResize {
  updateResize: (
    handle: Buffer,
    radius: number,
    logicalWidth: number,
    mode: boolean | NativeWindowResizeMode,
  ) => void
  disposeResize: (handle: Buffer) => void
}

/** 缩放与系统贴边属于窗口生命周期，关闭毛玻璃或启用高对比度时仍保留原生命中、光标与贴边能力。 */
export function installWindowResize(
  win: BrowserWindow,
  platform: string,
  options?: { readonly readFullScreen?: () => boolean },
) {
  let native: NativeWindowResize | undefined
  let handle: Buffer | undefined
  let failed = false
  let disposed = false
  const release = (): void => {
    if (native && handle) native.disposeResize(handle)
  }
  return {
    update(radius: number, logicalWidth: number): void {
      if (platform !== 'win32' || disposed || failed || win.isDestroyed()) return
      try {
        native ??= createRequire(import.meta.url)('./window-background.node') as NativeWindowResize
        handle ??= win.getNativeWindowHandle()
        const resizable = win.isResizable()
        const isFullScreen =
          options?.readFullScreen?.() ??
          (typeof win.isFullScreen === 'function' ? win.isFullScreen() : false)
        native.updateResize(handle, radius, logicalWidth, {
          resize: resizable && radius > 0,
          snap: resizable && !isFullScreen,
        })
      } catch (error) {
        failed = true
        try {
          release()
        } catch (cleanupError) {
          console.warn('释放 Windows 缩放命中检测失败：', cleanupError)
        }
        console.warn('Windows 自定义缩放命中检测不可用：', error)
      }
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      release()
    },
  }
}
