/**
 * macOS 原生窗口能力桥接层（运行在 Electron 主进程）：
 * 封装目录/文件选择 sheet 取消、26pt 连续超椭圆圆角（`kCACornerCurveContinuous`）
 * 以及进程内 Command+Q 长按状态监听。原生实现位于 `native/window-controls.m`，
 * 仅在 macOS 平台按需加载；非 macOS 平台所有入口均安全退化为空操作。
 * 持有全局 Command+Q 事件监听与窗口圆角观察者，分别由返回的卸载函数和 `disposeMacWindowCornerRadius` 释放。
 */
import { createRequire } from 'node:module'
import type { BrowserWindow } from 'electron'

/** macOS 原生 Command+Q 按键状态机上报的交互阶段。 */
export type CommandQMonitorPhase = 'down' | 'repeat' | 'up' | 'cancel'

interface MacNativeWindowAddon {
  readonly cancelDirectorySheet: (handle: Buffer) => void
  readonly cancelFileSheet: (handle: Buffer) => void
  readonly installCommandQMonitor?: (handler: (phase: CommandQMonitorPhase) => boolean) => void
  readonly uninstallCommandQMonitor?: () => void
  readonly setCornerRadius?: (handle: Buffer, radius: number) => void
  readonly disposeCornerRadius?: (handle: Buffer) => void
  readonly readCornerRadius?: (handle: Buffer) => number
}

const loadNativeAddon = createRequire(import.meta.url)

// 仅在 macOS 进程内加载 ObjC 原生桥接模块，避免在 Windows/Linux 尝试解析不存在的 .node 二进制。
const macAddon: MacNativeWindowAddon | null =
  process.platform === 'darwin'
    ? (loadNativeAddon('./window-controls.node') as MacNativeWindowAddon)
    : null

function invokeWithLiveHandle<T>(
  win: BrowserWindow,
  fallback: T,
  operation: (addon: MacNativeWindowAddon, handle: Buffer) => T,
): T {
  if (macAddon === null || win.isDestroyed()) return fallback
  return operation(macAddon, win.getNativeWindowHandle())
}

/** 取消指定窗口当前展示的目录选择 sheet，不影响其他窗口或纯文件选择器。 */
export function cancelDirectorySheet(win: BrowserWindow): void {
  invokeWithLiveHandle(win, undefined, (addon, handle) => {
    addon.cancelDirectorySheet(handle)
  })
}

/** 取消指定窗口当前展示的文件选择 sheet，用于中止私钥导入或 SQLite 文件选取。 */
export function cancelFileSheet(win: BrowserWindow): void {
  invokeWithLiveHandle(win, undefined, (addon, handle) => {
    addon.cancelFileSheet(handle)
  })
}

/**
 * 安装 macOS 进程内 Command+Q 按键监听并返回幂等卸载函数。
 * 非 macOS 平台或当前原生模块未提供该能力时返回 `null`；调用方必须在退出前执行卸载函数释放监听。
 */
export function installCommandQMonitor(
  handler: (phase: CommandQMonitorPhase) => boolean,
): (() => void) | null {
  if (macAddon === null || typeof macAddon.installCommandQMonitor !== 'function') return null
  macAddon.installCommandQMonitor(handler)
  let released = false
  return () => {
    if (released) return
    released = true
    macAddon.uninstallCommandQMonitor?.()
  }
}

/** 为 macOS 透明窗口应用原生连续超椭圆圆角（`kCACornerCurveContinuous`）；全屏时自动清零并在退出后恢复。 */
export function setMacWindowCornerRadius(win: BrowserWindow, radius: number): void {
  invokeWithLiveHandle(win, undefined, (addon, handle) => {
    if (typeof addon.setCornerRadius !== 'function') return
    addon.setCornerRadius(handle, radius)
  })
}

/** 释放 macOS 窗口连续圆角监听并恢复原生内容层的默认裁剪状态。 */
export function disposeMacWindowCornerRadius(win: BrowserWindow): void {
  invokeWithLiveHandle(win, undefined, (addon, handle) => {
    if (typeof addon.disposeCornerRadius !== 'function') return
    addon.disposeCornerRadius(handle)
  })
}

/** 读取 macOS 窗口原生内容层当前生效的圆角半径；非 macOS 或未启用裁剪时返回 0。 */
export function readMacWindowCornerRadius(win: BrowserWindow): number {
  return invokeWithLiveHandle(win, 0, (addon, handle) => {
    if (typeof addon.readCornerRadius !== 'function') return 0
    return addon.readCornerRadius(handle)
  })
}
