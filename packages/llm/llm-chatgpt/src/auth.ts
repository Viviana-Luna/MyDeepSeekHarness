/**
 * ChatGPT SIWC 授权协议实现：负责 PKCE 登录、OIDC/JWKS 身份验签、令牌刷新、远端撤销与凭据校验。
 * 运行在后台 Runtime 进程；通过短生命周期 HTTP 请求与回调服务交互，取消或超时后立即释放底层流与连接。
 */
import { createHash, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { createLocalJWKSet, jwtVerify } from 'jose'
import { attributionHeaders, LlmError } from '@deepseek-ai/dsh-llm'
import type { AuthorizationSession } from '@deepseek-ai/dsh-authorization'
import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { buildChatGPTError, isRecord } from './protocol.ts'
import type { RecordValue } from './protocol.ts'
import { receiveAuthorization } from './oauth-callback.ts'

const { version } = createRequire(import.meta.url)('../package.json') as { version: string }

/** 发往 OpenAI 认证与目录端点的统一来源识别请求头。 */
export const REQUEST_HEADERS = {
  ...attributionHeaders({
    product: 'mydsh-chatgpt',
    version,
    url: 'https://github.com/Viviana-Luna/MyDeepSeekHarness',
  }),
  originator: 'mydsh',
}

/** OpenAI SIWC 认证站点固定源地址。 */
export const AUTH_ORIGIN = 'https://auth.openai.com'

/** OpenAI 公开资源受众基址。 */
export const RESOURCE = 'https://api.openai.com/v1'

/** 当前订阅账号可用模型目录端点。 */
export const MODELS_URL = `${RESOURCE}/models`

const TOKEN_URL = `${AUTH_ORIGIN}/api/accounts/oauth/token`
const AUTHORIZE_URL = `${AUTH_ORIGIN}/api/accounts/authorize`
const DISCOVERY_URL = `${AUTH_ORIGIN}/.well-known/openid-configuration`
const DIRECT_SCOPE = 'chatgpt.tokens.use.direct'
const RESOURCE_INVOKE_SCOPE = 'resource.invoke'
const REQUESTED_SCOPES = `openid profile email offline_access ${RESOURCE_INVOKE_SCOPE} ${DIRECT_SCOPE}`

const REQUEST_TIMEOUT_MS = 30_000
const AUTHORIZE_TIMEOUT_MS = 10 * 60_000
const MAX_JSON_BYTES = 1024 * 1024
const MAX_CREDENTIAL_TEXT_LENGTH = 65_536
const PENDING_CLIENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,512}$/u
const PERMANENT_TOKEN_ERRORS = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_reused',
  'refresh_token_invalidated',
])

/** 持久化在 MyDSH 私有凭据文件中的 ChatGPT 订阅授权记录。 */
export interface AccountGrant {
  kind: 'mydsh-siwc'
  clientId: string
  subject: string
  accountId: string
  scopes: string[]
  planNoticeAcknowledged?: boolean
  tokens?: {
    accessToken: string
    refreshToken: string
    idToken: string
    expiresAt: number
  }
}

/** 执行交互式浏览器授权所需的参数集合。 */
export interface InteractiveAuthorizationOptions {
  session: AuthorizationSession
  hostId: string
  previous: AccountGrant | undefined
  pendingClientId: string | undefined
  onPersistRegistration: (clientId: string) => Promise<void>
}

interface TokenExchangeOptions {
  body: URLSearchParams
  signal: AbortSignal
  clientId: string
  previous?: AccountGrant | undefined
  nonce?: string | undefined
}

function isSingleLineText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length < MAX_CREDENTIAL_TEXT_LENGTH &&
    !/[\r\n]/u.test(value)
  )
}

function deriveAccountId(clientId: string, subject: string): string {
  return createHash('sha256')
    .update(JSON.stringify([AUTH_ORIGIN, clientId, subject]))
    .digest('hex')
}

/**
 * 读取尚未完成令牌交换的待完成客户端注册 ID。
 * 待完成注册不含身份与令牌，绝不可用于模型调用。
 */
