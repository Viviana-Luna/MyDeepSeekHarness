/**
 * 单标签受管内置浏览器视图（运行在 Electron 主进程）：
 * 封装单个沙箱化 `WebContentsView` 的导航状态机、本地项目预览授权、快捷键转发、
 * 下载拦截、串行截帧队列与宿主窗口生命周期同步。
 * 拥有该标签的 `WebContentsView`、项目预览引用计数以及宿主窗口/主文档事件监听，
 * 在标签关闭、主文档切换或控制器销毁时由 `dispose()` 统一释放。
 */
import { pathToFileURL } from 'node:url'
import {
  shell,
  type BrowserWindow,
  type Event,
  type IpcMainInvokeEvent,
  type Rectangle,
  type WebContents,
  type WebContentsView,
} from 'electron'
import {
  BROWSER_CHANNELS,
  EMPTY_BROWSER_STATE,
  browserUrl,
  isBrowserPreviewablePath,
  parsePreviewUrl,
  previewUrlForProjectFile,
  type BrowserState,
} from '../../shared/browser.ts'
import { isRecord } from '../../shared/validation.ts'
import { captureManagedBrowserViewPng, resolveAutomationViewBounds } from './browser-capture.ts'
import {
  allowedRequestFields,
  attachTemporaryRedirectGuard,
  automatedMeta,
  createSandboxedBrowserView,
  isViewBoundsInsideWindow,
  parseLayoutRequest,
  type BrowserControllerOptions,
} from './browser-guards.ts'
import { bindBrowserGuestEvents } from './browser-guest-events.ts'
import { resolvePreviewFile } from './browser-preview.ts'

/** 受管标签可执行的内置快捷动作。 */
export type ManagedBrowserTabAction = 'back' | 'forward' | 'reload' | 'stop' | 'close'

/** 自动化导航请求选项。 */
export interface AutomatedNavigateOptions {
  readonly url: string
  readonly signal?: AbortSignal
  readonly automatedSessionId?: string
  readonly allowRedirectUrl?: (candidateUrl: string) => boolean
}

interface TabLoadRequest {
  readonly targetUrl: string
  readonly previewPath: string | null
  readonly defaultTitle?: string
  readonly automated?: boolean
  readonly signal?: AbortSignal
  readonly automatedSessionId?: string
  readonly allowRedirectUrl?: (candidateUrl: string) => boolean
}

type PublishExtra = Partial<
  Pick<BrowserState, 'focused' | 'automated' | 'automatedSessionId' | 'closed'>
>

const MIN_VISIBLE_PANEL_PX = 32

/** 管理单个隔离浏览器标签页的完整运行态与清理生命周期。 */
export class ManagedBrowserTab {
  private readonly options: BrowserControllerOptions
  private readonly tabId: string
  private readonly win: BrowserWindow
  // 缓存宿主 WebContents 引用，避免窗口先销毁后再读取 win.webContents 触发异常。
  private readonly hostContents: WebContents
  private readonly previewProjectIds = new Set<string>()
  private readonly onWindowResize: () => void
  private readonly onHostReset: () => void

  private view: WebContentsView | null = null
  private guestContents: WebContents | null = null
  private state: BrowserState = { ...EMPTY_BROWSER_STATE }
  private bounds: Rectangle = { x: 0, y: 0, width: 1, height: 1 }
  private visible = false
  private disposed = false
  private navigationSeq = 0
  private captureQueue: Promise<void> = Promise.resolve()

  constructor(options: BrowserControllerOptions, tabId: string) {
    this.options = options
    this.tabId = tabId
    this.win = options.window
    this.hostContents = options.window.webContents
    this.onWindowResize = () => this.syncLayout()
    this.onHostReset = () => this.close()
    this.win.on('resize', this.onWindowResize)
    this.hostContents.on('render-process-gone', this.onHostReset)
    this.hostContents.on('did-navigate', this.onHostReset)
  }

