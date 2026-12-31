/**
 * 桌面主窗口状态与 IPC 控制器（运行在 Electron 主进程）：
 * 协调跨平台窗口状态快照广播、Windows 11 Acrylic 背景合成与无障碍降级、
 * 全屏/最大化状态机装配，以及仅面向受信任本地主页面的窗口动作和原生编辑命令白名单。
 * 持有窗口 IPC 处理器、`nativeTheme` 订阅、窗口事件监听、防抖定时器与底层视觉控制器，
 * 窗口关闭或调用 `dispose()` 时全部统一释放。
 */
import { release } from 'node:os'
import { ipcMain, nativeTheme, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { DesktopShortcutOverrides } from '../shared/shortcuts.ts'
import {
  DESKTOP_EDIT_ACTIONS,
  DESKTOP_WINDOW_CHANNELS,
  type DesktopCanvasComposition,
  type DesktopEditAction,
  type DesktopWindowAction,
  type DesktopWindowState,
} from '../shared/window.ts'
import { installWindowBackground, type WindowBackgroundController } from './window-background.ts'
import { WindowDisplayCoordinator } from './window-display-state.ts'

const WINDOWS_11_22H2_BUILD = 22_621
const CLIP_PUBLISH_DEBOUNCE_MS = 32
const DARK_OPAQUE_CANVAS_COLOR = '#101113'
const LIGHT_OPAQUE_CANVAS_COLOR = '#f3f4f6'
const TRANSPARENT_CANVAS_COLOR = '#00000000'

const VALID_WINDOW_ACTIONS = new Set<string>([
  'minimize',
  'toggle-maximize',
  'toggle-fullscreen',
  'close',
  'hide-to-tray',
])
const VALID_EDIT_ACTIONS = new Set<string>(DESKTOP_EDIT_ACTIONS)

/** 安装主窗口状态与控制 IPC 所需的宿主配置。 */
export interface WindowControllerOptions {
  readonly window: BrowserWindow
  readonly isTrustedPage: (url: string) => boolean
  readonly platform?: string
  readonly osRelease?: string
  readonly getShortcuts?: () => DesktopShortcutOverrides | undefined
  readonly isShortcutCapturing?: () => boolean
  readonly onHideToTray?: () => void
}

/** 主窗口控制器的对外操作句柄。 */
export interface WindowController {
  read(): DesktopWindowState
  publish(): void
  toggleFullScreen(): void
  dispose(): void
}

interface StatePublisher {
  publish(): void
  publishIfChanged(): void
  dispose(): void
}

interface CompositionCoordinator {
  readMode(): DesktopCanvasComposition
  sync(): void
  handleThemeUpdated(): void
  handleBackdropFailure(error: unknown): void
}

function isAccessibilityRestricted(): boolean {
  return (
    nativeTheme.prefersReducedTransparency ||
    nativeTheme.shouldUseHighContrastColors ||
    nativeTheme.inForcedColorsMode
  )
}

function resolveOpaqueCanvasColor(): string {
  return nativeTheme.shouldUseDarkColors ? DARK_OPAQUE_CANVAS_COLOR : LIGHT_OPAQUE_CANVAS_COLOR
}

function resolveCanvasBackgroundColor(useAcrylic: boolean): string {
  if (useAcrylic) return TRANSPARENT_CANVAS_COLOR
  return resolveOpaqueCanvasColor()
}

/** 判断当前操作系统版本是否支持 Windows 11 22H2（Build 22621+）原生 Acrylic 合成背景。 */
export function supportsWindowsBackdrop(platform: string, version: string): boolean {
  if (platform !== 'win32') return false
  const [major = 0, , build = 0] = version.split('.').map(Number)
  return major > 10 || (major === 10 && build >= WINDOWS_11_22H2_BUILD)
}

function createStatePublisher(params: {
  readonly win: BrowserWindow
  readonly contents: BrowserWindow['webContents']
  readonly isDisposed: () => boolean
  readonly isTrustedPage: (url: string) => boolean
  readonly readState: () => DesktopWindowState
}): StatePublisher {
  const { win, contents, isDisposed, isTrustedPage, readState } = params
  let lastSnapshotJson = ''
  let lastCoreJson = ''
  let debounceTimer: ReturnType<typeof setTimeout> | undefined

  const cancelDebounce = (): void => {
    if (debounceTimer === undefined) return
    clearTimeout(debounceTimer)
    debounceTimer = undefined
  }

  const canDeliver = (): boolean =>
    !isDisposed() &&
    !win.isDestroyed() &&
    !contents.isDestroyed() &&
    isTrustedPage(contents.getURL())

  const emitSnapshot = (snapshot: DesktopWindowState): void => {
    cancelDebounce()
    lastSnapshotJson = JSON.stringify(snapshot)
    lastCoreJson = JSON.stringify({ ...snapshot, canvasClip: undefined })
    contents.send(DESKTOP_WINDOW_CHANNELS.changed, snapshot)
  }

  return {
    publish(): void {
      if (!canDeliver()) return
      emitSnapshot(readState())
    },
    publishIfChanged(): void {
      if (!canDeliver()) return
      const next = readState()
      const serialized = JSON.stringify(next)
      if (serialized === lastSnapshotJson) return
      const coreSerialized = JSON.stringify({ ...next, canvasClip: undefined })
      if (coreSerialized !== lastCoreJson) {
        emitSnapshot(next)
        return
      }
      // 拖动边角缩放期间仅 canvasClip 像素变化时做 32ms 尾沿合并，避免每像素派发全量状态 IPC。
      cancelDebounce()
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined
        if (!canDeliver()) return
        const settled = readState()
        if (JSON.stringify(settled) !== lastSnapshotJson) emitSnapshot(settled)
      }, CLIP_PUBLISH_DEBOUNCE_MS)
    },
    dispose: cancelDebounce,
  }
}