export function readPendingRegistration(record: CredentialRecord | undefined): string | undefined {
  const payload = record?.kind === 'grant' ? record.payload : undefined
  if (!isRecord(payload) || payload.kind !== 'mydsh-siwc-pending') return undefined
  if (
    typeof payload.clientId !== 'string' ||
    payload.clientId === 'dynamic_agent_client' ||
    !PENDING_CLIENT_ID_PATTERN.test(payload.clientId)
  ) {
    return undefined
  }
  return payload.clientId
}

/** 判断授权记录是否同时包含订阅直连与资源调用作用域。 */
export function hasPlanScopes(grant: AccountGrant): boolean {
  return grant.scopes.includes(DIRECT_SCOPE) && grant.scopes.includes(RESOURCE_INVOKE_SCOPE)
}

function parseGrantTokens(value: unknown): AccountGrant['tokens'] | 'invalid' {
  if (value === undefined) return undefined
  if (
    !isRecord(value) ||
    !isSingleLineText(value.accessToken) ||
    !isSingleLineText(value.refreshToken) ||
    !isSingleLineText(value.idToken) ||
    typeof value.expiresAt !== 'number' ||
    !Number.isFinite(value.expiresAt)
  ) {
    return 'invalid'
  }
  return {
    accessToken: value.accessToken,
    refreshToken: value.refreshToken,
    idToken: value.idToken,
    expiresAt: value.expiresAt,
  }
}

/**
 * 解析并校验本机存储的 SIWC 授权记录；若字段或账号摘要不匹配则视作无效返回 `undefined`。
 */
export function readStoredGrant(record: CredentialRecord | undefined): AccountGrant | undefined {
  const payload = record?.kind === 'grant' ? record.payload : undefined
  if (
    !isRecord(payload) ||
    payload.kind !== 'mydsh-siwc' ||
    !isSingleLineText(payload.clientId) ||
    payload.clientId === 'dynamic_agent_client' ||
    !isSingleLineText(payload.subject) ||
    payload.accountId !== deriveAccountId(payload.clientId, payload.subject) ||
    !Array.isArray(payload.scopes) ||
    !payload.scopes.every(isSingleLineText)
  ) {
    return undefined
  }
  const tokens = parseGrantTokens(payload.tokens)
  if (tokens === 'invalid') return undefined

  return {
    kind: 'mydsh-siwc',
    clientId: payload.clientId,
    subject: payload.subject,
    accountId: payload.accountId,
    scopes: [...payload.scopes],
    ...(payload.planNoticeAcknowledged === true ? { planNoticeAcknowledged: true } : {}),
    ...(tokens === undefined ? {} : { tokens }),
  }
}

/** 移除授权记录中的令牌字段，仅保留客户端注册与账号身份以便再次登录。 */
export function stripGrantTokens(grant: AccountGrant): AccountGrant {
  const { tokens: _removed, ...registration } = grant
  return registration
}

/**
 * 向固定 OpenAI 认证/目录端点发送受控 HTTPS 请求。
 * 禁用重定向并叠加 30 秒单次超时；失败时不泄露服务端原文或令牌。
 * @throws 取消时抛出 AbortError，网络失败时抛出 `NETWORK`。
 */
export async function fetchAuthEndpoint(
  url: string,
  signal: AbortSignal,
  init: RequestInit = {},
): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      headers: { ...REQUEST_HEADERS, ...init.headers },
    })
  } catch {
    signal.throwIfAborted()
    throw buildChatGPTError('ChatGPT 连接未完成，请检查网络后重试', 'NETWORK')
  }
}

/**
 * 按 1 MiB 字节上限逐块读取响应体并解析为普通 JSON 对象。
 * 无论成功还是失败都会取消底层读取并释放 reader 锁。
 * @throws 空响应、体积超限或非对象 JSON 时抛出 `INVALID_RESPONSE`。
 */
