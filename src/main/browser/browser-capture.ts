/**
 * 内置浏览器 PNG 截帧辅助模块（运行在 Electron 主进程）：
 * 统一处理前台可见与后台隐藏 `WebContentsView` 的视口/整页 PNG 捕获，支持重绘重试与 CDP 回退。
 * 后台截帧时会临时创建零透明度、不抢焦点的离屏 `BrowserWindow` 以驱动 Chromium Viz 合成，
 * 并在 `finally` 中安全迁回视图、恢复布局、移除取消监听、清理定时器并销毁临时离屏窗口。
 */
import { BrowserWindow, type Rectangle, type WebContents, type WebContentsView } from 'electron'

const CDP_CAPTURE_TIMEOUT_MS = 5_000
const COMPOSITOR_FRAME_TIMEOUT_MS = 400
const COMPOSITOR_SETTLE_DELAY_MS = 40
const MIN_VIEW_WIDTH = 320
const MIN_VIEW_HEIGHT = 240
const DEFAULT_CONTENT_WIDTH = 1280
const DEFAULT_CONTENT_HEIGHT = 720
const OFFSCREEN_COORD = -10_000

const CANCELLED_MESSAGE = '内置浏览器截帧已取消'
const CLOSED_TAB_MESSAGE = '内置浏览器标签已关闭'

