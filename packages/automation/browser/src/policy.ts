/**
 * 浏览器自动化访问策略与会话级临时授权存储：负责不可信网页文本清洗、URL 协议与凭据校验、
 * 域名白黑名单判定以及目标浏览器解析。
 * 运行在后台 Runtime；所有临时授权仅驻留内存，在会话释放、归档或插件停用时由生命周期钩子自动清空。
 */
import type { Context } from '@deepseek-ai/cordis'
import '@mydsh/connection-access'

/** 浏览器操控目标类型：内置隔离浏览器或外置本机浏览器（CDP）。 */
export type BrowserTarget = 'embedded' | 'external'

/** 主进程 `automation.browser.status` 返回的实时开关、策略与接管摘要。 */
export interface BrowserAutomationStatus {
  readonly embedded: {
    readonly enabled: boolean
    readonly allowLocalhostWithoutConfirm: boolean
    readonly allowedOrigins: readonly string[]
    readonly blockedOrigins: readonly string[]
  }
  readonly external: {
    readonly enabled: boolean
    readonly mode: 'managed' | 'attached'
    readonly executablePath: string | null
    readonly attachPort: number | null
    readonly allowedOrigins: readonly string[]
    readonly connected: boolean
    readonly targetLabel: string | null
  }
  readonly takeover: {
    readonly active: boolean
    readonly kind: string | null
    readonly stepCount: number
  }
}

/** 遇到人机验证、支付结算或登录鉴权时由主进程返回的人工接管提示载荷。 */
export interface BrowserHandoffPayload {
  readonly required: true
  readonly category: 'captcha' | 'payment' | 'auth'
  readonly reason: string
  readonly url: string
}

/** 会话级浏览器域名与外置调试端口授权表接口，授权仅在当前会话生命周期内有效。 */
export interface BrowserSessionGrantStore {
  getOrigins(sessionId: string): ReadonlySet<string>
  grantOrigin(sessionId: string, origin: string): void
  hasExternalAttachApproval(sessionId: string, port: number): boolean
  grantExternalAttachApproval(sessionId: string, port: number): void
  revokeSession(sessionId: string): void
}

const SENSITIVE_PARAM_RE =
  /(?:token|access_token|refresh_token|secret|password|passwd|api_key|apikey|key|auth|signature|sig|session|cookie)/iu
const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u
const LOOPBACK_PREFIX_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/iu
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const MAX_URL_LENGTH = 8192
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

function isDisallowedControlOrBidi(code: number): boolean {
  if (code === 0x7f) return true
  if (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) return true
  return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)
}

function stripControlAndBidi(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    if (!isDisallowedControlOrBidi(text.charCodeAt(i))) {
      out += text[i]
    }
  }
  return out
}

function redactParams(params: URLSearchParams): void {
  for (const [key] of params) {
    if (SENSITIVE_PARAM_RE.test(key)) params.set(key, '[REDACTED]')
  }
}

function containsControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function normalizeOriginList(items: readonly string[]): Set<string> {
  const result = new Set<string>()
  for (const item of items) result.add(item.toLowerCase())
  return result
}

function matchesAttachDebugPort(origin: string, attachPort: number | null): boolean {
  if (attachPort === null) return false
  try {
    return Number(new URL(origin).port) === attachPort
  } catch {
    return false
  }
}

/** 清洗来自外部网页的不可信文本，去除双向字符欺骗与 ASCII 控制字符并按长度截断。 */
export function sanitizeUntrustedWebText(
  raw: string,
  maxLen = 32_768,
  collapseNewlines = false,
): string {
  const stripped = stripControlAndBidi(raw)
  const formatted = collapseNewlines ? stripped.replace(/[\r\n]+/gu, ' ').trim() : stripped
  return formatted.length > maxLen ? `${formatted.slice(0, maxLen)}…` : formatted
}

/** 脱敏用于卡片预览或诊断输出的网页 URL，移除内嵌凭据并屏蔽敏感查询及锚点参数。 */
export function sanitizeWebUrlForOutput(rawUrl: string): string {
  if (!rawUrl) return ''
  try {
    const parsed = new URL(rawUrl)
    parsed.username = ''
    parsed.password = ''
    redactParams(parsed.searchParams)
    if (parsed.hash.length > 1) {
      const fragment = parsed.hash.slice(1)
      if (SENSITIVE_PARAM_RE.test(fragment) && fragment.includes('=')) {
        const hashParams = new URLSearchParams(fragment)
        redactParams(hashParams)
        parsed.hash = `#${hashParams.toString()}`
      } else if (SENSITIVE_PARAM_RE.test(fragment)) {
        parsed.hash = '#[REDACTED]'
      }
    }
    return sanitizeUntrustedWebText(parsed.href, 500, true)
  } catch {
    return sanitizeUntrustedWebText(rawUrl, 500, true)
  }
}

/** 校验工具参数对象不含 Schema 白名单之外的未知字段。 */
export function assertAllowedFields(
  args: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  toolName: string,
): void {
  const extras = Object.keys(args).filter(key => !allowed.has(key))
  if (extras.length > 0) {
    throw new Error(`参数错误：${toolName} 不支持未知参数 ${extras.join(', ')}`)
  }
}

/**
 * 校验并规范化浏览器导航 URL，仅放行 `http:` 与 `https:` 协议。
 * 拒绝空串、超长地址、控制字符、危险协议（如 file/javascript/data）及 URL 内嵌用户名密码。
 * @throws 地址非法或命中安全协议限制时抛出中文错误。
 */
