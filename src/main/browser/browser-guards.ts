/**
 * 内置浏览器隔离、导航与输入守卫模块（运行在 Electron 主进程）：
 * 负责创建零权限独立浏览器 Session 与沙箱化 `WebContentsView`，复核 IPC 请求字段白名单、
 * 布局边界缩放、同源本地预览跳转、临时重定向拦截以及来宾视图内的快捷键转发。
 * 临时重定向守卫返回的 `dispose()` 由调用方负责在导航结束或取消后解除监听。
 */
import {
  session,
  WebContentsView,
  type BrowserWindow,
  type Event,
  type Input,
  type IpcMainInvokeEvent,
  type Rectangle,
  type WebContents,
} from 'electron'
import { browserUrl, parsePreviewUrl, type BrowserState } from '../../shared/browser.ts'
import {
  matchElectronInput,
  resolveShortcut,
  type DesktopShortcutOverrides,
  type ShortcutActionId,
} from '../../shared/shortcuts.ts'
import { isRecord } from '../../shared/validation.ts'
import { isWindowsAltF4Input } from '../lifecycle/window-close-guard.ts'
import type { BrowserPreviewProtocolController } from './browser-preview.ts'

const BROWSER_PARTITION = 'persist:mydsh-browser-v1'
const TAB_ID_PATTERN = /^[a-zA-Z0-9-]{1,80}$/u
const MAX_BOUND_DIMENSION = 32_768
const BOUND_KEYS = ['x', 'y', 'width', 'height'] as const
const LAYOUT_REQUEST_KEYS = new Set(['action', 'visible', 'bounds'])

const ACTION_FIELD_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  navigate: ['action', 'url'],
  openFile: ['action', 'projectId', 'relativePath'],
}
const DEFAULT_ACTION_FIELDS = ['action'] as const

const WORKSPACE_TAB_SHORTCUTS: readonly {
  readonly shortcutId: ShortcutActionId
  readonly action: string
  readonly includeTabId?: boolean
}[] = [
  { shortcutId: 'closeTab', action: 'close', includeTabId: true },
  { shortcutId: 'newSession', action: 'new-session' },
  { shortcutId: 'newTerminal', action: 'new-terminal' },
  { shortcutId: 'newBrowser', action: 'new-browser' },
  { shortcutId: 'sessionSearch', action: 'session-search' },
  { shortcutId: 'openWorkMode', action: 'open-work-mode' },
]

/** 创建受控内置浏览器标签视图时传入的宿主与隔离会话上下文。 */
export interface BrowserControllerOptions {
  readonly window: BrowserWindow
  assertSender(event: IpcMainInvokeEvent): void
  resolveProjectDirectory?(projectId: unknown): string
  onTabActivated?(tabId: string): void
  getShortcuts?(): DesktopShortcutOverrides | undefined
  onAltF4?(): void
  onToggleFullScreen?(): void
  readonly browserSession: Electron.Session
  readonly previewProtocol: BrowserPreviewProtocolController
}

/** 暴露给主进程内置浏览器自动化驱动的标签状态摘要。 */
export interface EmbeddedBrowserTabSummary extends BrowserState {
  readonly tabId: string
}

/** 暴露给主进程内部调用的受管内置浏览器控制器契约（不暴露给 renderer IPC）。 */
export interface EmbeddedBrowserController {
  listTabs(): EmbeddedBrowserTabSummary[]
  getActiveTabId(): string | null
  revealTab(tabId: string, automatedSessionId?: string): void
  ensureTab(tabId?: string): {
    tabId: string
    webContents: WebContents
    state: BrowserState
  }
  getWebContents(tabId: string): WebContents | null
  captureTabPng(
    tabId: string,
    options?: { fullPage?: boolean; signal?: AbortSignal },
  ): Promise<Buffer>
  navigateTab(
    tabId: string,
    url: string,
    signal?: AbortSignal,
    automatedSessionId?: string,
    allowRedirectUrl?: (candidateUrl: string) => boolean,
  ): Promise<BrowserState & { readonly blockedRedirectUrl?: string }>
  tabAction(tabId: string, action: 'back' | 'forward' | 'reload' | 'stop' | 'close'): BrowserState
  dispose(): void
}