  /** 返回当前标签状态的只读浅拷贝快照。 */
  getState(): BrowserState {
    return { ...this.state }
  }

  /** 返回存活中的来宾 `WebContents`；未创建或已销毁时返回 `null`。 */
  getWebContents(): WebContents | null {
    return this.guestContents && !this.guestContents.isDestroyed() ? this.guestContents : null
  }

  /** 通知前端展示并登记由自动化会话驱动的浏览器标签。 */
  revealForAutomation(automatedSessionId?: string): void {
    this.options.onTabActivated?.(this.tabId)
    this.publish(automatedMeta(automatedSessionId))
  }

  /** 确保标签视图已实例化并具备供自动化交互与截帧使用的有效视口尺寸。 */
  ensureWebContents(): WebContents {
    const current = this.ensureView()
    // 自动化可能在面板未展开时触发，按宿主内容区补足视口矩形以保证坐标映射有效。
    this.ensureAutomationBounds(current)
    return this.guestContents!
  }

  /** 串行捕获当前标签视图的 PNG 图像字节，支持取消中断与离屏回退。 */
  async capturePng(captureOptions?: { fullPage?: boolean; signal?: AbortSignal }): Promise<Buffer> {
    captureOptions?.signal?.throwIfAborted()
    const previous = this.captureQueue
    let releaseQueue!: () => void
    this.captureQueue = new Promise<void>(resolve => {
      releaseQueue = resolve
    })
    try {
      await previous
      captureOptions?.signal?.throwIfAborted()
      const current = this.ensureView()
      this.ensureAutomationBounds(current)
      return await captureManagedBrowserViewPng({
        hostWindow: this.win,
        view: current,
        visible: this.visible,
        bounds: this.bounds,
        ...captureOptions,
        canReattach: () =>
          !this.disposed &&
          this.view === current &&
          this.guestContents !== null &&
          !this.guestContents.isDestroyed(),
        restoreLayout: () => {
          if (this.view === current) this.syncLayout()
        },
      })
    } finally {
      releaseQueue()
    }
  }

