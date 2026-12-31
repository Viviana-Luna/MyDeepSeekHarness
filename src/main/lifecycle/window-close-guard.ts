/**
 * 主进程未保存文档编辑态、关闭确认偏好（最小化到托盘 / 退出应用 / 每次询问）与快捷键退出协调器。
 *
 * 跟踪 renderer 上报的未保存文件状态：托盘激活时根据用户设置的关闭行为直接隐藏至托盘、直接退出，
 * 或在工作台内弹出液态玻璃确认框（渲染页不可用时自动降级为系统原生确认框），并支持记住本次选择。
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
import type { DesktopCloseBehavior, DesktopClosePromptDecision } from '../../shared/appearance.ts'
import { PRODUCT_NAME } from '../../shared/product.ts'
import {
  matchElectronInput,
  resolveShortcut,
  type DesktopShortcutOverrides,
} from '../../shared/shortcuts.ts'
import { isRecord } from '../../shared/validation.ts'
import { focusPrimaryWindow } from './app-lifecycle.ts'

/** 窗口关闭保护 IPC 通道名。 */
export const LIFECYCLE_CHANNELS = Object.freeze({
  documentEdited: 'dsh-desktop:lifecycle:document-edited',
  closeRequested: 'dsh-desktop:lifecycle:close-requested',
  closeDecision: 'dsh-desktop:lifecycle:close-decision',
  closePromptRequested: 'dsh-desktop:lifecycle:close-prompt-requested',
  closePromptDecision: 'dsh-desktop:lifecycle:close-prompt-decision',
})

/** 关闭确认弹窗的用户选择（保留兼容导出名）。 */
export type AltF4ExitChoice = 'tray' | 'quit' | 'cancel'

/** 关闭确认回调返回结果：既兼容简化字符串，也支持携带“不再提示”标记的对象。 */
export type ClosePromptResult = AltF4ExitChoice | DesktopClosePromptDecision

/** 安装窗口关闭保护协调器的输入依赖。 */
export interface WindowCloseGuardOptions {
  readonly window: BrowserWindow
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly isTrustedRendererPage: (url: string) => boolean
  readonly isQuitting: () => boolean
  readonly keepInTray?: () => boolean
  readonly platform?: NodeJS.Platform
  readonly getCloseBehavior?: () => DesktopCloseBehavior
  readonly saveCloseBehavior?: (behavior: 'tray' | 'quit') => void
  readonly getShortcuts?: () => DesktopShortcutOverrides | undefined
  readonly isShortcutCapturing?: () => boolean
  readonly confirmAltF4Exit?: () => Promise<ClosePromptResult>
  readonly onDocumentEditedChanged: () => Promise<void>
  readonly onConfirmQuit: () => void
}

