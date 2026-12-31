/**
 * 主进程内置浏览器控制器（运行在 Electron 主进程）：
 * 协调单个宿主窗口内的多标签隔离 `WebContentsView` 实例、`mydsh-preview:` 本地预览协议、
 * 受信任 renderer IPC 通道与自动化驱动控制句柄。
 * 拥有当前窗口的全部受管浏览器标签、共享分区下载拦截监听、预览协议控制器及 IPC 处理器，
 * 在主文档切换或窗口关闭时由 `dispose()` 幂等释放。
 */
import {
  ipcMain,
  type BrowserWindow,
  type DownloadItem,
  type Event,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron'
import { BROWSER_CHANNELS, EMPTY_BROWSER_STATE } from '../../shared/browser.ts'
import type { DesktopShortcutOverrides } from '../../shared/shortcuts.ts'
import { isRecord } from '../../shared/validation.ts'
import {
  createIsolatedBrowserSession,
  isValidBrowserTabId,
  type BrowserControllerOptions,
  type EmbeddedBrowserController,
  type EmbeddedBrowserTabSummary,
} from './browser-guards.ts'
import { installBrowserPreviewProtocol } from './browser-preview.ts'
import { ManagedBrowserTab } from './browser-tab-view.ts'

export type { EmbeddedBrowserController, EmbeddedBrowserTabSummary }

const MAX_TABS_PER_WINDOW = 12
const DEFAULT_TAB_ID = 'default'

/** 安装主进程内置浏览器控制器所需的宿主窗口与回调选项。 */
export interface InstallBrowserControllerOptions {
  window: BrowserWindow
  assertSender(event: IpcMainInvokeEvent): void
  resolveProjectDirectory?(projectId: unknown): string
  getShortcuts?(): DesktopShortcutOverrides | undefined
  onAltF4?(): void
  onToggleFullScreen?(): void
}

interface TabRegistry {
  readonly tabs: Map<string, ManagedBrowserTab>
  getActiveTabId(): string | null
  setActiveTabId(tabId: string | null): void
  ensureTab(tabId: string): ManagedBrowserTab
  disposeTab(tabId: string, tab: ManagedBrowserTab): void
  clearAll(): void
}

function createTabRegistry(
  baseOptions: Omit<BrowserControllerOptions, 'onTabActivated'>,
): TabRegistry {
  const tabs = new Map<string, ManagedBrowserTab>()
  let activeTabId: string | null = null
  const viewOptions: BrowserControllerOptions = {
    ...baseOptions,
    onTabActivated: tabId => {
      activeTabId = tabId
    },
  }

  return {
    tabs,
    getActiveTabId: () => (activeTabId && tabs.has(activeTabId) ? activeTabId : null),
    setActiveTabId(tabId) {
      activeTabId = tabId
    },
    ensureTab(tabId) {
      if (!isValidBrowserTabId(tabId)) throw new Error('浏览器标签标识无效')
      let tab = tabs.get(tabId)
      if (!tab) {
        if (tabs.size >= MAX_TABS_PER_WINDOW) throw new Error('一个窗口最多打开 12 个浏览器标签')
        tab = new ManagedBrowserTab(viewOptions, tabId)
        tabs.set(tabId, tab)
      }
      return tab
    },
    disposeTab(tabId, tab) {
      tab.dispose()
      tabs.delete(tabId)
      if (activeTabId === tabId) activeTabId = null
    },
    clearAll() {
      for (const tab of tabs.values()) tab.dispose()
      tabs.clear()
      activeTabId = null
    },
  }
}

async function handleRendererBrowserIpc(options: {
  readonly event: IpcMainInvokeEvent
  readonly input: unknown
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly registry: TabRegistry
}) {
  const { event, input, assertSender, registry } = options
  assertSender(event)
  if (!isRecord(input)) throw new Error('浏览器请求无效')
  const { tabId = DEFAULT_TAB_ID, ...request } = input
  if (!isValidBrowserTabId(tabId)) throw new Error('浏览器标签标识无效')
  let tab = registry.tabs.get(tabId)
  if (!tab) {
    const isNoopWhenMissing =
      request.action === 'close' || (request.action === 'layout' && request.visible === false)
    if (isNoopWhenMissing) return { ...EMPTY_BROWSER_STATE, tabId }
    tab = registry.ensureTab(tabId)
  }
  try {
    const state = await tab.handleIpcRequest(event, request)
    if (request.action === 'navigate' || request.action === 'openFile') {
      registry.setActiveTabId(tabId)
    }
    if (request.action === 'close') registry.disposeTab(tabId, tab)
    return { ...state, tabId }
  } catch (error) {
    // 本地预览打开失败时回收尚未加载任何 URL 的空标签，避免占满单窗口标签上限。
    if (request.action === 'openFile' && !tab.getState().url) {
      registry.disposeTab(tabId, tab)
    }
    throw error
  }
}

/**
 * 为指定主窗口安装内置浏览器控制器，每个标签至多拥有一个受隔离的 `WebContentsView`。
 * 调用方必须在窗口关闭或会话退出时调用返回句柄的 `dispose()` 释放全部视图、预览授权与 IPC 处理器。
 */
export function installBrowserController(
  options: InstallBrowserControllerOptions,
): EmbeddedBrowserController {
  // 提前缓存宿主 WebContents，确保窗口先销毁后仍可安全解绑监听器。
  const hostContents = options.window.webContents
  const browserSession = createIsolatedBrowserSession()
  const previewProtocol = installBrowserPreviewProtocol({
    browserSession,
    ...(options.resolveProjectDirectory === undefined
      ? {}
      : { resolveProjectDirectory: options.resolveProjectDirectory }),
  })
  const registry = createTabRegistry({
    ...options,
    browserSession,
    previewProtocol,
  })

  const onSessionDownload = (event: Event, _item: DownloadItem, contents: WebContents) => {
    for (const tab of registry.tabs.values()) {
      if (tab.handleDownloadBlocked(event, contents)) return
    }
  }
  const onHostReset = () => registry.clearAll()

  browserSession.on('will-download', onSessionDownload)
  hostContents.on('did-navigate', onHostReset)
  hostContents.on('render-process-gone', onHostReset)

  ipcMain.handle(BROWSER_CHANNELS.request, (event, input: unknown) =>
    handleRendererBrowserIpc({
      event,
      input,
      assertSender: options.assertSender,
      registry,
    }),
  )

  return {
    listTabs: () =>
      Array.from(registry.tabs, ([tabId, tab]) => Object.assign({ tabId }, tab.getState())),
    getActiveTabId: () => registry.getActiveTabId(),
    revealTab(tabId, automatedSessionId) {
      registry.ensureTab(tabId).revealForAutomation(automatedSessionId)
    },
    ensureTab(tabId = DEFAULT_TAB_ID) {
      const tab = registry.ensureTab(tabId)
      return { tabId, webContents: tab.ensureWebContents(), state: tab.getState() }
    },
    getWebContents: tabId => registry.tabs.get(tabId)?.getWebContents() ?? null,
    captureTabPng: (tabId, captureOptions) => registry.ensureTab(tabId).capturePng(captureOptions),
    navigateTab: (...args) => {
      const [tabId, url, signal, automatedSessionId, allowRedirectUrl] = args
      return registry.ensureTab(tabId).navigateUrl({
        url,
        ...(signal ? { signal } : {}),
        ...(automatedSessionId !== undefined ? { automatedSessionId } : {}),
        ...(allowRedirectUrl ? { allowRedirectUrl } : {}),
      })
    },
    tabAction(tabId, action) {
      const tab = registry.tabs.get(tabId)
      if (!tab) return { ...EMPTY_BROWSER_STATE }
      const nextState = tab.performAction(action)
      if (action === 'close') registry.disposeTab(tabId, tab)
      return nextState
    },
    dispose() {
      registry.clearAll()
      browserSession.removeListener('will-download', onSessionDownload)
      previewProtocol.dispose()
      ipcMain.removeHandler(BROWSER_CHANNELS.request)
      hostContents.removeListener('did-navigate', onHostReset)
      hostContents.removeListener('render-process-gone', onHostReset)
    },
  }
}
