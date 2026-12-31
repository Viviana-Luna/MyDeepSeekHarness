/**
 * 内置浏览器 CDP 自动化驱动：运行在 Electron 主进程，通过 `webContents.debugger` 将受隔离的
 * `WebContentsView` 接入统一 CDP 页面引擎，并在每一步强制执行 `http(s)` 与 `blockedOrigins` 边界校验。
 * 拥有已附加的调试会话、事件监听与 60 秒空闲分离定时器，由 `stop()` / `dispose()` 彻底分离释放。
 */
import type { WebContents } from 'electron'
import type { AutomationSettings } from '../../shared/automation.ts'
import { browserUrl } from '../../shared/browser.ts'
import type { EmbeddedBrowserController } from '../browser/browser-controller.ts'
import {
  assertEmbeddedAutomationUrlAllowed,
  buildEmbeddedRedirectGuard,
} from './browser-redirect-guard.ts'
import { dispatchCdpEngineAction, readOptionalString } from './cdp-dispatch.ts'
import { createCdpPageEngine, type CdpPageEngine } from './cdp-engine.ts'
import type { CdpTransport } from './cdp-transport.ts'
import { EmbeddedTabRegistry, isBlankEmbeddedUrl } from './embedded-tab-registry.ts'
import { scaleImageWithNativeImage } from './image-scaler.ts'

export { assertEmbeddedAutomationUrlAllowed }

const ATTACH_CONFLICT_MESSAGE =
  'DEBUGGER_ATTACH_CONFLICT：当前标签已附加调试器（可能已打开 DevTools），请先关闭 DevTools 或新建标签页后重试'
const CLEAR_METRICS_TIMEOUT_MS = 1000
const IDLE_DETACH_DELAY_MS = 60_000
const MIN_LIVE_VIEWPORT_PX = 32

function attachDebuggerProtocol(webContents: WebContents): void {
  if (webContents.isDestroyed()) throw new Error('内置浏览器标签已销毁')
  const dbg = webContents.debugger
  if (dbg.isAttached()) throw new Error(ATTACH_CONFLICT_MESSAGE)
  try {
    dbg.attach('1.3')
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (/already attached/iu.test(detail)) {
      throw new Error(ATTACH_CONFLICT_MESSAGE, { cause: error })
    }
    throw new Error(`无法附加内置浏览器调试通道：${detail}`, { cause: error })
  }
}