/** 已安装的窗口关闭保护协调器实例。 */
export interface WindowCloseGuard {
  isDocumentEdited(): boolean
  handleBeforeQuit(event: Event): boolean
  requestQuit(): void
  hideToTray(): void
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

function normalizePromptResult(value: ClosePromptResult): DesktopClosePromptDecision {
  if (typeof value === 'string') return { action: value, remember: false }
  return value
}

function parseClosePromptDecision(value: unknown): DesktopClosePromptDecision {
  if (!isRecord(value)) throw new Error('关闭确认决定无效')
  const { action, remember } = value
  if (action !== 'tray' && action !== 'quit' && action !== 'cancel') {
    throw new Error('关闭确认动作无效')
  }
  if (typeof remember !== 'boolean') throw new Error('记住选择标记无效')
  return { action, remember }
}

async function showNativeCloseConfirmDialog(
  window: BrowserWindow,
): Promise<DesktopClosePromptDecision> {
  if (window.isDestroyed()) return { action: 'cancel', remember: false }
  const result = await dialog.showMessageBox(window, {
    type: 'question',
    title: `关闭 ${PRODUCT_NAME}`,
    message: `关闭窗口还是退出 ${PRODUCT_NAME}？`,
    detail: '最小化到托盘后，后台会话与代理将继续运行，可随时从系统托盘重新打开窗口。',
    buttons: ['最小化到托盘', '退出应用', '取消'],
    defaultId: 0,
    cancelId: 2,
    checkboxLabel: '以后不再提示，按本次选择执行',
    checkboxChecked: false,
    noLink: true,
  })
  const remember = result.checkboxChecked === true
  if (result.response === 0) return { action: 'tray', remember }
  if (result.response === 1) return { action: 'quit', remember }
  return { action: 'cancel', remember: false }
}

interface CloseGuardState {
  rendererDocumentEdited: boolean
  closeRequestOutstanding: boolean
  pendingQuit: boolean
  allowWindowClose: boolean
  bypassTray: boolean
  closePromptActive: boolean
  disposed: boolean
}

function hideWindowToTray(
  window: BrowserWindow,
  platform: NodeJS.Platform,
  canStillHide: () => boolean,
): void {
  if (window.isDestroyed()) return
  if (
    platform === 'darwin' &&
    typeof window.isFullScreen === 'function' &&
    window.isFullScreen() &&
    typeof window.setFullScreen === 'function'
  ) {
    // macOS 原生全屏窗口直接 hide() 会残留空白黑屏桌面，先退出全屏落稳后再藏入托盘。
    window.once('leave-full-screen', () => {
      if (canStillHide() && !window.isDestroyed()) window.hide()
    })
    window.setFullScreen(false)
    return
  }
  window.hide()
}

function buildClosePromptHandlers(options: {
  readonly window: BrowserWindow
  readonly contents: Electron.WebContents
  readonly isTrustedRendererPage: (url: string) => boolean
  readonly isQuitting: () => boolean
  readonly saveCloseBehavior: ((behavior: 'tray' | 'quit') => void) | undefined
  readonly confirmCustomPrompt: (() => Promise<ClosePromptResult>) | undefined
  readonly hideWindowForTray: () => void
  readonly requestQuit: () => void
  readonly state: CloseGuardState
}) {
  const {
    window,
    contents,
    isTrustedRendererPage,
    isQuitting,
    saveCloseBehavior,
    confirmCustomPrompt,
    hideWindowForTray,
    requestQuit,
    state,
  } = options

  const applyClosePromptDecision = (decision: DesktopClosePromptDecision): void => {
    if (state.disposed || isQuitting() || state.bypassTray || window.isDestroyed()) return
    if (decision.action === 'cancel') return
    if (decision.remember) {
      try {
        saveCloseBehavior?.(decision.action)
      } catch (error) {
        console.warn('保存关闭窗口偏好失败：', error)
      }
    }
    if (decision.action === 'tray') hideWindowForTray()
    else requestQuit()
  }

  const runAsyncPrompt = (ask: () => Promise<ClosePromptResult>): void => {
    state.closePromptActive = true
    void ask()
      .then(result => {
        state.closePromptActive = false
        applyClosePromptDecision(normalizePromptResult(result))
      })
      .catch(error => {
        state.closePromptActive = false
        console.warn('显示关闭确认框失败：', error)
      })
  }

  const openClosePrompt = (): void => {
    if (state.disposed || state.closePromptActive || isQuitting() || window.isDestroyed()) return
    if (confirmCustomPrompt !== undefined) {
      runAsyncPrompt(confirmCustomPrompt)
      return
    }
    if (!contents.isDestroyed() && isTrustedRendererPage(contents.getURL())) {
      if (!window.isVisible() || window.isMinimized()) focusPrimaryWindow(window)
      state.closePromptActive = true
      contents.send(LIFECYCLE_CHANNELS.closePromptRequested)
      return
    }
    runAsyncPrompt(() => showNativeCloseConfirmDialog(window))
  }

  return { applyClosePromptDecision, openClosePrompt }
}

function buildRendererCloseRequest(options: {
  readonly window: BrowserWindow
  readonly contents: Electron.WebContents
  readonly isTrustedRendererPage: (url: string) => boolean
  readonly keepInTray: () => boolean
  readonly onConfirmQuit: () => void
  readonly state: CloseGuardState
}): () => void {
  const { window, contents, isTrustedRendererPage, keepInTray, onConfirmQuit, state } = options
  return () => {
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
}

interface CloseGuardFlowParams {
  readonly window: BrowserWindow
  readonly contents: Electron.WebContents
  readonly platform: NodeJS.Platform
  readonly isTrustedRendererPage: (url: string) => boolean
  readonly isQuitting: () => boolean
  readonly keepInTray: () => boolean
  readonly getCloseBehavior: () => DesktopCloseBehavior
  readonly saveCloseBehavior?: (behavior: 'tray' | 'quit') => void
  readonly confirmCustomPrompt?: () => Promise<ClosePromptResult>
  readonly onConfirmQuit: () => void
  readonly state: CloseGuardState
}

function createCloseGuardFlow(params: CloseGuardFlowParams) {
  const {
    window,
    contents,
    platform,
    isTrustedRendererPage,
    isQuitting,
    keepInTray,
    getCloseBehavior,
    state,
  } = params

  const canHideToTray = (): boolean =>
    !state.bypassTray &&
    keepInTray() &&
    !window.isDestroyed() &&
    !contents.isDestroyed() &&
    isTrustedRendererPage(contents.getURL())

  const hideWindowForTray = (): void => {
    hideWindowToTray(window, platform, () => !state.disposed && !isQuitting() && canHideToTray())
  }

  const requestRendererCloseDecision = buildRendererCloseRequest({
    window,
    contents,
    isTrustedRendererPage,
    keepInTray,
    onConfirmQuit: params.onConfirmQuit,
    state,
  })

  const requestQuit = (): void => {
    if (state.disposed || isQuitting()) return
    state.closePromptActive = false
    if (state.rendererDocumentEdited) {
      state.pendingQuit = true
      requestRendererCloseDecision()
      return
    }
    // 确认进入退出路径后立即绕过托盘隐藏，避免并发关闭事件或滞后弹窗回调把退出劫持为隐藏到托盘。
    state.bypassTray = true
    params.onConfirmQuit()
  }

  const hideToTray = (): void => {
    if (state.disposed || isQuitting() || window.isDestroyed()) return
    if (!window.isVisible()) return
    if (canHideToTray()) {
      hideWindowForTray()
      return
    }
    window.close()
  }

  const prompt = buildClosePromptHandlers({
    window,
    contents,
    isTrustedRendererPage,
    isQuitting,
    saveCloseBehavior: params.saveCloseBehavior,
    confirmCustomPrompt: params.confirmCustomPrompt,
    hideWindowForTray,
    requestQuit,
    state,
  })

  const requestCloseWithPolicy = (): void => {
    if (state.disposed || isQuitting() || window.isDestroyed()) return
    if (!canHideToTray()) {
      window.close()
      return
    }
    const behavior = getCloseBehavior()
    if (behavior === 'tray') hideWindowForTray()
    else if (behavior === 'quit') requestQuit()
    else prompt.openClosePrompt()
  }

  return {
    canHideToTray,
    requestRendererCloseDecision,
    requestQuit,
    hideToTray,
    applyClosePromptDecision: prompt.applyClosePromptDecision,
    requestCloseWithPolicy,
  }
}

function registerCloseGuardIpc(params: {
  readonly window: BrowserWindow
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly onDocumentEditedChanged: () => Promise<void>
  readonly onConfirmQuit: () => void
  readonly applyClosePromptDecision: (decision: DesktopClosePromptDecision) => void
  readonly state: CloseGuardState
}): void {
  const {
    window,
    assertSender,
    onDocumentEditedChanged,
    onConfirmQuit,
    applyClosePromptDecision,
    state,
  } = params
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
      state.closePromptActive = false
      state.bypassTray = true
      onConfirmQuit()
      return
    }
    state.allowWindowClose = true
    window.close()
  })

  ipcMain.handle(LIFECYCLE_CHANNELS.closePromptDecision, (event, decisionInput: unknown) => {
    assertSender(event)
    const decision = parseClosePromptDecision(decisionInput)
    if (!state.closePromptActive) return
    state.closePromptActive = false
    applyClosePromptDecision(decision)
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
    state.closePromptActive = false
    state.pendingQuit = false
    if (wasEdited) void onDocumentEditedChanged().catch(() => undefined)
  }
  const onProcessGone = (): void => {
    const shouldQuit = state.pendingQuit
    const wasEdited = state.rendererDocumentEdited
    state.rendererDocumentEdited = false
    state.closeRequestOutstanding = false
    state.closePromptActive = false
    state.pendingQuit = false
    if (shouldQuit) {
      onConfirmQuit()
      return
    }
    if (wasEdited) void onDocumentEditedChanged().catch(() => undefined)
  }
  return { onMainNavigate, onProcessGone }
}