export function normalizeBrowserNavigationUrl(rawUrl: string): { url: string; origin: string } {
  const trimmed = rawUrl.trim()
  if (!trimmed) throw new Error('网址不能为空')
  if (trimmed.length > MAX_URL_LENGTH || containsControlCharacter(trimmed)) {
    throw new Error('网址长度越界或包含非法控制字符')
  }
  let candidate = `https://${trimmed}`
  if (EXPLICIT_SCHEME_RE.test(trimmed)) {
    candidate = trimmed
  } else if (LOOPBACK_PREFIX_RE.test(trimmed)) {
    candidate = `http://${trimmed}`
  }
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error(`网址格式无效：${rawUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `PERMISSION_DENIED：仅允许访问 http 或 https 网址，已拒绝协议 ${parsed.protocol}`,
    )
  }
  if (parsed.username || parsed.password) {
    throw new Error('PERMISSION_DENIED：不允许在网址中嵌入用户名或密码凭据')
  }
  return { url: parsed.href, origin: parsed.origin.toLowerCase() }
}

/** 判断指定 origin 是否指向本机 loopback 调试地址。 */
export function isLocalhostOrigin(origin: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(origin).hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * 按用户显式参数与实时开关解析目标浏览器（内置或外置）。
 * 省略 `requested` 时优先选择已开启的内置浏览器，其次回退到已开启的外置浏览器。
 * @throws 目标未启用或传入非法枚举值时抛出错误。
 */
export function resolveBrowserTarget(
  requested: string | undefined,
  status: BrowserAutomationStatus,
): BrowserTarget {
  if (requested === 'embedded') {
    if (!status.embedded.enabled) {
      throw new Error(
        'PERMISSION_DENIED：内置浏览器控制已关闭，请在「设置 → 浏览器与桌面操控」中开启',
      )
    }
    return 'embedded'
  }
  if (requested === 'external') {
    if (!status.external.enabled) {
      throw new Error(
        'PERMISSION_DENIED：外置浏览器控制已关闭，请在「设置 → 浏览器与桌面操控」中开启',
      )
    }
    return 'external'
  }
  if (requested !== undefined) {
    throw new Error('target 只能为 embedded（内置浏览器）或 external（外置浏览器）')
  }
  if (status.embedded.enabled) return 'embedded'
  if (status.external.enabled) return 'external'
  throw new Error(
    'PERMISSION_DENIED：内置浏览器控制与外置浏览器控制均已关闭，请先在「设置 → 浏览器与桌面操控」中开启其中一项',
  )
}

/** 根据实时黑名单、静态白名单、本会话临时同意及本机免确认开关判定 origin 访问决策。 */
export function evaluateOriginPolicy(input: {
  origin: string
  target: BrowserTarget
  status: BrowserAutomationStatus
  sessionOrigins: ReadonlySet<string>
}): 'allowed' | 'blocked' | 'needs-consent' {
  const normalized = input.origin.toLowerCase()
  if (normalizeOriginList(input.status.embedded.blockedOrigins).has(normalized)) {
    return 'blocked'
  }
  if (input.sessionOrigins.has(normalized)) return 'allowed'
  const staticAllowed =
    input.target === 'embedded'
      ? input.status.embedded.allowedOrigins
      : input.status.external.allowedOrigins
  if (normalizeOriginList(staticAllowed).has(normalized)) return 'allowed'
  if (
    input.target === 'embedded' &&
    input.status.embedded.allowLocalhostWithoutConfirm &&
    isLocalhostOrigin(normalized)
  ) {
    // 禁止内置浏览器借助 localhost 免确认规则自动探测外置浏览器 CDP 调试端口。
    if (matchesAttachDebugPort(normalized, input.status.external.attachPort)) {
      return 'needs-consent'
    }
    return 'allowed'
  }
  return 'needs-consent'
}

interface SessionGrantBucket {
  readonly origins: Set<string>
  readonly externalPorts: Set<number>
}

/** 创建挂钩 Cordis 会话生命周期的内存授权表，在会话释放、归档或插件停用时清空全部记录。 */
export function createBrowserSessionGrantStore(ctx: Context): BrowserSessionGrantStore {
  const buckets = new Map<string, SessionGrantBucket>()

  const ensureBucket = (sessionId: string): SessionGrantBucket => {
    let bucket = buckets.get(sessionId)
    if (!bucket) {
      bucket = { origins: new Set(), externalPorts: new Set() }
      buckets.set(sessionId, bucket)
    }
    return bucket
  }

  const revokeSession = (sessionId: string): void => {
    buckets.delete(sessionId)
  }

  ctx.on('agent/disposed', ({ agent }) => revokeSession(agent.id))
  ctx.on('session/disposed', session => revokeSession(session.id))
  ctx.on('api-session/removed', sessionId => revokeSession(sessionId))
  ctx.effect(() => () => {
    buckets.clear()
  })

  return {
    getOrigins: sessionId => buckets.get(sessionId)?.origins ?? EMPTY_STRING_SET,
    grantOrigin(sessionId, origin) {
      ensureBucket(sessionId).origins.add(origin.toLowerCase())
    },
    hasExternalAttachApproval: (sessionId, port) =>
      buckets.get(sessionId)?.externalPorts.has(port) ?? false,
    grantExternalAttachApproval(sessionId, port) {
      ensureBucket(sessionId).externalPorts.add(port)
    },
    revokeSession,
  }
}
