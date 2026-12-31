/**
 * 外置浏览器纯 CDP 自动化驱动：运行在 Electron 主进程，对外提供浏览器探测、连通性测试、
 * 标签管理、带重定向前置拦截的导航及统一 CDP 页面动作执行。
 * 底层会话、进程与连接池交由 `ExternalBrowserSession` 托管，退出时由 `dispose()` 统一清理。
 */
import type { AutomationDetectedBrowser, AutomationSettings } from '../../shared/automation.ts'
import { browserUrl } from '../../shared/browser.ts'
import {
  buildExternalRedirectGuard,
  runExternalNavigateWithRedirectGuard,
} from './browser-redirect-guard.ts'
import { dispatchCdpEngineAction, readOptionalString } from './cdp-dispatch.ts'
import type { CdpTransport, ImageScaler } from './cdp-transport.ts'
import { assertExternalUrlAllowed, detectInstalledBrowsers } from './external-browser-discovery.ts'
import { ExternalBrowserSession } from './external-browser-session.ts'

const LOAD_EVENT_TIMEOUT_MS = 4000
const TEST_CONNECT_TIMEOUT_MS = 16_000
const TEST_LIST_TIMEOUT_MS = 5000

/** 外置浏览器自动化驱动接口，供 `automation-system.ts` 注册与调度。 */
export interface ExternalBrowserDriver {
  detect(): Promise<AutomationDetectedBrowser[]>
  testConnection(settings: AutomationSettings): Promise<{
    ok: boolean
    browser: string
    targetCount: number
    mode: 'managed' | 'attached'
  }>
  status(): { connected: boolean; targetLabel: string | null }
  stop(): Promise<void>
  call(
    action: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    settings: AutomationSettings,
  ): Promise<unknown>
  dispose(): Promise<void>
}

function waitForPageLoadEvent(
  transport: CdpTransport,
  signal: AbortSignal,
): { promise: Promise<void>; cancel(): void } {
  let cancelHandle: (() => void) | null = null
  const promise = new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('外置浏览器导航已取消'))
      return
    }
    let settled = false
    const finish = (err?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      offLoad()
      signal.removeEventListener('abort', onAbort)
      if (err !== undefined) reject(err)
      else resolve()
    }
    const onAbort = () => finish(signal.reason ?? new Error('外置浏览器导航已取消'))
    const offLoad = transport.onEvent('Page.loadEventFired', () => finish())
    const timer = setTimeout(() => finish(), LOAD_EVENT_TIMEOUT_MS)
    signal.addEventListener('abort', onAbort, { once: true })
    cancelHandle = () => finish()
  })
  return {
    promise,
    cancel() {
      cancelHandle?.()
    },
  }
}

async function runCommandAwaitingLoad(
  transport: CdpTransport,
  signal: AbortSignal,
  command: () => Promise<unknown>,
): Promise<void> {
  const waiter = waitForPageLoadEvent(transport, signal)
  try {
    await command()
    await waiter.promise
  } catch (error) {
    waiter.cancel()
    throw error
  }
}

async function handleExternalTabsAction(
  session: ExternalBrowserSession,
  payload: Record<string, unknown>,
  signal: AbortSignal,
  settings: AutomationSettings,
): Promise<unknown> {
  const operation = readOptionalString(payload, 'operation') ?? 'list'
  if (operation === 'new') {
    const rawUrl = readOptionalString(payload, 'url')
    const url = rawUrl ? browserUrl(rawUrl) : 'about:blank'
    assertExternalUrlAllowed(url, settings, true)
    const createdId = await session.createPageTarget(url, signal)
    await session.ensurePageEngine(createdId, settings, signal)
  } else if (operation === 'switch') {
    const tabId = readOptionalString(payload, 'tabId')
    if (!tabId) throw new Error('切换外置浏览器标签页需要指定 tabId')
    const currentPages = await session.listPageTargets(signal)
    const matched = currentPages.find(page => page.id === tabId)
    if (!matched) throw new Error(`未找到外置浏览器标签页：${tabId}`)
    if (session.getMode() === 'attached' && !session.authorizedTabs.has(tabId)) {
      throw new Error('PERMISSION_DENIED：附着模式禁止切换至未授权的用户私有标签页')
    }
    if (matched.url) assertExternalUrlAllowed(matched.url, settings, true)
    session.activeTabId = tabId
    await session.activateTarget(tabId, signal)
  } else if (operation === 'close') {
    const tabId = readOptionalString(payload, 'tabId') ?? session.activeTabId
    if (tabId) {
      if (session.getMode() === 'attached' && !session.authorizedTabs.has(tabId)) {
        throw new Error('PERMISSION_DENIED：附着模式禁止关闭未授权的用户私有标签页')
      }
      await session.closePageTarget(tabId, signal)
    }
  }
  const pages = await session.listPageTargets(signal)
  const visible =
    session.getMode() === 'attached'
      ? pages.filter(page => session.authorizedTabs.has(page.id))
      : pages
  return {
    activeTabId: session.activeTabId ?? visible[0]?.id ?? '',
    tabs: visible.map(page => ({
      tabId: page.id,
      url: page.url ?? '',
      title: page.title ?? '',
      loading: false,
    })),
  }
}