export async function readBoundedJson(response: Response): Promise<RecordValue> {
  if (!response.body) {
    throw new LlmError('ChatGPT 返回了空响应', 'INVALID_RESPONSE')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    for (;;) {
      // 按块顺序读取以实施精确字节预算，防止大响应耗尽内存。
      // oxlint-disable-next-line no-await-in-loop
      const step = await reader.read()
      if (step.done) break
      totalBytes += step.value.byteLength
      if (totalBytes > MAX_JSON_BYTES) {
        throw new LlmError('ChatGPT 响应超过大小限制', 'INVALID_RESPONSE')
      }
      chunks.push(step.value)
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (isRecord(parsed)) return parsed
  } catch (error) {
    if (error instanceof LlmError) throw error
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  throw new LlmError('ChatGPT 响应格式无效', 'INVALID_RESPONSE')
}

function validateAuthOriginUrl(value: unknown): string {
  if (!isSingleLineText(value)) {
    throw new LlmError('ChatGPT 身份验证地址无效', 'INVALID_RESPONSE')
  }
  const parsed = new URL(value)
  if (parsed.origin !== AUTH_ORIGIN || parsed.username || parsed.password || parsed.hash) {
    throw new LlmError('ChatGPT 身份验证站点不匹配', 'INVALID_RESPONSE')
  }
  return parsed.href
}

async function discoverOidcEndpoints(
  signal: AbortSignal,
): Promise<{ jwks: string; revoke: string }> {
  const response = await fetchAuthEndpoint(DISCOVERY_URL, signal)
  if (!response.ok) {
    await response.body?.cancel()
    throw buildChatGPTError('无法读取 ChatGPT 身份验证配置', 'NETWORK')
  }
  const document = await readBoundedJson(response)
  if (document.issuer !== AUTH_ORIGIN) {
    throw new LlmError('ChatGPT 身份签发方不匹配', 'INVALID_RESPONSE')
  }
  return {
    jwks: validateAuthOriginUrl(document.jwks_uri),
    revoke: validateAuthOriginUrl(document.revocation_endpoint),
  }
}

async function verifyIdTokenSubject(
  idToken: string,
  clientId: string,
  signal: AbortSignal,
  nonce?: string,
): Promise<string> {
  const endpoints = await discoverOidcEndpoints(signal)
  const response = await fetchAuthEndpoint(endpoints.jwks, signal)
  if (!response.ok) {
    await response.body?.cancel()
    throw buildChatGPTError('无法读取 ChatGPT 身份验证公钥', 'NETWORK')
  }
  const jwks = await readBoundedJson(response)
  if (!Array.isArray(jwks.keys)) {
    throw new LlmError('ChatGPT 身份验证公钥格式无效', 'INVALID_RESPONSE')
  }
  try {
    const { payload } = await jwtVerify(idToken, createLocalJWKSet({ keys: jwks.keys }), {
      issuer: AUTH_ORIGIN,
      audience: clientId,
      algorithms: ['RS256'],
      requiredClaims: ['sub', 'exp', 'iat'],
      clockTolerance: 5,
    })
    const mismatchAzp = payload.azp !== undefined && payload.azp !== clientId
    const mismatchNonce = nonce !== undefined && payload.nonce !== nonce
    if (!isSingleLineText(payload.sub) || mismatchAzp || mismatchNonce) {
      throw new Error('身份不匹配')
    }
    return payload.sub
  } catch {
    throw buildChatGPTError('ChatGPT 身份签名或授权上下文校验失败，请重新连接', 'AUTH_REQUIRED')
  }
}

function classifyTokenEndpointFailure(status: number, data: RecordValue): LlmError {
  let rawCode: unknown
  if (typeof data.error === 'string') {
    rawCode = data.error
  } else if (isRecord(data.error)) {
    rawCode = data.error.code
  }
  const isPermanent = status === 401 || PERMANENT_TOKEN_ERRORS.has(String(rawCode))
  if (isPermanent) {
    return buildChatGPTError('ChatGPT 授权已失效，请重新连接', 'AUTH_REQUIRED')
  }
  return buildChatGPTError(`ChatGPT 授权请求未完成（HTTP ${status}），请重试`, 'NETWORK')
}

function resolveScopesFromResponse(
  data: RecordValue,
  previous: AccountGrant | undefined,
  nonce: string | undefined,
): string[] {
  if (typeof data.scope === 'string') {
    return data.scope.split(/\s+/u).filter(Boolean)
  }
  if (nonce === undefined && previous) {
    return previous.scopes
  }
  throw buildChatGPTError('ChatGPT 未返回授权范围', 'AUTH_REQUIRED')
}

function attachValidatedTokens(
  grant: AccountGrant,
  data: RecordValue,
  idToken: string,
): AccountGrant {
  if (
    !isSingleLineText(data.access_token) ||
    !isSingleLineText(data.refresh_token) ||
    typeof data.token_type !== 'string' ||
    data.token_type.toLowerCase() !== 'bearer' ||
    typeof data.expires_in !== 'number' ||
    !Number.isFinite(data.expires_in) ||
    data.expires_in <= 0
  ) {
    throw buildChatGPTError('ChatGPT 订阅令牌响应不完整，请重新连接', 'AUTH_REQUIRED')
  }
  return {
    ...grant,
    tokens: {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      idToken,
      expiresAt: Date.now() + data.expires_in * 1000,
    },
  }
}

async function exchangeOAuthToken(options: TokenExchangeOptions): Promise<AccountGrant> {
  const { body, signal, clientId, previous, nonce } = options
  const response = await fetchAuthEndpoint(TOKEN_URL, signal, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  })
  const data = await readBoundedJson(response).catch(error => {
    if (response.ok) throw error
    return {} as RecordValue
  })
  if (!response.ok) {
    throw classifyTokenEndpointFailure(response.status, data)
  }

  const fallbackIdToken = nonce === undefined ? previous?.tokens?.idToken : undefined
  const idToken = data.id_token ?? fallbackIdToken
  if (!isSingleLineText(idToken)) {
    throw buildChatGPTError('ChatGPT 未返回身份令牌', 'AUTH_REQUIRED')
  }

  const reusePreviousSubject = data.id_token === undefined && nonce === undefined && previous
  const subject = reusePreviousSubject
    ? previous.subject
    : await verifyIdTokenSubject(idToken, clientId, signal, nonce)
  if (previous && (previous.subject !== subject || previous.clientId !== clientId)) {
    throw buildChatGPTError('返回的 ChatGPT 账号与所选注册不匹配', 'AUTH_REQUIRED')
  }

  const scopes = resolveScopesFromResponse(data, previous, nonce)
  const grant: AccountGrant = {
    kind: 'mydsh-siwc',
    clientId,
    subject,
    accountId: deriveAccountId(clientId, subject),
    scopes,
    ...(previous?.planNoticeAcknowledged === true ? { planNoticeAcknowledged: true } : {}),
  }

  // 仅获得身份权限时保留注册，不激活订阅模型调用或降级至其他计费方式。
  if (!hasPlanScopes(grant)) return grant
  return attachValidatedTokens(grant, data, idToken)
}

/**
 * 使用既有刷新令牌向 SIWC 令牌端点换取新的访问令牌与刷新令牌。
 * @throws 永久失效时抛出 `AUTH_REQUIRED`，临时故障抛出 `NETWORK`。
 */
export function refreshAccountGrant(
  previous: AccountGrant,
  signal: AbortSignal,
): Promise<AccountGrant> {
  if (!previous.tokens) {
    throw buildChatGPTError('请重新连接 ChatGPT 订阅', 'AUTH_REQUIRED')
  }
  return exchangeOAuthToken({
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: previous.clientId,
      refresh_token: previous.tokens.refreshToken,
      resource: RESOURCE,
    }),
    signal,
    clientId: previous.clientId,
    previous,
  })
}

