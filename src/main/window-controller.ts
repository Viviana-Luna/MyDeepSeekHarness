import { release } from 'node:os'
import {
  ipcMain,
  nativeTheme,
  type BrowserWindow,
  type Event as ElectronEvent,
  type Input,
  type IpcMainInvokeEvent,
  type Rectangle,
} from 'electron'
import {
  DESKTOP_EDIT_ACTIONS,
  DESKTOP_WINDOW_CHANNELS,
  type DesktopCanvasComposition,
  type DesktopEditAction,
  type DesktopWindowState,
} from '../shared/window.ts'
import {
  matchElectronInput,
  resolveShortcut,
  type DesktopShortcutOverrides,
} from '../shared/shortcuts.ts'
import { installWindowBackground } from './window-background.ts'

function readOptionalBounds(win: BrowserWindow): Rectangle | undefined {
  return typeof win.getBounds === 'function' ? win.getBounds() : undefined
}

function restoreBoundsIfChanged(win: BrowserWindow, target: Rectangle): void {
  if (typeof win.getBounds !== 'function' || typeof win.setBounds !== 'function') return
  const current = win.getBounds()
  if (
    current.x !== target.x ||
    current.y !== target.y ||
    current.width !== target.width ||
    current.height !== target.height
  ) {
    win.setBounds(target)
  }
}

/**
 * 统一协调全屏、最大化与还原状态切换：
 * Windows 无厚边框窗口在进入全屏后 Electron 的 `isFullScreen()` 仍可能返回 false，
 * 且最大化态直接调用 `setFullScreen(true)` 会被系统忽略；由事件驱动状态机记录真实全屏态与还原矩形，
 * 避免全屏与最大化互相覆盖、反复缩放或还原后缩放热区失效。
 */
function createWindowDisplayStateCoordinator(options: {
  readonly win: BrowserWindow
  readonly platform: string
  readonly publish: () => void
  readonly onDisplayTransition?: () => void
  readonly getShortcuts?: () => DesktopShortcutOverrides | undefined
  readonly isShortcutCapturing?: () => boolean
}) {
  const { win, platform, publish, getShortcuts, isShortcutCapturing } = options
  let fullScreen = win.isFullScreen()
  let restoreMaximizedAfterFullScreen = false
  let normalBoundsBeforeFullScreen: Rectangle | undefined
  let transitioning = false

  const isFullScreen = (): boolean => fullScreen || win.isFullScreen()

  const runTransition = (work: () => void): void => {
    transitioning = true
    try {
      work()
    } finally {
      transitioning = false
    }
    options.onDisplayTransition?.()
    publish()
  }

  const enterFullScreen = (): void => {
    if (typeof win.isFullScreenable === 'function' && !win.isFullScreenable()) {
      throw new Error('当前窗口不能切换全屏')
    }
    restoreMaximizedAfterFullScreen = win.isMaximized()
    runTransition(() => {
      if (platform === 'win32' && win.isMaximized()) win.unmaximize()
      normalBoundsBeforeFullScreen = readOptionalBounds(win)
      fullScreen = true
      win.setFullScreen(true)
    })
  }

  const exitFullScreen = (): void => {
    const shouldRemaximize = restoreMaximizedAfterFullScreen
    const savedBounds = normalBoundsBeforeFullScreen
    restoreMaximizedAfterFullScreen = false
    normalBoundsBeforeFullScreen = undefined
    runTransition(() => {
      fullScreen = false
      win.setFullScreen(false)
      if (platform !== 'win32') return
      if (savedBounds !== undefined) restoreBoundsIfChanged(win, savedBounds)
      if (shouldRemaximize) win.maximize()
    })
  }

  const toggleFullScreen = (): void => {
    if (isFullScreen()) exitFullScreen()
    else enterFullScreen()
  }

  const toggleMaximize = (): void => {
    if (!win.isResizable() || !win.isMaximizable()) throw new Error('当前窗口不能最大化')
    if (isFullScreen()) {
      const savedBounds = normalBoundsBeforeFullScreen
      restoreMaximizedAfterFullScreen = false
      normalBoundsBeforeFullScreen = undefined
      runTransition(() => {
        fullScreen = false
        win.setFullScreen(false)
        if (platform === 'darwin') {
          // macOS 退出原生全屏存在异步动画窗口，待退出事件落稳后再执行最大化避免被系统忽略。
          win.once('leave-full-screen', () => {
            if (!win.isDestroyed()) win.maximize()
          })
          return
        }
        if (platform === 'win32' && savedBounds !== undefined) {
          restoreBoundsIfChanged(win, savedBounds)
        }
        win.maximize()
      })
      return
    }
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  }

  const handleEnterFullScreen = (): void => {
    fullScreen = true
    if (!transitioning) publish()
  }
  const handleLeaveFullScreen = (): void => {
    fullScreen = false
    if (!transitioning) publish()
  }
  const handleMaximizeBoundary = (): void => {
    if (fullScreen && !win.isFullScreen()) fullScreen = false
    if (!transitioning) publish()
  }
  const handleBeforeInputEvent = (event: ElectronEvent, input: Input): void => {
    if (platform !== 'win32' || isShortcutCapturing?.() === true) return
    const fullscreenShortcut = resolveShortcut('toggleFullscreen', getShortcuts?.(), platform)
    if (!matchElectronInput(input, fullscreenShortcut, platform)) return
    event.preventDefault()
    if (typeof win.isFullScreenable === 'function' && !win.isFullScreenable()) return
    toggleFullScreen()
  }

  return {
    isFullScreen,
    toggleFullScreen,
    toggleMaximize,
    handleEnterFullScreen,
    handleLeaveFullScreen,
    handleMaximizeBoundary,
    handleBeforeInputEvent,
  }
}

