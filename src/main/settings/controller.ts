/**
 * 桌面外观设置 IPC 控制器：运行在 Electron 主进程，编排设置读写、快捷键录制态同步与背景图裁剪流程。
 * 持有主进程设置 IPC 处理器、一次性待裁剪背景图内存缓存与过期定时器，以及窗口导航/失焦监听；
 * 窗口关闭或退出时由 `dispose()` 统一清理。
 */

import { randomUUID } from 'node:crypto'
import {
  BrowserWindow,
  dialog,
  ipcMain,
  type Event as ElectronEvent,
  type IpcMainInvokeEvent,
  type NativeImage,
} from 'electron'
import { decodeBackgroundImageFile } from './background-image-decoder.ts'
import {
  DESKTOP_SETTINGS_CHANNELS,
  DesktopSettingsStore,
  DesktopSettingsValidationError,
  parseDesktopBackgroundApplyRequest,
  parseDesktopBackgroundChooseRequest,
  parseDesktopBackgroundSelectionId,
  type DesktopBackgroundCropRect,
  type DesktopBackgroundSelection,
  type DesktopSettingsSnapshot,
} from './desktop-settings.ts'

const MAX_PREVIEW_EDGE = 1_600
const MAX_OUTPUT_EDGE = 4_096
const MAX_ASPECT_LOG_DRIFT = 0.03
const SELECTION_TTL_MS = 5 * 60 * 1_000
const SAFE_SETTINGS_ERROR_MESSAGE = '桌面设置操作失败，请检查应用数据目录权限后重试'

const REGISTERED_SETTINGS_CHANNELS = [
  DESKTOP_SETTINGS_CHANNELS.read,
  DESKTOP_SETTINGS_CHANNELS.update,
  DESKTOP_SETTINGS_CHANNELS.shortcutCapture,
  DESKTOP_SETTINGS_CHANNELS.chooseBackground,
  DESKTOP_SETTINGS_CHANNELS.applyBackground,
  DESKTOP_SETTINGS_CHANNELS.cancelBackground,
  DESKTOP_SETTINGS_CHANNELS.clearBackground,
] as const

interface StagedBackgroundSelection {
  readonly selection: DesktopBackgroundSelection
  readonly image: NativeImage
}

/** 桌面外观设置 IPC 控制器的对外操作与清理接口。 */
export interface DesktopSettingsController {
  requestOpen(): void
  publish(snapshot: DesktopSettingsSnapshot): DesktopSettingsSnapshot
  dispose(): void
}

/** 安装桌面外观设置控制器所需的窗口、存储及校验回调依赖。 */
export interface DesktopSettingsControllerOptions {
  readonly window: BrowserWindow
  readonly store: DesktopSettingsStore
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly isTrustedRendererPage: (url: string) => boolean
  readonly verificationBackgroundPath?: string
  readonly onPublished?: (snapshot: DesktopSettingsSnapshot) => void
  readonly onShortcutCaptureChanged?: (capturing: boolean) => void
}

function downscaleWithinEdge(image: NativeImage, maxEdge: number): NativeImage {
  const { width, height } = image.getSize()
  const scale = Math.min(1, maxEdge / Math.max(width, height))
  if (scale >= 1) return image
  return image.resize({
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    quality: 'best',
  })
}

function renderCroppedBackgroundPng(
  image: NativeImage,
  crop: DesktopBackgroundCropRect,
  targetAspectRatio: number,
): Buffer {
  const source = image.getSize()
  const width = Math.min(Math.max(1, Math.round(crop.width * source.width)), source.width)
  const height = Math.min(Math.max(1, Math.round(crop.height * source.height)), source.height)
  const x = Math.min(Math.max(0, Math.round(crop.x * source.width)), source.width - width)
  const y = Math.min(Math.max(0, Math.round(crop.y * source.height)), source.height - height)
  const actualAspectRatio = width / height
  if (Math.abs(Math.log(actualAspectRatio / targetAspectRatio)) > MAX_ASPECT_LOG_DRIFT) {
    throw new DesktopSettingsValidationError('背景图片裁剪区域与目标浮岛比例不一致')
  }
  const cropped = downscaleWithinEdge(image.crop({ x, y, width, height }), MAX_OUTPUT_EDGE)
  const png = cropped.toPNG()
  if (png.byteLength === 0) throw new DesktopSettingsValidationError('无法生成裁剪后的背景图片')
  return png
}

