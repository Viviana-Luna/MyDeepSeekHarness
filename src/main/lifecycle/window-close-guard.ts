/**
 * 主进程未保存文档编辑态、关闭最小化到托盘与 `Alt+F4` 退出确认协调器。
 *
 * 跟踪 renderer 上报的未保存文件状态：托盘激活时普通关闭会隐藏窗口至系统托盘，
 * Windows 按下 `Alt+F4` 时弹出确认提示让用户选择最小化到托盘、退出应用或取消，
 * 真正退出前继续保护未保存文档；应用销毁时由 `dispose()` 注销全部监听与 IPC 处理器。
 */

import {
  dialog,
  ipcMain,
  type BrowserWindow,
  type Event,
  type Input,
  type IpcMainInvokeEvent,
} from 'electron'
import { PRODUCT_NAME } from '../../shared/product.ts'
import { focusPrimaryWindow } from './app-lifecycle.ts'

/** 窗口关闭保护 IPC 通道名。 */
export const LIFECYCLE_CHANNELS = Object.freeze({
  documentEdited: 'dsh-desktop:lifecycle:document-edited',
  closeRequested: 'dsh-desktop:lifecycle:close-requested',
  closeDecision: 'dsh-desktop:lifecycle:close-decision',
})

/** Windows `Alt+F4` 退出确认弹窗的用户选择。 */
export type AltF4ExitChoice = 'tray' | 'quit' | 'cancel'

/** 安装窗口关闭保护协调器的输入依赖。 */
export interface WindowCloseGuardOptions {
  readonly window: BrowserWindow
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly isTrustedRendererPage: (url: string) => boolean
  readonly isQuitting: () => boolean
  readonly keepInTray?: () => boolean
  readonly platform?: NodeJS.Platform
  readonly confirmAltF4Exit?: () => Promise<AltF4ExitChoice>
  readonly onDocumentEditedChanged: () => Promise<void>
  readonly onConfirmQuit: () => void
}

/** 已安装的窗口关闭保护协调器实例。 */
export interface WindowCloseGuard {
  isDocumentEdited(): boolean
  handleBeforeQuit(event: Event): boolean
  requestQuit(): void
  promptAltF4Exit(): void
  setBypassTray(bypass: boolean): void
  dispose(): void
}

/** 判断主进程输入事件是否为 Windows 平台的 `Alt+F4` 快捷键。 */
export function isWindowsAltF4Input(
  input: Pick<Input, 'type' | 'key' | 'alt' | 'control' | 'meta' | 'shift' | 'isAutoRepeat'>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    platform === 'win32' &&
    input.type === 'keyDown' &&
    !input.isAutoRepeat &&
    input.alt &&
    !input.control &&
    !input.meta &&
    !input.shift &&
    input.key.toUpperCase() === 'F4'
  )
}