function abortErrorOf(signal?: AbortSignal): unknown {
  return signal?.reason ?? new Error(CANCELLED_MESSAGE)
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  signal?.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortErrorOf(signal))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function racePromiseWithAbort<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortErrorOf(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    task.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

async function raceWithTimeoutAndAbort<T>(options: {
  readonly task: Promise<T>
  readonly timeoutMs: number
  readonly fallback: T
  readonly signal?: AbortSignal
}): Promise<T> {
  const { task, timeoutMs, fallback, signal } = options
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await racePromiseWithAbort(
      Promise.race([
        task,
        new Promise<T>(resolve => {
          timer = setTimeout(() => resolve(fallback), timeoutMs)
        }),
      ]),
      signal,
    )
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

async function waitForCompositorFrame(
  webContents: WebContents,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  if (webContents.isDestroyed()) return
  const frameTask = webContents
    .executeJavaScript(
      'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))',
      true,
    )
    .catch(() => false)
  await raceWithTimeoutAndAbort({
    task: frameTask,
    timeoutMs: COMPOSITOR_FRAME_TIMEOUT_MS,
    fallback: false,
    ...(signal ? { signal } : {}),
  })
  // 双 rAF 回调后短暂等待 Viz 将最新合成帧提交到宿主表面，减少首帧空白。
  await waitAbortable(COMPOSITOR_SETTLE_DELAY_MS, signal)
}

async function tryCaptureViaCdp(
  webContents: WebContents,
  fullPage: boolean,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  if (webContents.isDestroyed() || !webContents.debugger.isAttached()) return null
  signal?.throwIfAborted()
  const command = webContents.debugger
    .sendCommand('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      ...(fullPage ? { captureBeyondViewport: true } : {}),
    })
    .catch(() => null) as Promise<{ data?: string } | null>
  const result = await raceWithTimeoutAndAbort({
    task: command,
    timeoutMs: CDP_CAPTURE_TIMEOUT_MS,
    fallback: null,
    ...(signal ? { signal } : {}),
  })
  if (!result || typeof result.data !== 'string' || result.data.length === 0) return null
  const png = Buffer.from(result.data, 'base64')
  return png.byteLength > 0 ? png : null
}

async function tryCapturePageOnce(
  webContents: WebContents,
  signal?: AbortSignal,
): Promise<{ readonly png: Buffer | null; readonly error: unknown }> {
  signal?.throwIfAborted()
  if (webContents.isDestroyed()) throw new Error(CLOSED_TAB_MESSAGE)
  try {
    const image = await racePromiseWithAbort(webContents.capturePage(), signal)
    if (!image.isEmpty()) {
      const png = image.toPNG()
      if (png.byteLength > 0) return { png, error: null }
    }
    return { png: null, error: null }
  } catch (error) {
    if (signal?.aborted) throw error
    return { png: null, error }
  }
}

async function captureSurfacePng(
  webContents: WebContents,
  fullPage: boolean,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted()
  if (webContents.isDestroyed()) throw new Error(CLOSED_TAB_MESSAGE)
  if (fullPage) {
    const fullPng = await tryCaptureViaCdp(webContents, true, signal)
    if (fullPng) return fullPng
  }
  const first = await tryCapturePageOnce(webContents, signal)
  if (first.png) return first.png
  let lastError = first.error
  if (!webContents.isDestroyed()) {
    webContents.invalidate()
    await waitForCompositorFrame(webContents, signal)
    const second = await tryCapturePageOnce(webContents, signal)
    if (second.png) return second.png
    if (second.error !== null) lastError = second.error
  }
  const cdpFallback = await tryCaptureViaCdp(webContents, fullPage, signal)
  if (cdpFallback) return cdpFallback
  const detail = lastError instanceof Error ? lastError.message : '未获取到有效图像帧'
  throw new Error(`内置浏览器截图失败：${detail}`, lastError ? { cause: lastError } : undefined)
}

function createOffscreenCaptureHost(width: number, height: number): BrowserWindow {
  // 零透明度、不抢焦点的屏外窗口仅用于激活隐藏视图的 Viz 合成表面，不干扰前台桌面交互。
  const offscreen = new BrowserWindow({
    width,
    height,
    x: OFFSCREEN_COORD,
    y: OFFSCREEN_COORD,
    show: false,
    frame: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    paintWhenInitiallyHidden: true,
    enableLargerThanScreen: true,
    opacity: 0,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  if (typeof offscreen.setIgnoreMouseEvents === 'function') {
    offscreen.setIgnoreMouseEvents(true)
  }
  return offscreen
}

function isHostWindowShowing(hostWindow: BrowserWindow): boolean {
  if (hostWindow.isDestroyed()) return false
  if (typeof hostWindow.isVisible === 'function' && !hostWindow.isVisible()) return false
  if (typeof hostWindow.isMinimized === 'function' && hostWindow.isMinimized()) return false
  return true
}

/**
 * 捕获当前处于前台可见状态的 `WebContentsView` PNG 字节，内置重绘重试与 CDP 回退。
 * @throws 标签已关闭、请求被中止或无法获取非空图像帧时抛出。
 */
export async function captureVisibleBrowserViewPng(options: {
  view: WebContentsView
  fullPage?: boolean
  signal?: AbortSignal
}): Promise<Buffer> {
  return captureSurfacePng(options.view.webContents, options.fullPage === true, options.signal)
}

/**
 * 在不改变主窗口显隐与焦点的前提下，将隐藏 `WebContentsView` 临时迁入无焦点离屏窗口并捕获 PNG。
 * 无论成功、失败或中止，都会安全迁回原窗口并销毁临时离屏窗口。
 * @throws 标签已关闭、请求被中止或离屏合成截帧失败时抛出。
 */
export async function captureHiddenBrowserViewPng(options: {
  hostWindow: BrowserWindow
  view: WebContentsView
  bounds: Rectangle
  fullPage?: boolean
  signal?: AbortSignal
  canReattach?(): boolean
  restoreLayout(): void
}): Promise<Buffer> {
  const { hostWindow, view, bounds, restoreLayout, canReattach, signal } = options
  signal?.throwIfAborted()
  if (view.webContents.isDestroyed()) throw new Error(CLOSED_TAB_MESSAGE)
  const width = Math.max(MIN_VIEW_WIDTH, bounds.width)
  const height = Math.max(MIN_VIEW_HEIGHT, bounds.height)
  const offscreen = createOffscreenCaptureHost(width, height)
  try {
    try {
      if (!hostWindow.isDestroyed()) hostWindow.contentView.removeChildView(view)
      offscreen.contentView.addChildView(view)
      view.setBounds({ x: 0, y: 0, width, height })
      view.setVisible(true)
      if (typeof offscreen.showInactive === 'function') offscreen.showInactive()
      if (!view.webContents.isDestroyed()) view.webContents.invalidate()
      await waitForCompositorFrame(view.webContents, signal)
      return await captureSurfacePng(view.webContents, options.fullPage === true, signal)
    } finally {
      if (!offscreen.isDestroyed()) offscreen.contentView.removeChildView(view)
      const shouldReattach =
        !hostWindow.isDestroyed() &&
        !view.webContents.isDestroyed() &&
        (canReattach ? canReattach() : true)
      if (shouldReattach) {
        hostWindow.contentView.addChildView(view)
        restoreLayout()
      }
    }
  } finally {
    if (!offscreen.isDestroyed()) offscreen.destroy()
  }
}

/** 按宿主窗口内容区补足自动化截帧与点击所需的最小有效视口矩形。 */
export function resolveAutomationViewBounds(win: BrowserWindow, current: Rectangle): Rectangle {
  if (current.width > 1 && current.height > 1) return current
  const [contentWidth = DEFAULT_CONTENT_WIDTH, contentHeight = DEFAULT_CONTENT_HEIGHT] =
    win.isDestroyed() ? [DEFAULT_CONTENT_WIDTH, DEFAULT_CONTENT_HEIGHT] : win.getContentSize()
  return {
    x: 0,
    y: 0,
    width: Math.max(MIN_VIEW_WIDTH, contentWidth),
    height: Math.max(MIN_VIEW_HEIGHT, contentHeight),
  }
}

/**
 * 统一捕获受管内置浏览器视图的 PNG 字节：前台可见时优先直采，失败或隐藏时自动降级到无焦点离屏合成面。
 * @throws 请求被中止、标签已关闭或全部截帧途径均失败时抛出。
 */
export async function captureManagedBrowserViewPng(options: {
  hostWindow: BrowserWindow
  view: WebContentsView
  visible: boolean
  bounds: Rectangle
  fullPage?: boolean
  signal?: AbortSignal
  canReattach(): boolean
  restoreLayout(): void
}): Promise<Buffer> {
  const { hostWindow, view, visible, bounds, fullPage, signal, canReattach, restoreLayout } =
    options
  if (visible && isHostWindowShowing(hostWindow)) {
    try {
      return await captureVisibleBrowserViewPng({
        view,
        ...(fullPage !== undefined ? { fullPage } : {}),
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      if (signal?.aborted) throw error
      // 面板切换动画或窗口被遮挡期间直采可能返回空帧，平滑降级到离屏合成面。
    }
  }
  return captureHiddenBrowserViewPng({
    hostWindow,
    view,
    bounds,
    ...(fullPage !== undefined ? { fullPage } : {}),
    ...(signal ? { signal } : {}),
    canReattach,
    restoreLayout,
  })
}