/**
 * 向 OIDC 发现文档中的撤销端点提交刷新令牌撤销请求。
 * 遇到网络错误或 5xx 时最多重试一次；4xx 等明确拒绝立即抛出 `REVOCATION_FAILED`。
 */
export async function revokeAccountGrant(grant: AccountGrant, signal: AbortSignal): Promise<void> {
  if (!grant.tokens) return
  const endpoints = await discoverOidcEndpoints(signal)
  const formBody = new URLSearchParams({
    token: grant.tokens.refreshToken,
    token_type_hint: 'refresh_token',
    client_id: grant.clientId,
  }).toString()

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // 撤销接口幂等，顺序执行以控制有界重试间隔。
      // oxlint-disable-next-line no-await-in-loop
      const response = await fetchAuthEndpoint(endpoints.revoke, signal, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: formBody,
      })
      // oxlint-disable-next-line no-await-in-loop
      await response.body?.cancel()
      if (response.status === 200) return
      if (response.status < 500) {
        throw buildChatGPTError('尚未确认远端授权已撤销', 'REVOCATION_FAILED')
      }
    } catch (error) {
      const canRetry =
        !signal.aborted && attempt === 0 && error instanceof LlmError && error.code === 'NETWORK'
      if (!canRetry) throw error
    }
    if (attempt === 0) {
      // oxlint-disable-next-line no-await-in-loop
      await sleep(250, undefined, { signal })
    }
  }
  throw buildChatGPTError('尚未确认远端授权已撤销', 'NETWORK')
}

