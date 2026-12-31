/**
 * 浏览器自动化跨源重定向前置守卫辅助：解析本次导航已授权 Origin 集合，
 * 为内置浏览器 `will-redirect` 与外置浏览器 CDP `Fetch.requestPaused` 提供统一的未授权跳转前置阻断。
 * 运行在 Electron 主进程，无持久化状态。
 */
import type { AutomationSettings } from '../../shared/automation.ts'
import type { CdpTransport } from './cdp-transport.ts'

function readAuthorizedOrigins(payload: Record<string, unknown>): Set<string> | undefined {
  if (!Array.isArray(payload.authorizedOrigins)) return undefined
  const out = new Set<string>()
  for (const item of payload.authorizedOrigins) {
    if (typeof item === 'string' && item.trim() !== '') out.add(item.trim().toLowerCase())
  }
  return out
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]'
}

function isBlankBrowserUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim().toLowerCase()
  return trimmed === '' || trimmed === 'about:blank'
}

/** 校验内置浏览器自动化目标地址：严禁访问 `mydsh-preview://` 本地文件及 `blockedOrigins` 黑名单域名。 */
export function assertEmbeddedAutomationUrlAllowed(
  rawUrl: string,
  settings: AutomationSettings,
  allowBlank = false,
): void {
  if (isBlankBrowserUrl(rawUrl)) {
    if (allowBlank) return
    throw new Error('导航需要提供有效的 http(s) 网址')
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`SECURITY_BLOCK：内置浏览器自动化仅允许合法的 http(s) 网页，已拒绝 ${rawUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `SECURITY_BLOCK：内置浏览器自动化禁止访问非网页协议（${parsed.protocol}），本地预览文件不开放给模型操控`,
    )
  }
  const origin = parsed.origin.toLowerCase()
  const blocked = settings.embeddedBrowser.blockedOrigins.some(
    rule => rule.toLowerCase() === origin,
  )
  if (blocked) {
    throw new Error(`SECURITY_BLOCK：目标站点 ${origin} 位于禁止自动化黑名单内，已拦截操作`)
  }
}

/** 为内置浏览器构造重定向校验回调；未传入 `authorizedOrigins` 时返回 `undefined`。 */
export function buildEmbeddedRedirectGuard(
  payload: Record<string, unknown>,
  settings: AutomationSettings,
  assertAllowed: (rawUrl: string, settings: AutomationSettings, allowBlank: boolean) => void,
): ((candidateUrl: string) => boolean) | undefined {
  const authorized = readAuthorizedOrigins(payload)
  if (!authorized) return undefined
  return (candidateUrl: string) => {
    try {
      assertAllowed(candidateUrl, settings, false)
      const parsed = new URL(candidateUrl)
      const origin = parsed.origin.toLowerCase()
      if (authorized.has(origin)) return true
      if (
        settings.embeddedBrowser.allowLocalhostWithoutConfirm &&
        isLoopbackHost(parsed.hostname)
      ) {
        const attachPort = settings.externalBrowser.attachPort
        if (attachPort === null || Number(parsed.port) !== attachPort) return true
      }
      return false
    } catch {
      return false
    }
  }
}

/** 为外置浏览器构造重定向校验回调；未传入 `authorizedOrigins` 时返回 `undefined`。 */
export function buildExternalRedirectGuard(
  payload: Record<string, unknown>,
  settings: AutomationSettings,
  assertAllowed: (rawUrl: string, settings: AutomationSettings, allowBlank: boolean) => void,
): ((candidateUrl: string) => boolean) | undefined {
  const authorized = readAuthorizedOrigins(payload)
  if (!authorized) return undefined
  return (candidateUrl: string) => {
    try {
      assertAllowed(candidateUrl, settings, false)
      return authorized.has(new URL(candidateUrl).origin.toLowerCase())
    } catch {
      return false
    }
  }
}

/** 在外置浏览器文档导航期间挂载 CDP `Fetch` 守卫，前置拦截未授权跨源 302 跳转并阻止发出请求与 Cookie。 */
export async function runExternalNavigateWithRedirectGuard(
  transport: CdpTransport,
  signal: AbortSignal,
  allowRedirectUrl: ((candidateUrl: string) => boolean) | undefined,
  runNav: () => Promise<void>,
): Promise<{ readonly blockedRedirectUrl?: string }> {
  if (!allowRedirectUrl) {
    await runNav()
    return {}
  }
  let fetchEnabled = false
  let blockedRedirectUrl: string | undefined
  let offPaused: (() => void) | undefined
  try {
    await transport.sendCommand(
      'Fetch.enable',
      { patterns: [{ requestStage: 'Request', resourceType: 'Document' }] },
      signal,
    )
    fetchEnabled = true
    offPaused = transport.onEvent('Fetch.requestPaused', params => {
      const requestId = typeof params.requestId === 'string' ? params.requestId : ''
      const request = params.request as { url?: unknown } | undefined
      const url = typeof request?.url === 'string' ? request.url : ''
      if (!requestId) return
      if (!url || allowRedirectUrl(url)) {
        void transport.sendCommand('Fetch.continueRequest', { requestId }).catch(() => {})
        return
      }
      blockedRedirectUrl = url
      void transport
        .sendCommand('Fetch.failRequest', { requestId, errorReason: 'Aborted' })
        .catch(() => {})
    })
  } catch {
    fetchEnabled = false
  }
  try {
    await runNav()
    return blockedRedirectUrl ? { blockedRedirectUrl } : {}
  } catch (error) {
    if (blockedRedirectUrl) return { blockedRedirectUrl }
    throw error
  } finally {
    offPaused?.()
    if (fetchEnabled) {
      await transport.sendCommand('Fetch.disable', {}).catch(() => {})
    }
  }
}