function createCompositionCoordinator(params: {
  readonly win: BrowserWindow
  readonly platform: string
  readonly backdropSupported: boolean
  readonly isDisposed: () => boolean
  readonly getBackground: () => WindowBackgroundController | undefined
  readonly publish: () => void
}): CompositionCoordinator {
  const { win, platform, backdropSupported, isDisposed, getBackground, publish } = params
  let mode: DesktopCanvasComposition = platform === 'darwin' ? 'transparent' : 'opaque'
  let backdropFailed = false
  let wasRestricted = isAccessibilityRestricted()

  const fallbackToOpaque = (error: unknown): void => {
    backdropFailed = true
    mode = 'opaque'
    try {
      getBackground()?.setEnabled(false)
    } catch (cleanupError) {
      console.warn('释放 Windows 背景失败：', cleanupError)
    }
    try {
      if (backdropSupported) win.setBackgroundMaterial('none')
    } catch (cleanupError) {
      console.warn('关闭 Windows 系统背景失败：', cleanupError)
    }
    win.setBackgroundColor(resolveOpaqueCanvasColor())
    console.warn('Windows 背景合成不可用，已使用实色画布：', error)
  }

  const sync = (): void => {
    if (isDisposed() || win.isDestroyed() || platform !== 'win32') return
    const restricted = isAccessibilityRestricted()
    const useAcrylic = backdropSupported && !backdropFailed && !restricted
    try {
      // 保留无边框可缩放窗口并交由 DirectComposition 矢量裁剪承担 26 DIP 抗锯齿圆角与透明后景。
      if (backdropSupported) win.setBackgroundMaterial(useAcrylic ? 'acrylic' : 'none')
      win.setBackgroundColor(resolveCanvasBackgroundColor(useAcrylic))
      getBackground()?.setEnabled(useAcrylic)
      mode = useAcrylic ? 'acrylic' : 'opaque'
    } catch (error) {
      fallbackToOpaque(error)
    }
    publish()
  }

  return {
    readMode: () => mode,
    sync,
    handleThemeUpdated(): void {
      const restricted = isAccessibilityRestricted()
      // 仅当系统透明或高对比度无障碍限制由开启切回关闭时重探合成，普通明暗切换不反复重试。
      if (wasRestricted && !restricted) backdropFailed = false
      wasRestricted = restricted
      sync()
    },
    handleBackdropFailure(error: unknown): void {
      backdropFailed = true
      console.warn('Windows 背景裁剪不可用，已使用实色画布：', error)
      sync()
    },
  }
}