/** 校验内置浏览器标签页标识是否符合字母、数字与连字符长度限制。 */
export function isValidBrowserTabId(value: unknown): value is string {
  return typeof value === 'string' && TAB_ID_PATTERN.test(value)
}

/** 创建拒绝一切权限请求、权限检查与设备访问的独立内置浏览器持久化分区。 */
export function createIsolatedBrowserSession(): Electron.Session {
  const browserSession = session.fromPartition(BROWSER_PARTITION)
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false)
  })
  browserSession.setPermissionCheckHandler(() => false)
  browserSession.setDevicePermissionHandler(() => false)
  return browserSession
}

/** 创建开启 Chromium 沙箱、隔离上下文且禁用 Node/Webview 的受控 `WebContentsView`。 */
export function createSandboxedBrowserView(browserSession: Electron.Session): WebContentsView {
  const view = new WebContentsView({
    webPreferences: {
      session: browserSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  })
  // 与浮岛内嵌视图圆角对齐，初始保持隐藏直至前端上报有效布局矩形。
  view.setBorderRadius(8)
  view.setBackgroundColor('#ffffff')
  view.setVisible(false)
  return view
}

/** 判断浏览器视图矩形是否完整落在宿主窗口内容区之内（允许 1px 舍入误差）。 */
export function isViewBoundsInsideWindow(
  bounds: Rectangle,
  contentSize: readonly number[],
): boolean {
  const [contentWidth = 0, contentHeight = 0] = contentSize
  return (
    bounds.x >= 0 &&
    bounds.y >= 0 &&
    bounds.width >= 1 &&
    bounds.height >= 1 &&
    bounds.x + bounds.width <= contentWidth + 1 &&
    bounds.y + bounds.height <= contentHeight + 1
  )
}

/** 返回指定浏览器 IPC 操作允许携带的字段白名单。 */
export function allowedRequestFields(action: unknown): readonly string[] {
  if (typeof action !== 'string') return DEFAULT_ACTION_FIELDS
  return ACTION_FIELD_ALLOWLIST[action] ?? DEFAULT_ACTION_FIELDS
}

/** 判断目标 URL 是否指向与当前页面同一已授权项目的本地预览资源。 */
export function isAllowedSamePreviewNavigation(
  targetUrl: string,
  currentUrl: string,
  authorizedProjects: ReadonlySet<string>,
): boolean {
  const target = parsePreviewUrl(targetUrl)
  if (target === null || !authorizedProjects.has(target.projectAccessId)) return false
  const current = parsePreviewUrl(currentUrl)
  return current !== null && current.projectAccessId === target.projectAccessId
}

/** 拦截不受允许的协议跳转（如 `file:`、`javascript:`、外部自定义协议）或跨项目预览导航。 */
export function guardNavigation(
  event: Event & { url?: string },
  currentUrl: string,
  authorizedProjects: ReadonlySet<string>,
  legacyUrl?: string,
): void {
  const candidateUrl = event.url ?? legacyUrl ?? ''
  if (isAllowedSamePreviewNavigation(candidateUrl, currentUrl, authorizedProjects)) return
  try {
    browserUrl(candidateUrl)
  } catch {
    event.preventDefault()
  }
}

function isValidBoundCoord(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_BOUND_DIMENSION
  )
}

/**
 * 校验前端上报的浏览器显隐与布局请求，并按宿主页面缩放系数换算为原生像素矩形。
 * @throws 请求包含未知字段、显隐标记非布尔值或坐标矩形越界时抛出。
 */
