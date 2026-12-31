/**
 * 主进程工作区目录原生选择器桥接。
 * 运行在 Electron 主进程；仅打开归属当前主窗口的系统目录选择对话框，
 * 并在请求被取消或运行核心停止时通过原生窗口桥及时关闭 macOS sheet。
 */

import { dialog, type BrowserWindow, type OpenDialogOptions } from 'electron'
import { cancelDirectorySheet } from '../window-controls.ts'

const WORKSPACE_PICKER_OPTIONS: OpenDialogOptions = {
  title: '选择项目目录',
  buttonLabel: '选择项目',
  properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
}

/**
 * 打开当前 MyDSH 窗口的系统目录选择器，不允许 Runtime 自定义对话框参数。
 * 用户取消时返回 `null`；请求被取消时关闭原生 sheet 并抛出中止异常，防止迟到结果误建项目。
 * @throws 窗口已销毁或 `signal` 已取消时抛出错误。
 */
export async function pickWorkspaceDirectory(
  win: BrowserWindow | undefined,
  signal: AbortSignal,
): Promise<string | null> {
  signal.throwIfAborted()
  if (win === undefined || win.isDestroyed()) {
    throw new Error('MyDSH 窗口已经关闭，无法选择项目目录')
  }
  const dismissOnAbort = (): void => {
    if (!win.isDestroyed()) cancelDirectorySheet(win)
  }
  signal.addEventListener('abort', dismissOnAbort, { once: true })
  try {
    // Electron 的 showOpenDialog 不接受 AbortSignal；macOS 模态 sheet 需通过原生桥主动关闭。
    const selection = await dialog.showOpenDialog(win, WORKSPACE_PICKER_OPTIONS)
    signal.throwIfAborted()
    if (selection.canceled) return null
    return selection.filePaths[0] ?? null
  } finally {
    signal.removeEventListener('abort', dismissOnAbort)
  }
}
