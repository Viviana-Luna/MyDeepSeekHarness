/**
 * macOS 原生文件与目录选择 sheet 取消适配层。
 * 原生实现位于 native/window-controls.m，只在 macOS 加载；其他平台上这里的函数都不做任何事。
 */
import { createRequire } from 'node:module'
import type { BrowserWindow } from 'electron'

interface NativeWindowControls {
  cancelDirectorySheet: (handle: Buffer) => void
  cancelFileSheet: (handle: Buffer) => void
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
