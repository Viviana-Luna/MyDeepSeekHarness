/**
 * macOS 原生窗口控件、连续圆角与快捷键适配层（文件/目录 sheet 取消、26pt 连续圆角、Command+Q 按住监听）。
 * 原生实现位于 native/window-controls.m，只在 macOS 加载；其他平台上这里的函数都不做任何事。
 */
import { createRequire } from 'node:module'
import type { BrowserWindow } from 'electron'

/** macOS 原生 Command+Q 按键监听阶段。 */
export type CommandQMonitorPhase = 'down' | 'repeat' | 'up' | 'cancel'

interface NativeWindowControls {
  cancelDirectorySheet: (handle: Buffer) => void
  cancelFileSheet: (handle: Buffer) => void
  installCommandQMonitor?: (handler: (phase: CommandQMonitorPhase) => boolean) => void
  uninstallCommandQMonitor?: () => void
  setCornerRadius?: (handle: Buffer, radius: number) => void
  disposeCornerRadius?: (handle: Buffer) => void
  readCornerRadius?: (handle: Buffer) => number
}

const native: NativeWindowControls | undefined =
  process.platform === 'darwin'
    ? (createRequire(import.meta.url)('./window-controls.node') as NativeWindowControls)
    : undefined

/** 仅取消指定窗口正在显示的目录 sheet，不操作其他窗口或文件选择器。 */
export function cancelDirectorySheet(win: BrowserWindow): void {
  if (native === undefined || win.isDestroyed()) return
  native.cancelDirectorySheet(win.getNativeWindowHandle())
}

/** 仅取消指定窗口正在显示的纯文件选择 sheet，用于中止私钥导入或 SQLite 文件选择。 */
export function cancelFileSheet(win: BrowserWindow): void {
  if (native === undefined || win.isDestroyed()) return
  native.cancelFileSheet(win.getNativeWindowHandle())
}

/** 安装 macOS 进程内 Command+Q 按键状态监听，返回卸载函数；非 macOS 或原生模块未包含接口时返回 null。 */
export function installCommandQMonitor(
  handler: (phase: CommandQMonitorPhase) => boolean,
): (() => void) | null {
  if (native === undefined || typeof native.installCommandQMonitor !== 'function') return null
  native.installCommandQMonitor(handler)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    native.uninstallCommandQMonitor?.()
  }
}

/** 为 macOS 透明窗口设置原生连续超椭圆圆角（`kCACornerCurveContinuous`）；全屏期间自动归零并在退出后恢复。 */
export function setMacWindowCornerRadius(win: BrowserWindow, radius: number): void {
  if (native === undefined || win.isDestroyed() || typeof native.setCornerRadius !== 'function') {
    return
  }
  native.setCornerRadius(win.getNativeWindowHandle(), radius)
}

/** 释放 macOS 窗口连续圆角监听并还原内容层裁剪状态。 */
export function disposeMacWindowCornerRadius(win: BrowserWindow): void {
  if (
    native === undefined ||
    win.isDestroyed() ||
    typeof native.disposeCornerRadius !== 'function'
  ) {
    return
  }
  native.disposeCornerRadius(win.getNativeWindowHandle())
}

/** 读取 macOS 窗口当前原生内容层实际生效的圆角半径；非 macOS 或未启用裁剪时返回 0。 */
export function readMacWindowCornerRadius(win: BrowserWindow): number {
  if (native === undefined || win.isDestroyed() || typeof native.readCornerRadius !== 'function') {
    return 0
  }
  return native.readCornerRadius(win.getNativeWindowHandle())
}