/** 安装窗口未保存更改拦截、托盘隐藏与关闭确认握手。 */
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
    closePromptActive: false,
    disposed: false,
  }
  const flow = createCloseGuardFlow({
    window,
    contents,
    platform,
    isTrustedRendererPage: options.isTrustedRendererPage,
    isQuitting,
    keepInTray: options.keepInTray ?? (() => false),
    getCloseBehavior: options.getCloseBehavior ?? (() => 'ask'),
    ...(options.saveCloseBehavior === undefined
      ? {}
      : { saveCloseBehavior: options.saveCloseBehavior }),
    ...(options.confirmAltF4Exit === undefined
      ? {}
      : { confirmCustomPrompt: options.confirmAltF4Exit }),
    onConfirmQuit,
    state,
  })
  const reset = createRendererResetHandlers(state, onDocumentEditedChanged, onConfirmQuit)
  const handleWindowClose = (event: Event): void => {
    if (state.disposed || isQuitting() || state.allowWindowClose || contents.isDestroyed()) return
    if (flow.canHideToTray()) {
      event.preventDefault()
      flow.requestCloseWithPolicy()
      return
    }
    if (!state.rendererDocumentEdited) return
    event.preventDefault()
    flow.requestRendererCloseDecision()
  }
  const handleBeforeInputEvent = (event: Event, input: Input): void => {
    if (options.isShortcutCapturing?.() === true || !flow.canHideToTray()) return
    const closeShortcut = resolveShortcut('closeWindow', options.getShortcuts?.(), platform)
    const matched =
      (closeShortcut !== null && matchElectronInput(input, closeShortcut, platform)) ||
      (closeShortcut === 'Alt+F4' && isWindowsAltF4Input(input, platform))
    if (!matched) return
    event.preventDefault()
    flow.requestCloseWithPolicy()
  }

  registerCloseGuardIpc({
    window,
    assertSender,
    onDocumentEditedChanged,
    onConfirmQuit,
    applyClosePromptDecision: flow.applyClosePromptDecision,
    state,
  })
  window.on('close', handleWindowClose)
  contents.on('did-navigate', reset.onMainNavigate)
  contents.on('render-process-gone', reset.onProcessGone)
  if (platform === 'win32') contents.on('before-input-event', handleBeforeInputEvent)
  return createWindowCloseGuardHandle({
    state,
    window,
    contents,
    platform,
    isQuitting,
    flow,
    handleWindowClose,
    reset,
    handleBeforeInputEvent,
  })
}