/** 将指定 `WebContents` 的 `debugger` 通道包装为统一 `CdpTransport`；调用方负责 `close()` 分离调试器。 */
export function createEmbeddedCdpTransport(webContents: WebContents): CdpTransport {
  attachDebuggerProtocol(webContents)
  const dbg = webContents.debugger
  const listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>()
  let attached = true

  const handleMessage = (
    _event: Electron.Event,
    method: string,
    params: Record<string, unknown>,
  ) => {
    const bucket = listeners.get(method)
    if (!bucket) return
    for (const listener of bucket) listener(params ?? {})
  }
  const markDetached = () => {
    attached = false
  }
  dbg.on('message', handleMessage)
  dbg.on('detach', markDetached)
  webContents.once('destroyed', markDetached)

  return {
    async sendCommand<T = Record<string, unknown>>(
      method: string,
      params?: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<T> {
      signal?.throwIfAborted()
      if (!attached || webContents.isDestroyed() || !dbg.isAttached()) {
        throw new Error('内置浏览器调试会话已断开，请重试操作')
      }
      const pending = dbg.sendCommand(method, params ?? {}) as Promise<T>
      if (!signal) return pending
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error('浏览器操作已取消'))
        signal.addEventListener('abort', onAbort, { once: true })
        pending.then(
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
    },
    onEvent(method, listener) {
      let bucket = listeners.get(method)
      if (!bucket) {
        bucket = new Set()
        listeners.set(method, bucket)
      }
      bucket.add(listener)
      return () => {
        bucket?.delete(listener)
        if (bucket && bucket.size === 0) listeners.delete(method)
      }
    },
    async close() {
      dbg.removeListener('message', handleMessage)
      dbg.removeListener('detach', markDetached)
      if (!webContents.isDestroyed()) webContents.removeListener('destroyed', markDetached)
      listeners.clear()
      if (attached && !webContents.isDestroyed() && dbg.isAttached()) {
        attached = false
        try {
          dbg.detach()
        } catch {
          // 视图恰好同步销毁时忽略分离异常。
        }
      }
    },
    isAlive: () => attached && !webContents.isDestroyed() && dbg.isAttached(),
  }
}

/** 内置浏览器自动化驱动实例契约，供 `automation-system.ts` 注册调用。 */
export interface EmbeddedBrowserDriver {
  call(
    action: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
  ): Promise<unknown>
  stop(): Promise<void>
  dispose(): Promise<void>
}

interface AttachedTabSession {
  readonly tabId: string
  readonly webContents: WebContents
  readonly transport: CdpTransport
  readonly engine: CdpPageEngine
  readonly onDestroyed: () => void
}

class EmbeddedBrowserAutomationDriver implements EmbeddedBrowserDriver {
  private readonly controller: EmbeddedBrowserController
  private readonly registry = new EmbeddedTabRegistry()
  private readonly attached = new Map<string, AttachedTabSession>()
  private inflightCalls = 0
  private idleTimer: ReturnType<typeof setTimeout> | undefined

  constructor(controller: EmbeddedBrowserController) {
    this.controller = controller
  }

  async call(
    action: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
  ): Promise<unknown> {
    signal.throwIfAborted()
    this.inflightCalls += 1
    this.clearIdleTimer()
    try {
      if (action === 'tabs') {
        return await this.handleTabs(payload, signal, settings)
      }
      const sessionId = readOptionalString(payload, 'sessionId')
      const tabId = this.registry.resolveTargetTabId(
        this.controller.listTabs(),
        readOptionalString(payload, 'tabId'),
        sessionId,
      )
      if (action === 'navigate') {
        return await this.handleNavigate(tabId, payload, signal, settings)
      }
      const existingTab = this.controller.listTabs().find(tab => tab.tabId === tabId)
      if (existingTab) assertEmbeddedAutomationUrlAllowed(existingTab.url, settings, true)
      const session = await this.ensureAttachedEngine(tabId, signal, sessionId)
      const liveUrl = session.webContents.isDestroyed() ? '' : session.webContents.getURL()
      assertEmbeddedAutomationUrlAllowed(liveUrl, settings, true)
      this.registry.claim(tabId, sessionId)
      return await dispatchCdpEngineAction({
        engine: session.engine,
        tabId,
        action,
        payload,
        signal,
      })
    } finally {
      this.inflightCalls = Math.max(0, this.inflightCalls - 1)
      this.scheduleIdleDetach()
    }
  }

  async stop(): Promise<void> {
    this.clearIdleTimer()
    const tabIds = [...this.attached.keys()]
    await Promise.all(tabIds.map(id => this.detachTab(id)))
  }

  async dispose(): Promise<void> {
    this.registry.clear()
    await this.stop()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private scheduleIdleDetach(): void {
    this.clearIdleTimer()
    if (this.inflightCalls > 0 || this.attached.size === 0) return
    // 任务空闲 60 秒后自动分离调试器并恢复后台节流，避免后台标签持续高功耗渲染。
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.inflightCalls === 0) void this.stop()
    }, IDLE_DETACH_DELAY_MS)
    this.idleTimer.unref?.()
  }

  private async detachTab(tabId: string): Promise<void> {
    const record = this.attached.get(tabId)
    if (!record) return
    this.attached.delete(tabId)
    if (!record.webContents.isDestroyed()) {
      record.webContents.removeListener('destroyed', record.onDestroyed)
      if (typeof record.webContents.setBackgroundThrottling === 'function') {
        record.webContents.setBackgroundThrottling(true)
      }
      if (record.webContents.debugger.isAttached()) {
        await Promise.race([
          record.webContents.debugger
            .sendCommand('Emulation.clearDeviceMetricsOverride')
            .catch(() => {}),
          new Promise<void>(resolve => setTimeout(resolve, CLEAR_METRICS_TIMEOUT_MS)),
        ])
      }
    }
    await record.engine.dispose().catch(() => {})
  }

  private async ensureAttachedEngine(
    tabId: string,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<AttachedTabSession> {
    const { webContents } = this.controller.ensureTab(tabId)
    const cached = this.attached.get(tabId)
    if (
      cached &&
      cached.webContents === webContents &&
      !webContents.isDestroyed() &&
      cached.transport.isAlive()
    ) {
      return cached
    }
    if (cached) await this.detachTab(tabId)
    if (typeof webContents.setBackgroundThrottling === 'function') {
      webContents.setBackgroundThrottling(false)
    }
    const transport = createEmbeddedCdpTransport(webContents)
    const engine = createCdpPageEngine({
      transport,
      scaler: scaleImageWithNativeImage,
      capturePngOverride: opts => this.controller.captureTabPng(tabId, opts),
      getUrl: () => (webContents.isDestroyed() ? '' : webContents.getURL()),
      getTitle: () => (webContents.isDestroyed() ? '' : webContents.getTitle()),
    })
    const onDestroyed = () => {
      if (this.attached.get(tabId)?.engine === engine) {
        this.attached.delete(tabId)
        void engine.dispose().catch(() => {})
      }
    }
    const record: AttachedTabSession = { tabId, webContents, transport, engine, onDestroyed }
    this.attached.set(tabId, record)
    this.registry.claim(tabId, sessionId)
    webContents.once('destroyed', onDestroyed)
    try {
      this.controller.revealTab(tabId, sessionId)
      await engine.init(signal)
      await this.ensureNonZeroViewport(transport, signal)
      return record
    } catch (error) {
      await this.detachTab(tabId)
      throw error
    }
  }

  private async ensureNonZeroViewport(
    transport: CdpTransport,
    signal?: AbortSignal,
  ): Promise<void> {
    const measured = await transport
      .sendCommand<{ result?: { value?: { w: number; h: number } } }>(
        'Runtime.evaluate',
        {
          expression: '({ w: window.innerWidth || 0, h: window.innerHeight || 0 })',
          returnByValue: true,
        },
        signal,
      )
      .catch(() => null)
    const width = measured?.result?.value?.w ?? 0
    const height = measured?.result?.value?.h ?? 0
    if (width >= MIN_LIVE_VIEWPORT_PX && height >= MIN_LIVE_VIEWPORT_PX) return
    // 未显式布局的后台 WebContentsView 视口可能为 0x0，启用设备度量覆盖保证坐标与截图可用。
    await transport
      .sendCommand(
        'Emulation.setDeviceMetricsOverride',
        { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
        signal,
      )
      .catch(() => {})
  }

  private async handleTabs(
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
  ): Promise<unknown> {
    const operation = readOptionalString(payload, 'operation') ?? 'list'
    const sessionId = readOptionalString(payload, 'sessionId')
    const existingTabs = this.controller.listTabs()
    this.registry.prune(existingTabs)

    if (operation === 'new') {
      return this.openNewTab(payload, signal, settings, sessionId)
    }
    if (operation === 'switch') {
      const tabId = readOptionalString(payload, 'tabId')
      if (!tabId) throw new Error('切换标签页需要指定 tabId')
      this.registry.assertAccessible(tabId, sessionId)
      const matched = existingTabs.find(tab => tab.tabId === tabId)
      if (matched) assertEmbeddedAutomationUrlAllowed(matched.url, settings, true)
      this.controller.ensureTab(tabId)
      this.controller.revealTab(tabId, sessionId)
      this.registry.claim(tabId, sessionId)
      return {
        activeTabId: tabId,
        tabs: this.registry.filterVisibleTabs(this.controller.listTabs(), settings, sessionId),
      }
    }
    if (operation === 'close') {
      return this.closeTab(payload, settings, sessionId)
    }
    return {
      activeTabId: this.registry.peekTargetTabId(
        existingTabs,
        readOptionalString(payload, 'tabId'),
        sessionId,
      ),
      tabs: this.registry.filterVisibleTabs(existingTabs, settings, sessionId),
    }
  }

  private async openNewTab(
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
    sessionId: string | undefined,
  ): Promise<unknown> {
    const existingTabs = this.controller.listTabs()
    const explicitId = readOptionalString(payload, 'tabId')
    if (explicitId) this.registry.assertAccessible(explicitId, sessionId)
    const tabId = explicitId ?? this.registry.allocateAgentTabId(existingTabs)
    const rawUrl = readOptionalString(payload, 'url')
    const safeUrl = rawUrl ? browserUrl(rawUrl) : undefined
    let blockedRedirectUrl: string | undefined
    if (safeUrl) {
      assertEmbeddedAutomationUrlAllowed(safeUrl, settings, false)
      const guard = buildEmbeddedRedirectGuard(
        payload,
        settings,
        assertEmbeddedAutomationUrlAllowed,
      )
      const navState = guard
        ? await this.controller.navigateTab(tabId, safeUrl, signal, sessionId, guard)
        : await this.controller.navigateTab(tabId, safeUrl, signal, sessionId)
      blockedRedirectUrl = navState.blockedRedirectUrl
      assertEmbeddedAutomationUrlAllowed(navState.url || safeUrl, settings, false)
    } else {
      this.controller.ensureTab(tabId)
      this.controller.revealTab(tabId, sessionId)
    }
    await this.ensureAttachedEngine(tabId, signal, sessionId)
    this.registry.claim(tabId, sessionId)
    return {
      activeTabId: tabId,
      tabs: this.registry.filterVisibleTabs(this.controller.listTabs(), settings, sessionId),
      ...(blockedRedirectUrl ? { blockedRedirectUrl } : {}),
    }
  }

  private async closeTab(
    payload: Record<string, unknown>,
    settings: AutomationSettings,
    sessionId: string | undefined,
  ): Promise<unknown> {
    const existingTabs = this.controller.listTabs()
    const tabId =
      readOptionalString(payload, 'tabId') ??
      this.registry.resolveTargetTabId(existingTabs, undefined, sessionId)
    this.registry.assertAccessible(tabId, sessionId)
    const current = existingTabs.find(tab => tab.tabId === tabId)
    if (current) {
      assertEmbeddedAutomationUrlAllowed(current.url, settings, true)
      if (!this.registry.isOwned(tabId) && !isBlankEmbeddedUrl(current.url)) {
        throw new Error('SECURITY_BLOCK：禁止自动化关闭用户手动打开且尚未授权接管的标签页')
      }
    }
    await this.detachTab(tabId)
    this.registry.release(tabId)
    this.controller.tabAction(tabId, 'close')
    const remaining = this.registry.filterVisibleTabs(
      this.controller.listTabs(),
      settings,
      sessionId,
    )
    const activeTabId = this.registry.selectNextActiveAfterClose(remaining, sessionId)
    return { activeTabId, tabs: remaining }
  }

  private async handleNavigate(
    tabId: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
  ): Promise<unknown> {
    const sessionId = readOptionalString(payload, 'sessionId')
    const mode = readOptionalString(payload, 'mode') ?? 'url'
    this.attached.get(tabId)?.engine.invalidateSnapshot()
    if (mode === 'back' || mode === 'forward' || mode === 'reload') {
      return this.navigateHistory(tabId, mode, signal, { settings, sessionId })
    }
    const rawUrl = readOptionalString(payload, 'url')
    if (!rawUrl) throw new Error('导航需要提供有效的 http(s) 网址')
    const normalized = browserUrl(rawUrl)
    assertEmbeddedAutomationUrlAllowed(normalized, settings, false)
    // 首次导航先由 WebContents 完成目标站点渲染进程切换，再附加 CDP 调试器以防空文档切换挂起。
    const guard = buildEmbeddedRedirectGuard(payload, settings, assertEmbeddedAutomationUrlAllowed)
    const navState = guard
      ? await this.controller.navigateTab(tabId, normalized, signal, sessionId, guard)
      : await this.controller.navigateTab(tabId, normalized, signal, sessionId)
    const finalUrl = navState.url || normalized
    assertEmbeddedAutomationUrlAllowed(finalUrl, settings, false)
    const attached = await this.ensureAttachedEngine(tabId, signal, sessionId)
    attached.engine.invalidateSnapshot()
    this.registry.claim(tabId, sessionId)
    return { tabId, ...navState, url: finalUrl }
  }

  private async navigateHistory(
    tabId: string,
    mode: 'back' | 'forward' | 'reload',
    signal: AbortSignal,
    context: { settings: AutomationSettings; sessionId: string | undefined },
  ): Promise<unknown> {
    const { settings, sessionId } = context
    const session = await this.ensureAttachedEngine(tabId, signal, sessionId)
    const beforeUrl = session.webContents.isDestroyed() ? '' : session.webContents.getURL()
    assertEmbeddedAutomationUrlAllowed(beforeUrl, settings, true)
    const history = session.webContents.navigationHistory
    if (
      (mode === 'back' || mode === 'forward') &&
      typeof history?.getActiveIndex === 'function' &&
      typeof history?.getEntryAtIndex === 'function'
    ) {
      const targetIndex = history.getActiveIndex() + (mode === 'back' ? -1 : 1)
      const targetEntry = history.getEntryAtIndex(targetIndex)
      if (targetEntry?.url) assertEmbeddedAutomationUrlAllowed(targetEntry.url, settings, true)
    }
    this.controller.revealTab(tabId, sessionId)
    const nextState = this.controller.tabAction(tabId, mode)
    assertEmbeddedAutomationUrlAllowed(nextState.url, settings, true)
    return { tabId, ...nextState }
  }
}

/** 创建主进程内置浏览器 CDP 自动化驱动实例；退出前应调用 `dispose()` 分离调试器。 */
export function createEmbeddedBrowserDriver(
  controller: EmbeddedBrowserController,
): EmbeddedBrowserDriver {
  return new EmbeddedBrowserAutomationDriver(controller)
}