function executeWindowAction(
  action: DesktopWindowAction,
  deps: {
    readonly win: BrowserWindow
    readonly displayState: WindowDisplayCoordinator
    readonly onHideToTray?: () => void
  },
): void {
  const { win, displayState, onHideToTray } = deps
  if (action === 'minimize') {
    if (!win.isMinimizable()) throw new Error('当前窗口不能最小化')
    win.minimize()
    return
  }
  if (action === 'toggle-maximize') {
    displayState.toggleMaximize()
    return
  }
  if (action === 'toggle-fullscreen') {
    displayState.toggleFullScreen()
    return
  }
  if (action === 'hide-to-tray' && onHideToTray !== undefined) {
    onHideToTray()
    return
  }
  // close 与未配置托盘回调的 hide-to-tray 均走标准关闭事件，保留未保存保护与退出清理。
  win.close()
}

function registerWindowIpcHandlers(params: {
  readonly win: BrowserWindow
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly readState: () => DesktopWindowState
  readonly displayState: WindowDisplayCoordinator
  readonly onHideToTray?: () => void
}): () => void {
  const { win, assertSender, readState, displayState, onHideToTray } = params
  ipcMain.handle(DESKTOP_WINDOW_CHANNELS.read, (event, ...args: unknown[]) => {
    assertSender(event)
    if (args.length !== 0) throw new Error('窗口状态请求不能携带参数')
    return readState()
  })
  ipcMain.handle(DESKTOP_WINDOW_CHANNELS.act, (event, ...args: unknown[]) => {
    assertSender(event)
    if (args.length !== 1 || typeof args[0] !== 'string' || !VALID_WINDOW_ACTIONS.has(args[0])) {
      throw new Error('窗口动作无效')
    }
    executeWindowAction(args[0] as DesktopWindowAction, {
      win,
      displayState,
      ...(onHideToTray === undefined ? {} : { onHideToTray }),
    })
  })
  ipcMain.handle(DESKTOP_WINDOW_CHANNELS.edit, (event, ...args: unknown[]) => {
    assertSender(event)
    if (args.length !== 1 || typeof args[0] !== 'string' || !VALID_EDIT_ACTIONS.has(args[0])) {
      throw new Error('窗口编辑动作无效')
    }
    // 直接触发 Chromium 原生编辑命令，不向 renderer 透传剪贴板明文读取权限。
    event.sender[args[0] as DesktopEditAction]()
  })
  return () => {
    ipcMain.removeHandler(DESKTOP_WINDOW_CHANNELS.read)
    ipcMain.removeHandler(DESKTOP_WINDOW_CHANNELS.act)
    ipcMain.removeHandler(DESKTOP_WINDOW_CHANNELS.edit)
  }
}

function createTrustedSenderAssertion(params: {
  readonly win: BrowserWindow
  readonly contents: BrowserWindow['webContents']
  readonly isDisposed: () => boolean
  readonly isTrustedPage: (url: string) => boolean
}): (event: IpcMainInvokeEvent) => void {
  const { win, contents, isDisposed, isTrustedPage } = params
  return event => {
    const trusted =
      !isDisposed() &&
      !win.isDestroyed() &&
      event.sender === contents &&
      event.senderFrame !== null &&
      event.senderFrame === contents.mainFrame &&
      isTrustedPage(event.senderFrame.url)
    if (!trusted) throw new Error('窗口请求不是来自受信任的本地主页面')
  }
}