  /** 执行受自动化策略与重定向守卫保护的网页导航。 */
  async navigateUrl(
    request: AutomatedNavigateOptions,
  ): Promise<BrowserState & { readonly blockedRedirectUrl?: string }> {
    request.signal?.throwIfAborted()
    const current = this.ensureView()
    this.ensureAutomationBounds(current)
    this.options.onTabActivated?.(this.tabId)
    const outcome = await this.loadTarget({
      targetUrl: browserUrl(request.url),
      previewPath: null,
      automated: true,
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.automatedSessionId !== undefined
        ? { automatedSessionId: request.automatedSessionId }
        : {}),
      ...(request.allowRedirectUrl ? { allowRedirectUrl: request.allowRedirectUrl } : {}),
    })
    return {
      ...this.state,
      ...(outcome.blockedRedirectUrl ? { blockedRedirectUrl: outcome.blockedRedirectUrl } : {}),
    }
  }

  /** 处理来自共享隔离浏览器 Session 的下载拦截回调；命中当前标签时返回 `true`。 */
  handleDownloadBlocked(event: Event, contents: WebContents): boolean {
    if (contents !== this.guestContents) return false
    event.preventDefault()
    this.state = {
      ...this.state,
      error: '请使用“在系统浏览器中打开”下载此文件。',
      loading: false,
    }
    this.syncLayout()
    this.publish()
    return true
  }

  /** 执行受管导航控制动作（后退、前进、刷新、停止或关闭）。 */
  performAction(action: ManagedBrowserTabAction): BrowserState {
    if (action === 'back' && this.guestContents?.navigationHistory.canGoBack()) {
      this.guestContents.navigationHistory.goBack()
    } else if (action === 'forward' && this.guestContents?.navigationHistory.canGoForward()) {
      this.guestContents.navigationHistory.goForward()
    } else if (action === 'reload') {
      this.reloadCurrent()
    } else if (action === 'stop') {
      this.guestContents?.stop()
    } else if (action === 'close') {
      this.close(true)
    }
    return { ...this.state }
  }

  /** 复核发送方与请求字段白名单并处理来自本地 renderer 的标签操作。 */
  async handleIpcRequest(event: IpcMainInvokeEvent, input: unknown): Promise<BrowserState> {
    this.options.assertSender(event)
    if (this.disposed || !isRecord(input) || !('action' in input)) {
      throw new Error('浏览器请求无效')
    }
    if (input.action === 'layout') return this.handleLayout(input)
    const allowed = allowedRequestFields(input.action)
    if (Object.keys(input).some(key => !allowed.includes(key))) {
      throw new Error('浏览器请求包含未知字段')
    }
    await this.dispatchIpcAction(input)
    return this.state
  }

  /** 幂等释放标签视图、项目预览引用计数与宿主监听。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.close()
    this.win.removeListener('resize', this.onWindowResize)
    this.hostContents.removeListener('render-process-gone', this.onHostReset)
    this.hostContents.removeListener('did-navigate', this.onHostReset)
  }

  private publish(extra?: PublishExtra): void {
    if (this.disposed || this.win.isDestroyed() || this.hostContents.isDestroyed()) return
    this.hostContents.send(BROWSER_CHANNELS.changed, {
      ...this.state,
      ...extra,
      tabId: this.tabId,
    })
  }

  private authorizePreview(projectAccessId: string): void {
    if (this.previewProjectIds.has(projectAccessId)) return
    this.previewProjectIds.add(projectAccessId)
    this.options.previewProtocol.authorize(projectAccessId)
  }

  private releasePreviews(): void {
    for (const id of this.previewProjectIds) {
      this.options.previewProtocol.release(id)
    }
    this.previewProjectIds.clear()
  }

  private syncLayout(): void {
    if (!this.view || this.win.isDestroyed()) return
    const valid = isViewBoundsInsideWindow(this.bounds, this.win.getContentSize())
    if (valid) this.view.setBounds(this.bounds)
    this.view.setVisible(this.visible && valid && this.state.error === null)
  }

  private close(emitClosed = false): void {
    this.navigationSeq += 1
    this.releasePreviews()
    const closingView = this.view
    const closingGuest = this.guestContents
    this.view = null
    this.guestContents = null
    if (closingView && !this.win.isDestroyed()) {
      this.win.contentView.removeChildView(closingView)
    }
    if (closingGuest && !closingGuest.isDestroyed()) {
      closingGuest.close({ waitForBeforeUnload: false })
    }
    this.state = { ...EMPTY_BROWSER_STATE }
    this.publish(emitClosed ? { closed: true } : undefined)
  }

  private ensureView(): WebContentsView {
    if (this.disposed || this.win.isDestroyed()) throw new Error('内置浏览器窗口已关闭')
    if (this.view) return this.view
    const created = createSandboxedBrowserView(this.options.browserSession)
    const contents = created.webContents
    this.view = created
    this.guestContents = contents
    this.win.contentView.addChildView(created)
    bindBrowserGuestEvents({
      tabId: this.tabId,
      contents,
      hostContents: this.hostContents,
      previewProjectIds: this.previewProjectIds,
      isCurrentView: () => this.view === created,
      getCurrentState: () => this.state,
      updateState: patch => {
        this.state = { ...this.state, ...patch }
      },
      publish: extra => this.publish(extra),
      syncLayout: () => this.syncLayout(),
      releasePreviews: () => this.releasePreviews(),
      loadInTab: (targetUrl, previewPath) => {
        void this.loadTarget({ targetUrl, previewPath })
      },
      handleRenderProcessGone: () => {
        this.close()
        this.state = { ...this.state, error: '网页进程已退出，请重新打开网址。' }
        this.publish()
      },
      onActivated: () => this.options.onTabActivated?.(this.tabId),
      ...(this.options.getShortcuts ? { getShortcuts: this.options.getShortcuts } : {}),
      ...(this.options.onAltF4 ? { onAltF4: this.options.onAltF4 } : {}),
      ...(this.options.onToggleFullScreen
        ? { onToggleFullScreen: this.options.onToggleFullScreen }
        : {}),
    })
    return created
  }

  private async loadTarget(
    request: TabLoadRequest,
  ): Promise<{ readonly blockedRedirectUrl?: string }> {
    const {
      targetUrl,
      previewPath,
      defaultTitle = '',
      automated = false,
      signal,
      automatedSessionId,
      allowRedirectUrl,
    } = request
    signal?.throwIfAborted()
    const seq = ++this.navigationSeq
    if (previewPath === null && this.previewProjectIds.size > 0) {
      this.releasePreviews()
    }
    const current = this.ensureView()
    const contents = this.guestContents!
    // 在发起异步 loadURL 前同步落位目标 URL 与预览路径，供 IPC 立即返回最新状态。
    this.state = {
      ...this.state,
      url: targetUrl,
      ...(defaultTitle ? { title: defaultTitle } : {}),
      loading: true,
      error: null,
      previewPath,
    }
    this.publish(automated ? automatedMeta(automatedSessionId) : undefined)
    this.syncLayout()

    const redirectGuard = attachTemporaryRedirectGuard(contents, allowRedirectUrl)
    const onAbort = () => {
      if (!contents.isDestroyed()) contents.stop()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await contents.loadURL(targetUrl)
      signal?.throwIfAborted()
      const blocked = redirectGuard.getBlockedUrl()
      return blocked ? { blockedRedirectUrl: blocked } : {}
    } catch (error) {
      return this.handleLoadFailure({
        error,
        blocked: redirectGuard.getBlockedUrl(),
        isStale:
          this.view !== current ||
          seq !== this.navigationSeq ||
          this.disposed ||
          contents.isDestroyed(),
        previewPath,
        ...(signal ? { signal } : {}),
      })
    } finally {
      redirectGuard.dispose()
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private handleLoadFailure(details: {
    readonly error: unknown
    readonly blocked: string | undefined
    readonly isStale: boolean
    readonly previewPath: string | null
    readonly signal?: AbortSignal
  }): { readonly blockedRedirectUrl?: string } {
    if (details.blocked) {
      this.state = { ...this.state, loading: false, error: null }
      this.syncLayout()
      this.publish()
      return { blockedRedirectUrl: details.blocked }
    }
    if (details.signal?.aborted) throw details.signal.reason ?? details.error
    if (details.isStale) return {}
    if (details.error instanceof Error && details.error.message.includes('ERR_ABORTED')) return {}
    this.state = {
      ...this.state,
      loading: false,
      error: details.previewPath
        ? '本地预览加载失败，请检查文件是否存在后重试。'
        : '网页加载失败，请检查地址或连接后重试。',
    }
    this.syncLayout()
    this.publish()
    return {}
  }

  private async openFile(projectId: string, relativePath: string): Promise<void> {
    if (!this.options.resolveProjectDirectory) throw new Error('当前窗口暂不支持本地文件预览')
    if (!isBrowserPreviewablePath(relativePath)) {
      throw new Error('该文件类型暂不支持在内置浏览器中打开')
    }
    const resolved = await resolvePreviewFile(
      this.options.resolveProjectDirectory,
      projectId,
      relativePath,
    )
    this.authorizePreview(projectId)
    const previewUrl = previewUrlForProjectFile(projectId, resolved.relativePath)
    const fileName = resolved.relativePath.split('/').at(-1) ?? resolved.relativePath
    void this.loadTarget({
      targetUrl: previewUrl,
      previewPath: resolved.relativePath,
      defaultTitle: fileName,
    })
  }

  private handleLayout(request: Record<string, unknown>): BrowserState {
    const parsed = parseLayoutRequest(request, this.hostContents.getZoomFactor())
    if (parsed.bounds !== undefined) this.bounds = parsed.bounds
    this.visible = parsed.visible
    if (this.visible) {
      this.options.onTabActivated?.(this.tabId)
      this.clearAutomationMetricsIfVisible()
    }
    this.syncLayout()
    return this.state
  }

  private clearAutomationMetricsIfVisible(): void {
    const hasRealSize =
      this.bounds.width >= MIN_VISIBLE_PANEL_PX && this.bounds.height >= MIN_VISIBLE_PANEL_PX
    if (
      !hasRealSize ||
      !this.guestContents ||
      this.guestContents.isDestroyed() ||
      !this.guestContents.debugger?.isAttached()
    ) {
      return
    }
    // 面板恢复到真实可见尺寸后撤销后台 0x0 保护覆盖，让页面按面板宽度重新排版。
    void this.guestContents.debugger
      .sendCommand('Emulation.clearDeviceMetricsOverride')
      .catch(() => {})
  }

  private reloadCurrent(): void {
    const parsedPreview = parsePreviewUrl(this.state.url)
    if (this.view && this.guestContents) {
      this.state = { ...this.state, error: null }
      this.syncLayout()
      if (parsedPreview && typeof this.guestContents.reloadIgnoringCache === 'function') {
        this.guestContents.reloadIgnoringCache()
      } else {
        this.guestContents.reload()
      }
      this.publish()
      return
    }
    if (!this.state.url) return
    if (parsedPreview && this.previewProjectIds.has(parsedPreview.projectAccessId)) {
      void this.loadTarget({ targetUrl: this.state.url, previewPath: parsedPreview.relativePath })
    } else {
      void this.loadTarget({ targetUrl: browserUrl(this.state.url), previewPath: null })
    }
  }

  private async openExternalCurrent(): Promise<void> {
    if (!this.state.url) return
    const parsedPreview = parsePreviewUrl(this.state.url)
    if (!parsedPreview) {
      await shell.openExternal(browserUrl(this.state.url))
      return
    }
    const allowedPreview =
      this.options.resolveProjectDirectory !== undefined &&
      this.previewProjectIds.has(parsedPreview.projectAccessId) &&
      isBrowserPreviewablePath(parsedPreview.relativePath)
    if (!allowedPreview) throw new Error('当前预览文件不允许在系统浏览器中打开')
    const resolved = await resolvePreviewFile(
      this.options.resolveProjectDirectory!,
      parsedPreview.projectAccessId,
      parsedPreview.relativePath,
    )
    await shell.openExternal(pathToFileURL(resolved.realPath).href)
  }

  private async dispatchIpcAction(request: Record<string, unknown>): Promise<void> {
    switch (request.action) {
      case 'read':
        return
      case 'navigate':
        if (typeof request.url !== 'string') throw new Error('浏览器地址无效')
        void this.loadTarget({ targetUrl: browserUrl(request.url), previewPath: null })
        return
      case 'openFile':
        if (typeof request.projectId !== 'string' || typeof request.relativePath !== 'string') {
          throw new Error('本地预览文件参数无效')
        }
        await this.openFile(request.projectId, request.relativePath)
        return
      case 'back':
        if (this.guestContents?.navigationHistory.canGoBack()) {
          this.guestContents.navigationHistory.goBack()
        }
        return
      case 'forward':
        if (this.guestContents?.navigationHistory.canGoForward()) {
          this.guestContents.navigationHistory.goForward()
        }
        return
      case 'reload':
        this.reloadCurrent()
        return
      case 'stop':
        this.guestContents?.stop()
        return
      case 'close':
        this.close()
        return
      case 'external':
        await this.openExternalCurrent()
        return
      default:
        throw new Error('不支持的浏览器操作')
    }
  }

  private ensureAutomationBounds(current: WebContentsView): void {
    const resolvedBounds = resolveAutomationViewBounds(this.win, this.bounds)
    if (resolvedBounds === this.bounds) return
    this.bounds = resolvedBounds
    current.setBounds(this.bounds)
  }
}