async function navigateHistoryEntry(
  transport: CdpTransport,
  direction: 'back' | 'forward',
  settings: AutomationSettings,
  signal: AbortSignal,
): Promise<void> {
  const history = await transport.sendCommand<{
    currentIndex?: number
    entries?: Array<{ id: number; url?: string }>
  }>('Page.getNavigationHistory', {}, signal)
  const offset = direction === 'back' ? -1 : 1
  const entry = history.entries?.[(history.currentIndex ?? 0) + offset]
  if (!entry) return
  if (entry.url) assertExternalUrlAllowed(entry.url, settings, true)
  await runCommandAwaitingLoad(transport, signal, () =>
    transport.sendCommand('Page.navigateToHistoryEntry', { entryId: entry.id }, signal),
  )
}

async function handleExternalNavigateAction(
  session: ExternalBrowserSession,
  payload: Record<string, unknown>,
  signal: AbortSignal,
  settings: AutomationSettings,
): Promise<unknown> {
  const { tabId, engine, transport } = await session.ensurePageEngine(
    readOptionalString(payload, 'tabId'),
    settings,
    signal,
  )
  const mode = readOptionalString(payload, 'mode') ?? 'url'
  engine.invalidateSnapshot()
  let blockedRedirectUrl: string | undefined
  if (mode === 'reload') {
    await runCommandAwaitingLoad(transport, signal, () =>
      transport.sendCommand('Page.reload', {}, signal),
    )
  } else if (mode === 'back' || mode === 'forward') {
    await navigateHistoryEntry(transport, mode, settings, signal)
  } else {
    const rawUrl = readOptionalString(payload, 'url')
    if (!rawUrl) throw new Error('导航需要提供有效的 http(s) 网址')
    const targetUrl = browserUrl(rawUrl)
    assertExternalUrlAllowed(targetUrl, settings, false)
    const redirectGuard = buildExternalRedirectGuard(payload, settings, assertExternalUrlAllowed)
    const outcome = await runExternalNavigateWithRedirectGuard(
      transport,
      signal,
      redirectGuard,
      () =>
        runCommandAwaitingLoad(transport, signal, () =>
          transport.sendCommand('Page.navigate', { url: targetUrl }, signal),
        ),
    )
    blockedRedirectUrl = outcome.blockedRedirectUrl
  }
  const latest = (await session.listPageTargets(signal)).find(page => page.id === tabId)
  if (latest?.url) assertExternalUrlAllowed(latest.url, settings, true)
  return {
    tabId,
    url: latest?.url ?? '',
    title: latest?.title ?? '',
    loading: false,
    ...(blockedRedirectUrl ? { blockedRedirectUrl } : {}),
  }
}

/** 创建主进程外置浏览器纯 CDP 自动化驱动实例；退出前应调用 `dispose()` 释放会话与子进程。 */
export function createExternalBrowserDriver(options: {
  profileDirectory: string
  headless?: boolean
  scaler?: ImageScaler
}): ExternalBrowserDriver {
  const session = new ExternalBrowserSession({
    profileDirectory: options.profileDirectory,
    headless: options.headless ?? false,
    ...(options.scaler ? { scaler: options.scaler } : {}),
  })

  return {
    detect: async () => detectInstalledBrowsers(),
    async testConnection(settings) {
      const wasConnected = session.isConnected()
      await session.ensureConnected(settings, AbortSignal.timeout(TEST_CONNECT_TIMEOUT_MS))
      const pages = await session.listPageTargets(AbortSignal.timeout(TEST_LIST_TIMEOUT_MS))
      const summary = {
        ok: true,
        browser: session.getBrowserName() ?? 'Chromium',
        targetCount: pages.length,
        mode: session.getMode() ?? settings.externalBrowser.mode,
      }
      // 外置浏览器开关关闭且仅执行连通性探测时，立即清理本次临时启动的托管进程。
      if (!settings.externalBrowser.enabled && !wasConnected && session.getMode() === 'managed') {
        await session.stop()
      } else {
        session.scheduleManagedIdleStop()
      }
      return summary
    },
    status: () => session.getStatus(),
    stop: () => session.stop(),
    async call(action, payload, signal, settings) {
      signal.throwIfAborted()
      session.beginCall()
      try {
        await session.ensureConnected(settings, signal)
        if (action === 'tabs') {
          return await handleExternalTabsAction(session, payload, signal, settings)
        }
        if (action === 'navigate') {
          return await handleExternalNavigateAction(session, payload, signal, settings)
        }
        const { tabId, engine } = await session.ensurePageEngine(
          readOptionalString(payload, 'tabId'),
          settings,
          signal,
        )
        return await dispatchCdpEngineAction({ engine, tabId, action, payload, signal })
      } finally {
        session.endCall()
      }
    },
    dispose: () => session.dispose(),
  }
}