function sanitizeSettingsError(error: unknown): Error {
  if (error instanceof DesktopSettingsValidationError) return error
  console.error('桌面设置内部操作失败：', error)
  // 底层文件系统异常可能携带本机绝对路径，不能把 cause 原样跨 IPC 暴露给 renderer。
  return new Error(SAFE_SETTINGS_ERROR_MESSAGE)
}

function runSyncGuarded<T>(action: () => T): T {
  try {
    return action()
  } catch (error) {
    throw sanitizeSettingsError(error)
  }
}

async function runAsyncGuarded<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (error) {
    throw sanitizeSettingsError(error)
  }
}

class PendingBackgroundVault {
  private current: (StagedBackgroundSelection & { readonly expiresAt: number }) | undefined
  private expiryTimer: NodeJS.Timeout | undefined

  retain(staged: StagedBackgroundSelection): void {
    this.clear()
    const selectionId = staged.selection.id
    this.current = { ...staged, expiresAt: Date.now() + SELECTION_TTL_MS }
    this.expiryTimer = setTimeout(() => {
      this.clear(selectionId)
    }, SELECTION_TTL_MS)
    this.expiryTimer.unref()
  }

  requireValid(selectionId: string): StagedBackgroundSelection {
    if (
      this.current === undefined ||
      this.current.selection.id !== selectionId ||
      this.current.expiresAt <= Date.now()
    ) {
      this.clear()
      throw new DesktopSettingsValidationError('背景图片选择已过期，请重新选择图片')
    }
    return this.current
  }

  clear(selectionId?: string): void {
    if (selectionId !== undefined && this.current?.selection.id !== selectionId) return
    if (this.expiryTimer !== undefined) clearTimeout(this.expiryTimer)
    this.expiryTimer = undefined
    this.current = undefined
  }
}

class ShortcutCaptureTracker {
  private capturing = false

  constructor(private readonly onChanged?: (capturing: boolean) => void) {}

  set(next: boolean): void {
    if (this.capturing === next) return
    this.capturing = next
    this.onChanged?.(next)
  }
}

async function pickAndStageBackground(
  win: BrowserWindow,
  requestInput: unknown,
  verificationPath?: string,
): Promise<StagedBackgroundSelection | null> {
  const request = parseDesktopBackgroundChooseRequest(requestInput)
  let filePath = verificationPath
  if (filePath === undefined) {
    const picked = await dialog.showOpenDialog(win, {
      title: '选择桌面背景图片',
      buttonLabel: '裁剪这张图片',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    })
    filePath = picked.filePaths[0]
    if (picked.canceled || filePath === undefined) return null
  }
  const image = await decodeBackgroundImageFile(filePath)
  const { width, height } = image.getSize()
  return {
    image,
    selection: {
      id: randomUUID(),
      layer: request.layer,
      previewDataUrl: downscaleWithinEdge(image, MAX_PREVIEW_EDGE).toDataURL(),
      sourceWidth: width,
      sourceHeight: height,
      targetAspectRatio: request.targetAspectRatio,
    },
  }
}