export function supportsWindowsBackdrop(platform: string, version: string): boolean {
  const [major = 0, , build = 0] = version.split('.').map(Number)
  return platform === 'win32' && (major > 10 || (major === 10 && build >= 22_621))
}

/** 启动页与工作台共用窗口按钮；只接受本窗口、受信任页面的主 frame。 */
export function installWindowController(options: {
  window: BrowserWindow
  isTrustedPage: (url: string) => boolean
  platform?: string
  osRelease?: string
  getShortcuts?: () => DesktopShortcutOverrides | undefined
  isShortcutCapturing?: () => boolean
}) {
  const win = options.window
  const contents = win.webContents
  const platform = options.platform ?? process.platform
  const backdropSupported = supportsWindowsBackdrop(platform, options.osRelease ?? release())
  let disposed = false
  let canvasComposition: DesktopCanvasComposition = platform === 'darwin' ? 'transparent' : 'opaque'
  let backdropFailed = false
  let wasAccessibilityRestricted =
    nativeTheme.prefersReducedTransparency ||
    nativeTheme.shouldUseHighContrastColors ||
    nativeTheme.inForcedColorsMode
  let clipPublishTimer: ReturnType<typeof setTimeout> | undefined

  const read = (): DesktopWindowState => ({
    platform,
    maximized: win.isMaximized(),
    maximizable: win.isResizable() && win.isMaximizable(),
    minimizable: win.isMinimizable(),
    fullscreen: displayState.isFullScreen(),
    canvasComposition,
    cornerRadius: background.readCornerRadius(),
    canvasClip: background.readClip(),
  })
  const assertSender = (event: IpcMainInvokeEvent): void => {
    if (
      disposed ||
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      event.senderFrame === null ||
      event.senderFrame !== win.webContents.mainFrame ||
      !options.isTrustedPage(event.senderFrame.url)
    ) {
      throw new Error('窗口请求不是来自受信任的本地主页面')
    }
  }
  let lastPublished = ''
  let lastPublishedWithoutClip = ''
  const clearClipPublishTimer = (): void => {
    if (clipPublishTimer !== undefined) {
      clearTimeout(clipPublishTimer)
      clipPublishTimer = undefined
    }
  }
  const sendSnapshot = (next: DesktopWindowState): void => {
    clearClipPublishTimer()
    lastPublished = JSON.stringify(next)
    lastPublishedWithoutClip = JSON.stringify({ ...next, canvasClip: undefined })
    win.webContents.send(DESKTOP_WINDOW_CHANNELS.changed, next)
  }
  const canSend = (): boolean =>
    !disposed &&
    !win.isDestroyed() &&
    !win.webContents.isDestroyed() &&
    options.isTrustedPage(win.webContents.getURL())
  const publish = (): void => {
    if (!canSend()) return
    sendSnapshot(read())
  }
  const publishIfChanged = (): void => {
    if (!canSend()) return
    const next = read()
    const serialized = JSON.stringify(next)
    if (serialized === lastPublished) return
    const withoutClip = JSON.stringify({ ...next, canvasClip: undefined })
    if (withoutClip !== lastPublishedWithoutClip) {
      sendSnapshot(next)
      return
    }
    // 拖拽缩放期间仅 canvasClip 像素变化时做 32ms 尾沿合并，避免每像素派发全量窗口 IPC。
    clearClipPublishTimer()
    clipPublishTimer = setTimeout(() => {
      clipPublishTimer = undefined
      if (!canSend()) return
      const settled = read()
      if (JSON.stringify(settled) !== lastPublished) sendSnapshot(settled)
    }, 32)
  }
  const updateComposition = (): void => {
    if (disposed || win.isDestroyed() || platform !== 'win32') return
    const restricted =
      nativeTheme.prefersReducedTransparency ||
      nativeTheme.shouldUseHighContrastColors ||
      nativeTheme.inForcedColorsMode
    const useAcrylic = backdropSupported && !backdropFailed && !restricted
    const next: DesktopCanvasComposition = useAcrylic ? 'acrylic' : 'opaque'
    try {
      // 保留普通可缩放窗口并交给原生 DirectComposition 矢量裁剪承担 26 DIP 抗锯齿圆角与后景透明合成。
      if (backdropSupported) win.setBackgroundMaterial(useAcrylic ? 'acrylic' : 'none')
      win.setBackgroundColor(
        useAcrylic ? '#00000000' : nativeTheme.shouldUseDarkColors ? '#101113' : '#f3f4f6',
      )
      background.setEnabled(useAcrylic)
      canvasComposition = next
    } catch (error) {
      backdropFailed = true
      canvasComposition = 'opaque'
      try {
        background.setEnabled(false)
      } catch (cleanupError) {
        console.warn('释放 Windows 背景失败：', cleanupError)
      }
      try {
        if (backdropSupported) win.setBackgroundMaterial('none')
      } catch (cleanupError) {
        console.warn('关闭 Windows 系统背景失败：', cleanupError)
      }
      win.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#101113' : '#f3f4f6')
      console.warn('Windows 背景合成不可用，已使用实色画布：', error)
    }
    publish()
  }
  const handleThemeUpdated = (): void => {
    const restricted =
      nativeTheme.prefersReducedTransparency ||
      nativeTheme.shouldUseHighContrastColors ||
      nativeTheme.inForcedColorsMode
    // 仅在系统透明/高对比度无障碍限制由开启切换回关闭时允许重探合成，普通明暗主题切换不反复重试。
    if (wasAccessibilityRestricted && !restricted) backdropFailed = false
    wasAccessibilityRestricted = restricted
    updateComposition()
  }
  const displayState = createWindowDisplayStateCoordinator({
    win,
    platform,
    publish,
    onDisplayTransition: () => {
      background.refreshShape?.()
    },
    ...(options.getShortcuts === undefined ? {} : { getShortcuts: options.getShortcuts }),
    ...(options.isShortcutCapturing === undefined
      ? {}
      : { isShortcutCapturing: options.isShortcutCapturing }),
  })
  const background = installWindowBackground(
    win,
    platform,
    error => {
      backdropFailed = true
      console.warn('Windows 背景裁剪不可用，已使用实色画布：', error)
      updateComposition()
    },
    {
      readFullScreen: displayState.isFullScreen,
      onShapeChanged: publishIfChanged,
    },
  )

  ipcMain.handle(DESKTOP_WINDOW_CHANNELS.read, (event, ...args: unknown[]) => {
    assertSender(event)
    if (args.length !== 0) throw new Error('窗口状态请求不能携带参数')
    return read()
  })
  ipcMain.handle(DESKTOP_WINDOW_CHANNELS.act, (event, ...args: unknown[]) => {
    assertSender(event)
    if (
      args.length !== 1 ||
      typeof args[0] !== 'string' ||
      !['minimize', 'toggle-maximize', 'toggle-fullscreen', 'close'].includes(args[0])
    ) {
      throw new Error('窗口动作无效')
    }
    const action = args[0]
    if (action === 'minimize') {
      if (!win.isMinimizable()) throw new Error('当前窗口不能最小化')
      win.minimize()
    } else if (action === 'toggle-maximize') {
      displayState.toggleMaximize()
    } else if (action === 'toggle-fullscreen') {
      displayState.toggleFullScreen()
    } else if (action === 'close') {
      // 经过原有关闭事件，保留未保存文档保护及运行核心的退出清理。
      win.close()
    }
  })
  ipcMain.handle(DESKTOP_WINDOW_CHANNELS.edit, (event, ...args: unknown[]) => {
    assertSender(event)
    if (
      args.length !== 1 ||
      typeof args[0] !== 'string' ||
      !(DESKTOP_EDIT_ACTIONS as readonly string[]).includes(args[0])
    ) {
      throw new Error('窗口编辑动作无效')
    }
    const action = args[0] as DesktopEditAction
    // 复用 Chromium 原生编辑命令，不向 renderer 透传剪贴板读取权限。
    event.sender[action]()
  })
  win.on('maximize', displayState.handleMaximizeBoundary)
  win.on('unmaximize', displayState.handleMaximizeBoundary)
  win.on('minimize', publish)
  win.on('restore', publish)
  // 普通缩放不会改变窗口最大化或合成状态，按状态去重避免拖动边角时每秒派发上百次无效 IPC。
  win.on('resize', publishIfChanged)
  win.on('move', publishIfChanged)
  win.on('enter-full-screen', displayState.handleEnterFullScreen)
  win.on('leave-full-screen', displayState.handleLeaveFullScreen)
  win.webContents.on('did-finish-load', publish)
  if (platform === 'win32') {
    win.webContents.on('before-input-event', displayState.handleBeforeInputEvent)
  }
  nativeTheme.on('updated', handleThemeUpdated)
  updateComposition()

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    clearClipPublishTimer()
    ipcMain.removeHandler(DESKTOP_WINDOW_CHANNELS.read)
    ipcMain.removeHandler(DESKTOP_WINDOW_CHANNELS.act)
    ipcMain.removeHandler(DESKTOP_WINDOW_CHANNELS.edit)
    nativeTheme.removeListener('updated', handleThemeUpdated)
    win.removeListener('closed', dispose)
    win.removeListener('maximize', displayState.handleMaximizeBoundary)
    win.removeListener('unmaximize', displayState.handleMaximizeBoundary)
    win.removeListener('minimize', publish)
    win.removeListener('restore', publish)
    win.removeListener('resize', publishIfChanged)
    win.removeListener('move', publishIfChanged)
    win.removeListener('enter-full-screen', displayState.handleEnterFullScreen)
    win.removeListener('leave-full-screen', displayState.handleLeaveFullScreen)
    contents.removeListener('did-finish-load', publish)
    if (platform === 'win32') {
      contents.removeListener('before-input-event', displayState.handleBeforeInputEvent)
    }
    try {
      background.dispose()
    } catch (error) {
      console.warn('释放 Windows 窗口视觉失败：', error)
    }
  }
  win.once('closed', dispose)
  return { read, publish, toggleFullScreen: displayState.toggleFullScreen, dispose }
}
