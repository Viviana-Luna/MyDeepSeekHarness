/**
 * macOS 原生窗口控件与快捷键适配层（文件/目录 sheet 取消、Command+Q 按住监听）。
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