function bindWindowLifecycleListeners(params: {
  readonly win: BrowserWindow
  readonly contents: BrowserWindow['webContents']
  readonly platform: string
  readonly displayState: WindowDisplayCoordinator
  readonly publisher: StatePublisher
  readonly composition: CompositionCoordinator
}): () => void {
  const { win, contents, platform, displayState, publisher, composition } = params
  win.on('minimize', publisher.publish)
  win.on('restore', publisher.publish)
  // 拖动窗口或普通缩放通常不改变最大化/合成状态，按状态去重避免每秒发送大量冗余 IPC。
  win.on('resize', publisher.publishIfChanged)
  win.on('move', publisher.publishIfChanged)
  contents.on('did-finish-load', publisher.publish)
  if (platform === 'win32') {
    contents.on('before-input-event', displayState.handleBeforeInputEvent)
  }
  nativeTheme.on('updated', composition.handleThemeUpdated)

  return () => {
    nativeTheme.removeListener('updated', composition.handleThemeUpdated)
    win.removeListener('maximize', displayState.handleMaximizeBoundary)
    win.removeListener('unmaximize', displayState.handleMaximizeBoundary)
    win.removeListener('minimize', publisher.publish)
    win.removeListener('restore', publisher.publish)
    win.removeListener('resize', publisher.publishIfChanged)
    win.removeListener('move', publisher.publishIfChanged)
    win.removeListener('enter-full-screen', displayState.handleEnterFullScreen)
    win.removeListener('leave-full-screen', displayState.handleLeaveFullScreen)
    contents.removeListener('did-finish-load', publisher.publish)
    if (platform === 'win32') {
      contents.removeListener('before-input-event', displayState.handleBeforeInputEvent)
    }
  }
}

function readWindowSnapshot(params: {
  readonly win: BrowserWindow
  readonly platform: string
  readonly displayState: WindowDisplayCoordinator
  readonly composition: CompositionCoordinator
  readonly backgroundRef: { readonly current?: WindowBackgroundController }
}): DesktopWindowState {
  const { win, platform, displayState, composition, backgroundRef } = params
  return {
    platform,
    maximized: win.isMaximized(),
    maximizable: win.isResizable() && win.isMaximizable(),
    minimizable: win.isMinimizable(),
    fullscreen: displayState.isFullScreen(),
    canvasComposition: composition.readMode(),
    cornerRadius: backgroundRef.current?.readCornerRadius() ?? 0,
    canvasClip: backgroundRef.current?.readClip(),
  }
}

function attachDisplayAndBackground(params: {
  readonly win: BrowserWindow
  readonly platform: string
  readonly displayState: WindowDisplayCoordinator
  readonly composition: CompositionCoordinator
  readonly publisher: StatePublisher
}): WindowBackgroundController {
  const { win, platform, displayState, composition, publisher } = params
  // 先注册全屏与最大化状态机监听，确保后续安装的圆角与窗口形状订阅在同轮事件中读取到已更新状态。
  win.on('maximize', displayState.handleMaximizeBoundary)
  win.on('unmaximize', displayState.handleMaximizeBoundary)
  win.on('enter-full-screen', displayState.handleEnterFullScreen)
  win.on('leave-full-screen', displayState.handleLeaveFullScreen)
  return installWindowBackground(win, platform, composition.handleBackdropFailure, {
    readFullScreen: displayState.isFullScreen,
    onShapeChanged: publisher.publishIfChanged,
  })
}