async function showDefaultAltF4ConfirmDialog(window: BrowserWindow): Promise<AltF4ExitChoice> {
  if (window.isDestroyed()) return 'cancel'
  const result = await dialog.showMessageBox(window, {
    type: 'question',
    title: `关闭 ${PRODUCT_NAME}`,
    message: `关闭窗口还是退出 ${PRODUCT_NAME}？`,
    detail: '最小化到托盘后，后台会话与代理将继续运行，可随时从系统托盘重新打开窗口。',
    buttons: ['最小化到托盘', '退出应用', '取消'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  })
  if (result.response === 0) return 'tray'
  if (result.response === 1) return 'quit'
  return 'cancel'
}

interface CloseGuardState {
  rendererDocumentEdited: boolean
  closeRequestOutstanding: boolean
  pendingQuit: boolean
  allowWindowClose: boolean
  bypassTray: boolean
  altF4PromptActive: boolean
  disposed: boolean
}

function createCloseGuardFlow(params: {
  readonly window: BrowserWindow
  readonly contents: Electron.WebContents
  readonly isTrustedRendererPage: (url: string) => boolean
  readonly isQuitting: () => boolean
  readonly keepInTray: () => boolean
  readonly confirmAltF4Exit: () => Promise<AltF4ExitChoice>
  readonly onConfirmQuit: () => void
  readonly state: CloseGuardState
}) {
  const { window, contents, isTrustedRendererPage, isQuitting, keepInTray, confirmAltF4Exit } =
    params
  const { onConfirmQuit, state } = params

  const canHideToTray = (): boolean =>
    !state.bypassTray &&
    keepInTray() &&
    !window.isDestroyed() &&
    !contents.isDestroyed() &&
    isTrustedRendererPage(contents.getURL())

  const requestRendererCloseDecision = (): void => {
    if (window.isDestroyed() || contents.isDestroyed()) return
    if (!isTrustedRendererPage(contents.getURL())) {
      state.rendererDocumentEdited = false
      state.closeRequestOutstanding = false
      if (state.pendingQuit) {
        state.pendingQuit = false
        onConfirmQuit()
      }
      return
    }
    // 仅在托盘保活模式下从隐藏/最小化态触发退出时唤回窗口，避免离屏后台验收意外显窗夺焦。
    if (keepInTray() && (!window.isVisible() || window.isMinimized())) focusPrimaryWindow(window)
    if (state.closeRequestOutstanding) return
    state.closeRequestOutstanding = true
    contents.send(LIFECYCLE_CHANNELS.closeRequested)
  }

  const requestQuit = (): void => {
    if (state.disposed || isQuitting()) return
    if (state.rendererDocumentEdited) {
      state.pendingQuit = true
      requestRendererCloseDecision()
      return
    }
    onConfirmQuit()
  }

  const promptAltF4Exit = (): void => {
    if (state.disposed || state.altF4PromptActive || isQuitting() || window.isDestroyed()) return
    if (!canHideToTray()) {
      window.close()
      return
    }
    state.altF4PromptActive = true
    void confirmAltF4Exit()
      .then(choice => {
        if (state.disposed || isQuitting() || window.isDestroyed()) return
        if (choice === 'tray') window.hide()
        else if (choice === 'quit') requestQuit()
      })
      .catch(error => {
        console.warn('显示 Alt+F4 退出确认框失败：', error)
      })
      .finally(() => {
        state.altF4PromptActive = false
      })
  }

  return { canHideToTray, requestRendererCloseDecision, requestQuit, promptAltF4Exit }
}

function registerCloseGuardIpc(params: {
  readonly window: BrowserWindow
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly onDocumentEditedChanged: () => Promise<void>
  readonly onConfirmQuit: () => void
  readonly state: CloseGuardState
}): void {
  const { window, assertSender, onDocumentEditedChanged, onConfirmQuit, state } = params
  ipcMain.handle(LIFECYCLE_CHANNELS.documentEdited, async (event, edited: unknown) => {
    assertSender(event)
    if (typeof edited !== 'boolean') throw new Error('文档编辑状态无效')
    if (state.rendererDocumentEdited === edited) return
    state.rendererDocumentEdited = edited
    await onDocumentEditedChanged()
  })

  ipcMain.handle(LIFECYCLE_CHANNELS.closeDecision, (event, decision: unknown) => {
    assertSender(event)
    if (decision !== 'proceed' && decision !== 'cancel') throw new Error('关闭窗口决定无效')
    if (!state.closeRequestOutstanding) return
    state.closeRequestOutstanding = false
    if (decision === 'cancel') {
      state.pendingQuit = false
      return
    }
    state.rendererDocumentEdited = false
    if (state.pendingQuit) {
      state.pendingQuit = false
      onConfirmQuit()
      return
    }
    state.allowWindowClose = true
    window.close()
  })
}

function createRendererResetHandlers(
  state: CloseGuardState,
  onDocumentEditedChanged: () => Promise<void>,
  onConfirmQuit: () => void,
) {
  const onMainNavigate = (): void => {
    const wasEdited = state.rendererDocumentEdited
    state.rendererDocumentEdited = false
    state.closeRequestOutstanding = false
    state.pendingQuit = false
    if (wasEdited) void onDocumentEditedChanged().catch(() => undefined)
  }
  const onProcessGone = (): void => {
    const shouldQuit = state.pendingQuit
    const wasEdited = state.rendererDocumentEdited
    state.rendererDocumentEdited = false
    state.closeRequestOutstanding = false
    state.pendingQuit = false
    if (shouldQuit) {
      onConfirmQuit()
      return
    }
    if (wasEdited) void onDocumentEditedChanged().catch(() => undefined)
  }
  return { onMainNavigate, onProcessGone }
}

/** 安装窗口未保存更改拦截、托盘隐藏与 `Alt+F4` 退出确认握手。 */
export function installWindowCloseGuard(options: WindowCloseGuardOptions): WindowCloseGuard {
  const { window, assertSender, isQuitting, onDocumentEditedChanged, onConfirmQuit } = options
  const platform = options.platform ?? process.platform
  const contents = window.webContents
  const state: CloseGuardState = {
    rendererDocumentEdited: false,
    closeRequestOutstanding: false,
    pendingQuit: false,
    allowWindowClose: false,
    bypassTray: false,
    altF4PromptActive: false,
    disposed: false,
  }
  const flow = createCloseGuardFlow({
    window,
    contents,
    isTrustedRendererPage: options.isTrustedRendererPage,
    isQuitting,
    keepInTray: options.keepInTray ?? (() => false),
    confirmAltF4Exit: options.confirmAltF4Exit ?? (() => showDefaultAltF4ConfirmDialog(window)),
    onConfirmQuit,
    state,
  })
  const reset = createRendererResetHandlers(state, onDocumentEditedChanged, onConfirmQuit)

  const handleWindowClose = (event: Event): void => {
    if (state.disposed || isQuitting() || state.allowWindowClose || contents.isDestroyed()) return
    if (flow.canHideToTray()) {
      event.preventDefault()
      window.hide()
      return
    }
    if (!state.rendererDocumentEdited) return
    event.preventDefault()
    flow.requestRendererCloseDecision()
  }

  const handleBeforeInputEvent = (event: Event, input: Input): void => {
    if (!isWindowsAltF4Input(input, platform) || !flow.canHideToTray()) return
    event.preventDefault()
    flow.promptAltF4Exit()
  }

  registerCloseGuardIpc({ window, assertSender, onDocumentEditedChanged, onConfirmQuit, state })
  window.on('close', handleWindowClose)
  contents.on('did-navigate', reset.onMainNavigate)
  contents.on('render-process-gone', reset.onProcessGone)
  if (platform === 'win32') contents.on('before-input-event', handleBeforeInputEvent)

  return {
    isDocumentEdited: () => state.rendererDocumentEdited,
    handleBeforeQuit(event: Event): boolean {
      if (isQuitting()) {
        event.preventDefault()
        return true
      }
      if (state.rendererDocumentEdited) {
        event.preventDefault()
        state.pendingQuit = true
        flow.requestRendererCloseDecision()
        return true
      }
      return false
    },
    requestQuit: flow.requestQuit,
    promptAltF4Exit: flow.promptAltF4Exit,
    setBypassTray(bypass: boolean) {
      state.bypassTray = bypass
    },
    dispose() {
      if (state.disposed) return
      state.disposed = true
      ipcMain.removeHandler(LIFECYCLE_CHANNELS.documentEdited)
      ipcMain.removeHandler(LIFECYCLE_CHANNELS.closeDecision)
      window.removeListener('close', handleWindowClose)
      contents.removeListener('did-navigate', reset.onMainNavigate)
      contents.removeListener('render-process-gone', reset.onProcessGone)
      if (platform === 'win32')
        contents.removeListener('before-input-event', handleBeforeInputEvent)
    },
  }
}