function createWindowCloseGuardHandle(params: {
  readonly state: CloseGuardState
  readonly window: BrowserWindow
  readonly contents: Electron.WebContents
  readonly platform: NodeJS.Platform
  readonly isQuitting: () => boolean
  readonly flow: ReturnType<typeof createCloseGuardFlow>
  readonly handleWindowClose: (event: Event) => void
  readonly reset: ReturnType<typeof createRendererResetHandlers>
  readonly handleBeforeInputEvent: (event: Event, input: Input) => void
}): WindowCloseGuard {
  const {
    state,
    window,
    contents,
    platform,
    isQuitting,
    flow,
    handleWindowClose,
    reset,
    handleBeforeInputEvent,
  } = params
  return {
    isDocumentEdited: () => state.rendererDocumentEdited,
    handleBeforeQuit(event: Event): boolean {
      if (isQuitting()) {
        event.preventDefault()
        return true
      }
      state.closePromptActive = false
      if (state.rendererDocumentEdited) {
        event.preventDefault()
        state.pendingQuit = true
        flow.requestRendererCloseDecision()
        return true
      }
      state.bypassTray = true
      return false
    },
    requestQuit: flow.requestQuit,
    hideToTray: flow.hideToTray,
    promptAltF4Exit: flow.requestCloseWithPolicy,
    setBypassTray(bypass: boolean) {
      state.bypassTray = bypass
    },
    dispose() {
      if (state.disposed) return
      state.disposed = true
      state.closePromptActive = false
      ipcMain.removeHandler(LIFECYCLE_CHANNELS.documentEdited)
      ipcMain.removeHandler(LIFECYCLE_CHANNELS.closeDecision)
      ipcMain.removeHandler(LIFECYCLE_CHANNELS.closePromptDecision)
      window.removeListener('close', handleWindowClose)
      contents.removeListener('did-navigate', reset.onMainNavigate)
      contents.removeListener('render-process-gone', reset.onProcessGone)
      if (platform === 'win32')
        contents.removeListener('before-input-event', handleBeforeInputEvent)
    },
  }
}