function registerSettingsIpcHandlers(deps: {
  readonly options: DesktopSettingsControllerOptions
  readonly backgroundVault: PendingBackgroundVault
  readonly captureTracker: ShortcutCaptureTracker
  readonly publish: (snapshot: DesktopSettingsSnapshot) => DesktopSettingsSnapshot
}): void {
  const { options, backgroundVault, captureTracker, publish } = deps
  const { window: win, store, assertSender, verificationBackgroundPath } = options

  ipcMain.handle(DESKTOP_SETTINGS_CHANNELS.read, event =>
    runSyncGuarded(() => {
      assertSender(event)
      return store.read()
    }),
  )

  ipcMain.handle(DESKTOP_SETTINGS_CHANNELS.update, (event, patch: unknown) =>
    runSyncGuarded(() => {
      assertSender(event)
      return publish(store.update(patch))
    }),
  )

  ipcMain.handle(DESKTOP_SETTINGS_CHANNELS.shortcutCapture, (event, capturing: unknown) =>
    runSyncGuarded(() => {
      assertSender(event)
      if (typeof capturing !== 'boolean') {
        throw new DesktopSettingsValidationError('快捷键录制状态必须是布尔值')
      }
      captureTracker.set(capturing)
    }),
  )

  ipcMain.handle(DESKTOP_SETTINGS_CHANNELS.chooseBackground, (event, request: unknown) =>
    runAsyncGuarded(async () => {
      assertSender(event)
      const staged = await pickAndStageBackground(win, request, verificationBackgroundPath)
      if (staged === null) return null
      // 选图对话框停留期间页面可能切换，落入暂存区前再次复核发送方。
      assertSender(event)
      backgroundVault.retain(staged)
      return staged.selection
    }),
  )

  ipcMain.handle(DESKTOP_SETTINGS_CHANNELS.applyBackground, (event, requestInput: unknown) =>
    runSyncGuarded(() => {
      assertSender(event)
      const request = parseDesktopBackgroundApplyRequest(requestInput)
      const staged = backgroundVault.requireValid(request.selectionId)
      const png = renderCroppedBackgroundPng(
        staged.image,
        request.crop,
        staged.selection.targetAspectRatio,
      )
      const snapshot = store.setBackground(staged.selection.layer, png)
      backgroundVault.clear(request.selectionId)
      return publish(snapshot)
    }),
  )

  ipcMain.handle(DESKTOP_SETTINGS_CHANNELS.cancelBackground, (event, selectionIdInput: unknown) =>
    runSyncGuarded(() => {
      assertSender(event)
      backgroundVault.clear(parseDesktopBackgroundSelectionId(selectionIdInput))
    }),
  )

  ipcMain.handle(DESKTOP_SETTINGS_CHANNELS.clearBackground, (event, layer: unknown) =>
    runSyncGuarded(() => {
      assertSender(event)
      return publish(store.clearBackground(layer))
    }),
  )
}

/**
 * 安装主进程桌面外观设置控制器：立即广播初始设置快照，注册全部设置与背景图 IPC 处理器，
 * 并在主 frame 导航、窗口失焦或调用 `dispose()` 时自动清理临时状态与监听器。
 */
export function installDesktopSettingsController(
  options: DesktopSettingsControllerOptions,
): DesktopSettingsController {
  const {
    window: win,
    store,
    isTrustedRendererPage,
    onPublished,
    onShortcutCaptureChanged,
  } = options
  const contents = win.webContents
  const backgroundVault = new PendingBackgroundVault()
  const captureTracker = new ShortcutCaptureTracker(onShortcutCaptureChanged)

  const publish = (snapshot: DesktopSettingsSnapshot): DesktopSettingsSnapshot => {
    // macOS 浮岛画布透明度由渲染层统一合成，关闭系统 vibrancy 避免双重模糊与边缘色偏。
    if (process.platform === 'darwin' && !win.isDestroyed()) {
      win.setVibrancy(null)
    }
    if (!win.isDestroyed() && !contents.isDestroyed()) {
      contents.send(DESKTOP_SETTINGS_CHANNELS.changed, snapshot)
    }
    if (onPublished !== undefined) {
      try {
        onPublished(snapshot)
      } catch (error) {
        console.warn('桌面设置广播后的窗口同步失败：', error)
      }
    }
    return snapshot
  }

  const requestOpen = (): void => {
    if (win.isDestroyed() || contents.isDestroyed() || !isTrustedRendererPage(contents.getURL())) {
      return
    }
    contents.send(DESKTOP_SETTINGS_CHANNELS.openRequested)
  }

  const handleMainFrameNavigation = (
    _event: ElectronEvent,
    _url: string,
    _isInPlace: boolean,
    isMainFrame: boolean,
  ): void => {
    if (!isMainFrame) return
    backgroundVault.clear()
    captureTracker.set(false)
  }

  const handleWindowBlur = (): void => {
    captureTracker.set(false)
  }

  publish(store.read())
  registerSettingsIpcHandlers({ options, backgroundVault, captureTracker, publish })
  contents.on('did-start-navigation', handleMainFrameNavigation)
  win.on('blur', handleWindowBlur)

  return {
    requestOpen,
    publish,
    dispose() {
      captureTracker.set(false)
      backgroundVault.clear()
      for (const channel of REGISTERED_SETTINGS_CHANNELS) ipcMain.removeHandler(channel)
      if (!win.isDestroyed()) win.removeListener('blur', handleWindowBlur)
      if (!contents.isDestroyed()) {
        contents.removeListener('did-start-navigation', handleMainFrameNavigation)
      }
    },
  }
}