function createControllerDisposer(params: {
  readonly win: BrowserWindow
  readonly markDisposed: () => boolean
  readonly publisher: StatePublisher
  readonly displayState: WindowDisplayCoordinator
  readonly unregisterIpc: () => void
  readonly unbindEvents: () => void
  readonly getBackground: () => WindowBackgroundController | undefined
}): () => void {
  const dispose = (): void => {
    if (!params.markDisposed()) return
    params.publisher.dispose()
    params.displayState.clearPendingMaximize()
    params.unregisterIpc()
    params.win.removeListener('closed', dispose)
    params.unbindEvents()
    try {
      params.getBackground()?.dispose()
    } catch (error) {
      console.warn('释放 Windows 窗口视觉失败：', error)
    }
  }
  return dispose
}

function assembleWindowSubsystems(params: {
  readonly options: WindowControllerOptions
  readonly contents: BrowserWindow['webContents']
  readonly platform: string
  readonly isDisposed: () => boolean
  readonly backgroundRef: { current?: WindowBackgroundController }
}) {
  const { options, contents, platform, isDisposed, backgroundRef } = params
  const win = options.window
  const backdropSupported = supportsWindowsBackdrop(platform, options.osRelease ?? release())
  const read = (): DesktopWindowState =>
    readWindowSnapshot({ win, platform, displayState, composition, backgroundRef })
  const publisher = createStatePublisher({
    win,
    contents,
    isDisposed,
    isTrustedPage: options.isTrustedPage,
    readState: read,
  })
  const composition = createCompositionCoordinator({
    win,
    platform,
    backdropSupported,
    isDisposed,
    getBackground: () => backgroundRef.current,
    publish: publisher.publish,
  })
  const displayState = new WindowDisplayCoordinator({
    win,
    platform,
    publish: publisher.publish,
    onTransition: () => {
      backgroundRef.current?.refreshShape?.()
    },
    ...(options.getShortcuts === undefined ? {} : { getShortcuts: options.getShortcuts }),
    ...(options.isShortcutCapturing === undefined
      ? {}
      : { isShortcutCapturing: options.isShortcutCapturing }),
  })
  return { read, publisher, composition, displayState }
}

/**
 * 为启动页与工作台主窗口安装跨平台窗口控制、圆角视觉同步与背景合成控制器。
 * 所有 IPC 仅接受来自本窗口受信任主 frame 的请求；窗口关闭或调用 `dispose()` 时释放全部订阅与原生资源。
 */
export function installWindowController(options: WindowControllerOptions): WindowController {
  const win = options.window
  // 提前捕获 webContents 引用，确保在窗口已销毁触发 closed 清理时不再次访问 win.webContents getter。
  const contents = win.webContents
  const platform = options.platform ?? process.platform
  let disposed = false
  const isDisposed = (): boolean => disposed
  const backgroundRef: { current?: WindowBackgroundController } = {}

  const { read, publisher, composition, displayState } = assembleWindowSubsystems({
    options,
    contents,
    platform,
    isDisposed,
    backgroundRef,
  })
  backgroundRef.current = attachDisplayAndBackground({
    win,
    platform,
    displayState,
    composition,
    publisher,
  })
  const assertSender = createTrustedSenderAssertion({
    win,
    contents,
    isDisposed,
    isTrustedPage: options.isTrustedPage,
  })
  const unregisterIpc = registerWindowIpcHandlers({
    win,
    assertSender,
    readState: read,
    displayState,
    ...(options.onHideToTray === undefined ? {} : { onHideToTray: options.onHideToTray }),
  })
  const unbindEvents = bindWindowLifecycleListeners({
    win,
    contents,
    platform,
    displayState,
    publisher,
    composition,
  })
  composition.sync()

  const dispose = createControllerDisposer({
    win,
    markDisposed: () => {
      if (disposed) return false
      disposed = true
      return true
    },
    publisher,
    displayState,
    unregisterIpc,
    unbindEvents,
    getBackground: () => backgroundRef.current,
  })
  win.once('closed', dispose)
  return {
    read,
    publish: publisher.publish,
    toggleFullScreen: displayState.toggleFullScreen,
    dispose,
  }
}
