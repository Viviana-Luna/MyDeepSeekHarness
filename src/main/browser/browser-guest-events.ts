/**
 * 内置浏览器来宾 `WebContents` 事件绑定辅助（运行在 Electron 主进程）：
 * 集中挂接隔离网页的弹窗拦截、协议与跨项目导航守卫、快捷键转发、加载状态投影及崩溃回调。
 * 不持有独立生命周期，随对应 `WebContents` 关闭而被 Electron 自动回收。
 */
import type { Event, WebContents } from 'electron'
import { browserUrl, parsePreviewUrl, type BrowserState } from '../../shared/browser.ts'
import type { DesktopShortcutOverrides } from '../../shared/shortcuts.ts'
import {
  forwardBrowserGuestShortcut,
  guardNavigation,
  isAllowedSamePreviewNavigation,
} from './browser-guards.ts'

/** 绑定来宾 `WebContents` 事件时所需的宿主状态回调与安全上下文。 */
export interface GuestEventHooks {
  readonly tabId: string
  readonly contents: WebContents
  readonly hostContents: WebContents
  readonly previewProjectIds: ReadonlySet<string>
  isCurrentView(): boolean
  getCurrentState(): BrowserState
  updateState(patch: Partial<BrowserState>): void
  publish(extra?: Partial<Pick<BrowserState, 'focused'>>): void
  syncLayout(): void
  releasePreviews(): void
  loadInTab(targetUrl: string, previewPath: string | null): void
  handleRenderProcessGone(): void
  onActivated(): void
  getShortcuts?(): DesktopShortcutOverrides | undefined
  onAltF4?(): void
  onToggleFullScreen?(): void
}

function syncGuestSnapshot(hooks: GuestEventHooks): void {
  if (!hooks.isCurrentView() || hooks.contents.isDestroyed()) return
  const currentUrl = hooks.contents.getURL() || hooks.getCurrentState().url
  const parsedPreview = parsePreviewUrl(currentUrl)
  const fallbackTitle = parsedPreview?.relativePath.split('/').at(-1) ?? ''
  hooks.updateState({
    url: currentUrl,
    title: hooks.contents.getTitle() || fallbackTitle,
    loading: hooks.contents.isLoading(),
    canGoBack: hooks.contents.navigationHistory.canGoBack(),
    canGoForward: hooks.contents.navigationHistory.canGoForward(),
    previewPath: parsedPreview?.relativePath ?? null,
  })
  hooks.publish()
}

function bindSecurityGuards(hooks: GuestEventHooks): void {
  const { contents } = hooks
  contents.on('focus', () => {
    hooks.onActivated()
    hooks.publish({ focused: true })
  })
  contents.on('before-input-event', (event, input) => {
    forwardBrowserGuestShortcut({
      event,
      input,
      tabId: hooks.tabId,
      hostContents: hooks.hostContents,
      shortcuts: hooks.getShortcuts?.(),
      onAltF4: hooks.onAltF4,
      onToggleFullScreen: hooks.onToggleFullScreen,
    })
  })
  contents.setWindowOpenHandler(({ url }) => {
    const currentUrl = contents.getURL() || hooks.getCurrentState().url
    if (isAllowedSamePreviewNavigation(url, currentUrl, hooks.previewProjectIds)) {
      const parsed = parsePreviewUrl(url)
      hooks.loadInTab(url, parsed?.relativePath ?? null)
    } else {
      try {
        hooks.loadInTab(browserUrl(url), null)
      } catch {
        // 拒绝从网页弹窗触发本地文件或外部自定义协议。
      }
    }
    return { action: 'deny' }
  })
  const guardCurrent = (event: Event & { url?: string }, legacyUrl?: string) => {
    guardNavigation(
      event,
      contents.getURL() || hooks.getCurrentState().url,
      hooks.previewProjectIds,
      legacyUrl,
    )
  }
  contents.on('will-navigate', guardCurrent)
  contents.on('will-redirect', guardCurrent)
  contents.on('will-attach-webview', event => event.preventDefault())
  contents.on('will-prevent-unload', event => event.preventDefault())
}

function bindLifecycleProjection(hooks: GuestEventHooks): void {
  const { contents } = hooks
  const onSync = () => syncGuestSnapshot(hooks)
  contents.on('did-start-loading', onSync)
  contents.on('did-stop-loading', onSync)
  contents.on('did-navigate-in-page', onSync)
  contents.on('page-title-updated', onSync)
  contents.on('did-navigate', () => {
    const currentUrl = contents.getURL()
    if (currentUrl && parsePreviewUrl(currentUrl) === null && hooks.previewProjectIds.size > 0) {
      hooks.releasePreviews()
    }
    hooks.updateState({ error: null })
    syncGuestSnapshot(hooks)
    hooks.syncLayout()
  })
  contents.on('did-fail-load', (...args) => {
    const [, code, , failedUrl, isMainFrame] = args
    const currentUrl = hooks.getCurrentState().url
    if (!hooks.isCurrentView() || !isMainFrame || code === -3 || failedUrl !== currentUrl) return
    hooks.updateState({ loading: false, error: '网页加载失败，请检查地址或连接后重试。' })
    hooks.syncLayout()
    hooks.publish()
  })
  contents.on('render-process-gone', () => {
    if (!hooks.isCurrentView()) return
    hooks.handleRenderProcessGone()
  })
}

/** 为新创建的沙箱化来宾 `WebContents` 挂接全部安全拦截与导航状态同步事件。 */
export function bindBrowserGuestEvents(hooks: GuestEventHooks): void {
  bindSecurityGuards(hooks)
  bindLifecycleProjection(hooks)
}
