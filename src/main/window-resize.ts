/**
 * Windows 原生 8 向无边框缩放与 Aero Snap 贴边控制器（运行在 Electron 主进程）：
 * 通过 `window-background.node` 的父子 HWND 子类化维护 26 DIP 外窗圆角下的边缘缩放命中、
 * 标题栏光标与系统贴边行为，不依赖毛玻璃材质状态。
 * 持有目标 HWND 的原生子类化钩子，由返回的 `dispose()` 统一卸载释放。
 */
import { createRequire } from 'node:module'
import type { BrowserWindow } from 'electron'

interface ResizeCapabilityFlags {
  readonly resize: boolean
  readonly snap: boolean
}

interface NativeResizeAddon {
  readonly updateResize: (
    handle: Buffer,
    radius: number,
    logicalWidth: number,
    mode: boolean | ResizeCapabilityFlags,
  ) => void
  readonly disposeResize: (handle: Buffer) => void
}

/** 安装 Windows 原生缩放控制器时的可选状态源。 */
export interface WindowResizeOptions {
  readonly readFullScreen?: () => boolean
}

/** Windows 原生缩放与贴边控制器对外句柄。 */
export interface WindowResizeController {
  update(radius: number, logicalWidth: number): void
  dispose(): void
}

function readEffectiveFullScreen(win: BrowserWindow, readFullScreen?: () => boolean): boolean {
  if (readFullScreen !== undefined) return readFullScreen()
  return typeof win.isFullScreen === 'function' ? win.isFullScreen() : false
}

function computeResizeFlags(
  win: BrowserWindow,
  radius: number,
  readFullScreen?: () => boolean,
): ResizeCapabilityFlags {
  const resizable = win.isResizable()
  const isFullScreen = readEffectiveFullScreen(win, readFullScreen)
  return {
    resize: resizable && radius > 0,
    snap: resizable && !isFullScreen,
  }
}

/**
 * 为指定窗口挂载 Windows 原生缩放与系统贴边同步器。
 * 仅在 `platform === 'win32'` 时惰性加载原生模块并绑定窗口句柄；关闭窗口或降级退出时调用 `dispose()` 释放子类化。
 */
export function installWindowResize(
  win: BrowserWindow,
  platform: string,
  options?: WindowResizeOptions,
): WindowResizeController {
  let addon: NativeResizeAddon | undefined
  let windowHandle: Buffer | undefined
  let lifecycle: 'ready' | 'failed' | 'disposed' = 'ready'
  let hasActiveSubclass = false

  const releaseSubclass = (): void => {
    if (!hasActiveSubclass || addon === undefined || windowHandle === undefined) return
    addon.disposeResize(windowHandle)
    hasActiveSubclass = false
  }

  const ensureHandle = (): { readonly addon: NativeResizeAddon; readonly handle: Buffer } => {
    // 必须先成功加载原生模块再读取窗口句柄，确保模块不可用时不会触碰原生 HWND。
    addon ??= createRequire(import.meta.url)('./window-background.node') as NativeResizeAddon
    windowHandle ??= win.getNativeWindowHandle()
    return { addon, handle: windowHandle }
  }

  return {
    update(radius: number, logicalWidth: number): void {
      if (platform !== 'win32' || lifecycle !== 'ready' || win.isDestroyed()) return
      try {
        const binding = ensureHandle()
        hasActiveSubclass = true
        const flags = computeResizeFlags(win, radius, options?.readFullScreen)
        binding.addon.updateResize(binding.handle, radius, logicalWidth, flags)
      } catch (error) {
        lifecycle = 'failed'
        try {
          releaseSubclass()
        } catch (cleanupError) {
          // 首次回滚失败时保留 hasActiveSubclass，确保窗口关闭调用 dispose() 时仍有重试清理机会。
          console.warn('释放 Windows 缩放命中检测失败：', cleanupError)
        }
        console.warn('Windows 自定义缩放命中检测不可用：', error)
      }
    },
    dispose(): void {
      if (lifecycle === 'disposed') return
      lifecycle = 'disposed'
      releaseSubclass()
    },
  }
}