export function parseLayoutRequest(
  request: Record<string, unknown>,
  zoomFactor: number,
): { visible: boolean; bounds?: Rectangle } {
  const hasUnknownKey = Object.keys(request).some(key => !LAYOUT_REQUEST_KEYS.has(key))
  if (typeof request.visible !== 'boolean' || hasUnknownKey) {
    throw new Error('浏览器布局参数无效')
  }
  if (request.bounds === undefined) return { visible: request.visible }
  if (!isRecord(request.bounds)) throw new Error('浏览器边界无效')
  const rawBounds = request.bounds
  const validShape =
    Object.keys(rawBounds).length === BOUND_KEYS.length &&
    BOUND_KEYS.every(key => isValidBoundCoord(rawBounds[key]))
  if (!validShape) throw new Error('浏览器边界无效')
  return {
    visible: request.visible,
    bounds: {
      x: Math.round(Number(rawBounds.x) * zoomFactor),
      y: Math.round(Number(rawBounds.y) * zoomFactor),
      width: Math.round(Number(rawBounds.width) * zoomFactor),
      height: Math.round(Number(rawBounds.height) * zoomFactor),
    },
  }
}

/** 构造自动化操作广播时附带的会话归属元数据。 */
export function automatedMeta(
  automatedSessionId?: string,
): Pick<BrowserState, 'automated' | 'automatedSessionId'> {
  return automatedSessionId ? { automated: true, automatedSessionId } : { automated: true }
}

/**
 * 在自动化导航期间临时挂接 `will-redirect` 守卫，拦截不被策略允许的重定向并记录目标地址。
 * 调用方必须在 `finally` 中执行返回的 `dispose()` 以移除监听器。
 */
export function attachTemporaryRedirectGuard(
  webContents: WebContents,
  allowRedirectUrl?: (candidateUrl: string) => boolean,
): {
  readonly getBlockedUrl: () => string | undefined
  readonly dispose: () => void
} {
  if (!allowRedirectUrl) {
    return { getBlockedUrl: () => undefined, dispose: () => undefined }
  }
  let blockedRedirectUrl: string | undefined
  const onRedirect = (event: Event & { url?: string }, legacyUrl?: string) => {
    const candidate = event.url ?? legacyUrl ?? ''
    if (!candidate || allowRedirectUrl(candidate)) return
    blockedRedirectUrl = candidate
    event.preventDefault()
  }
  webContents.on('will-redirect', onRedirect)
  return {
    getBlockedUrl: () => blockedRedirectUrl,
    dispose: () => {
      if (!webContents.isDestroyed()) webContents.removeListener('will-redirect', onRedirect)
    },
  }
}

/**
 * 在内置浏览器视图获焦时转发桌面级快捷键（关闭窗口、Windows 全屏切换与工作标签操作）。
 * 命中后调用 `event.preventDefault()` 防止按键继续泄漏到网页内部。
 */
export function forwardBrowserGuestShortcut(params: {
  readonly event: Event
  readonly input: Input
  readonly tabId: string
  readonly hostContents: WebContents
  readonly shortcuts?: DesktopShortcutOverrides | undefined
  readonly onAltF4?: (() => void) | undefined
  readonly onToggleFullScreen?: (() => void) | undefined
}): void {
  const { event, input, tabId, hostContents, shortcuts, onAltF4, onToggleFullScreen } = params
  const platform = process.platform
  const closeShortcut = resolveShortcut('closeWindow', shortcuts, platform)
  const matchesClose =
    matchElectronInput(input, closeShortcut, platform) ||
    (closeShortcut === 'Alt+F4' && isWindowsAltF4Input(input, platform))
  if (onAltF4 !== undefined && matchesClose) {
    event.preventDefault()
    onAltF4()
    return
  }
  const fullscreenShortcut = resolveShortcut('toggleFullscreen', shortcuts, platform)
  if (
    onToggleFullScreen !== undefined &&
    platform === 'win32' &&
    matchElectronInput(input, fullscreenShortcut, platform)
  ) {
    event.preventDefault()
    try {
      onToggleFullScreen()
    } catch {
      // 当前窗口状态不允许全屏切换时忽略同步异常。
    }
    return
  }
  for (const item of WORKSPACE_TAB_SHORTCUTS) {
    if (
      !matchElectronInput(input, resolveShortcut(item.shortcutId, shortcuts, platform), platform)
    ) {
      continue
    }
    event.preventDefault()
    const payload = item.includeTabId
      ? { action: item.action, browserId: tabId }
      : { action: item.action }
    hostContents.send('mydsh:workspace:tab-action', payload)
    return
  }
}