function buildAuthorizeUrl(params: {
  clientId: string | undefined
  hostId: string
  redirectUri: string
  state: string
  nonce: string
  codeChallenge: string
  needsConsentPrompt: boolean
}): string {
  const url = new URL(AUTHORIZE_URL)
  url.search = new URLSearchParams({
    client_id: params.clientId ?? 'dynamic_agent_client',
    ext_agent_host_id: params.hostId,
    ...(params.clientId ? {} : { agent_name_hint: 'MyDSH' }),
    response_type: 'code',
    redirect_uri: params.redirectUri,
    scope: REQUESTED_SCOPES,
    resource: RESOURCE,
    state: params.state,
    nonce: params.nonce,
    code_challenge_method: 'S256',
    code_challenge: params.codeChallenge,
    ...(params.needsConsentPrompt ? { prompt: 'consent' } : {}),
  }).toString()
  return url.href
}

/**
 * 执行完整的 SIWC PKCE 浏览器授权流程，返回经 JWKS 验签后的账号授权记录。
 * 首次动态注册得到的 `clientId` 会在令牌交换前通过 `onPersistRegistration` 持久化，确保失败后可复用。
 * @throws 授权超时抛出 `AUTH_TIMEOUT`，取消抛出 `ABORTED`，验签或交换失败抛出 `AUTH_REQUIRED` / `NETWORK`。
 */
export async function runInteractiveAuthorization(
  options: InteractiveAuthorizationOptions,
): Promise<AccountGrant> {
  const { session, hostId, previous, pendingClientId, onPersistRegistration } = options
  const deadline = AbortSignal.timeout(AUTHORIZE_TIMEOUT_MS)
  const signal = AbortSignal.any([session.signal, deadline])
  const state = randomBytes(32).toString('base64url')
  const nonce = randomBytes(32).toString('base64url')
  const verifier = randomBytes(64).toString('base64url')
  const codeChallenge = createHash('sha256').update(verifier).digest('base64url')
  const existingClientId = previous?.clientId ?? pendingClientId

  try {
    const callback = await receiveAuthorization({
      signal,
      expectedState: state,
      expectedClientId: existingClientId,
      onReady: redirectUri => {
        // 授权链接不携带 id_token_hint，可安全交由设置页拉起系统浏览器；回调后仍会核验身份。
        const authorizeUrl = buildAuthorizeUrl({
          clientId: existingClientId,
          hostId,
          redirectUri,
          state,
          nonce,
          codeChallenge,
          needsConsentPrompt: Boolean(previous && !hasPlanScopes(previous)),
        })
        session.notify({
          message: '请在系统浏览器中授权 MyDSH 使用 ChatGPT 订阅。',
          url: authorizeUrl,
        })
      },
    })

    // 首次动态签发的客户端 ID 先落盘为待完成注册，令牌交换失败后可继续复用同一注册。
    if (!existingClientId) {
      await onPersistRegistration(callback.clientId)
    }
    signal.throwIfAborted()

    return await exchangeOAuthToken({
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: callback.clientId,
        redirect_uri: callback.redirectUri,
        code: callback.code,
        code_verifier: verifier,
        resource: RESOURCE,
      }),
      signal,
      clientId: callback.clientId,
      previous,
      nonce,
    })
  } catch (error) {
    if (deadline.aborted && !session.signal.aborted) {
      throw buildChatGPTError('ChatGPT 授权已超时，请重新连接', 'AUTH_TIMEOUT')
    }
    if (signal.aborted || error instanceof LlmError) throw error
    throw buildChatGPTError('ChatGPT 授权未完成，请重新连接', 'AUTH_REQUIRED')
  }
}
