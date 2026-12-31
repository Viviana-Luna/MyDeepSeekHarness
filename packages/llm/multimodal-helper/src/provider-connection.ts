/**
 * 生图与参考图修图提供商连接解析与 HTTP 协议执行器：
 * 直接复用现有提供商设置（`llm-pi-ai` / 独立提供商行）与 `credentials.yaml` 密钥，绝不重复存储或记录明文密钥；
 * 支持 `gemini-native`（`generateContent` 多模态出图/改图）与 `openai-images`（`/images/generations` 与 `/images/edits`）。
 */
import { isIP } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { credentialRef, normalizeApiKey } from '@deepseek-ai/dsh-credentials'
import { redactErrorMessage } from '@deepseek-ai/dsh-llm'
import { sniffImageMagicMime } from './tools.ts'
import type { ImageGenerationProtocol } from './types.ts'

/** 供测试注入的最小 `fetch` 函数签名。 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** 解析后的单次生图/修图远端连接参数（仅在本次调用栈内存短暂持有，不持久化）。 */
export interface ResolvedImageProviderConnection {
  readonly baseUrl: string
  readonly apiKey?: string | undefined
  readonly headers: Readonly<Record<string, string>>
}

/** 参与参考图修图的已解码图片载荷。 */
export interface ReferenceImageBytes {
  readonly name: string
  readonly mediaType: ImageMediaType
  readonly data: Uint8Array
}

/** 远端生图接口返回的原始图片字节与可选说明。 */
export interface RawGeneratedImage {
  readonly data: Uint8Array
  readonly mediaType: ImageMediaType
  readonly caption?: string | undefined
}

const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'
const DEFAULT_IMAGE_TIMEOUT_MS = 120_000
const MAX_JSON_RESPONSE_BYTES = 32 * 1024 * 1024
const MAX_DOWNLOADED_IMAGE_BYTES = 24 * 1024 * 1024
const MAX_ERROR_BODY_BYTES = 8 * 1024

const ASPECT_RATIO_TO_OPENAI_SIZE: Readonly<Record<string, string>> = {
  '1:1': '1024x1024',
  '16:9': '1536x1024',
  '3:2': '1536x1024',
  '4:3': '1536x1024',
  '9:16': '1024x1536',
  '2:3': '1024x1536',
  '3:4': '1024x1536',
}

// 独立工作区包无法直接导入 src/shared/validation.ts，因此保留最小对象守卫。
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readPath(root: unknown, path: readonly string[]): unknown {
  let cursor = root
  for (const segment of path) {
    if (!isPlainRecord(cursor) || !Object.hasOwn(cursor, segment)) return undefined
    cursor = cursor[segment]
  }
  return cursor
}

function hasHeaderControlChar(value: string): boolean {
  return value.includes('\r') || value.includes('\n') || value.includes('\0')
}

function sanitizeHeaders(raw: unknown): Record<string, string> {
  if (!isPlainRecord(raw)) return {}
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    const cleanKey = key.trim()
    if (
      typeof value === 'string' &&
      cleanKey.length > 0 &&
      !hasHeaderControlChar(cleanKey) &&
      !hasHeaderControlChar(value)
    ) {
      result[cleanKey] = value
    }
  }
  return result
}

function validateHttpBaseUrl(rawUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('生图提供商的 API 地址格式无效')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('生图提供商的 API 地址仅支持 http:// 或 https:// 协议')
  }
  if (parsed.username || parsed.password) {
    throw new Error('生图提供商的 API 地址不允许内嵌凭据')
  }
  return parsed.toString().replace(/\/+$/u, '')
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/gu, '').toLowerCase()
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true
  }
  const ipKind = isIP(host)
  if (ipKind === 4) {
    const parts = host.split('.').map(Number)
    const [a, b] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true
    return false
  }
  if (ipKind === 6) {
    if (host === '::' || host === '::1') return true
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) return true
    if (host.startsWith('::ffff:')) {
      return isPrivateOrLocalHostname(host.slice('::ffff:'.length))
    }
  }
  return false
}

function assertSafeDownloadImageUrl(rawUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('生图接口返回的图片下载地址格式无效')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('生图接口返回的图片地址协议不受支持')
  }
  if (parsed.username || parsed.password) {
    throw new Error('生图接口返回的图片地址包含非法凭据段')
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error('出于安全限制，拒绝从本机或内网地址下载生成图片')
  }
  return parsed.toString()
}

async function resolveSingleProviderKey(
  ctx: Context,
  rawRef: string,
): Promise<{ readonly found: boolean; readonly value?: string }> {
  if (!rawRef || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(rawRef)) return { found: false }
  const credentials = ctx.get('credentials')
  let rawValue: string | undefined
  if (credentials !== undefined) {
    rawValue = (await credentials.resolve(credentialRef(rawRef)))?.value
  } else {
    rawValue = process.env[rawRef]
  }
  if (!rawValue) return { found: false }
  const checked = normalizeApiKey(rawValue)
  if (!checked.ok) {
    throw new Error(`凭据「${rawRef}」格式无效，请在「设置 → 模型」重新填写 API 密钥`)
  }
  return { found: true, value: checked.value }
}

async function resolveProviderKey(
  ctx: Context,
  refs: readonly string[],
): Promise<string | undefined> {
  for (const rawRef of refs) {
    // oxlint-disable-next-line no-await-in-loop -- 按优先顺序探测首个已配置凭据。
    const resolved = await resolveSingleProviderKey(ctx, rawRef)
    if (resolved.found && resolved.value) return resolved.value
  }
  return undefined
}

function readConfigurableDefaultBaseUrl(configurable: unknown): string {
  if (!isPlainRecord(configurable)) return ''
  if (typeof configurable.defaultBaseURL === 'string' && configurable.defaultBaseURL.trim()) {
    return configurable.defaultBaseURL.trim()
  }
  if (typeof configurable.baseURL === 'string' && configurable.baseURL.trim()) {
    return configurable.baseURL.trim()
  }
  return ''
}

/**
 * 从现有 `llm` 可配置提供商目录、`settings` 与 `credentials` 解析生图提供商连接参数。
 * 复用用户已填好的端点、自定义头与 `credentials.yaml` 密钥，绝不跨提供商泄漏无关环境密钥。
 */
export async function resolveImageProviderConnection(
  ctx: Context,
  providerId: string,
  protocol: ImageGenerationProtocol,
): Promise<ResolvedImageProviderConnection> {
  const configurable = ctx.llm
    .listConfigurableProviders()
    .find(item => item.provider === providerId)
  const settings = ctx.get('settings') as
    | { describe(options?: { redactSecrets?: boolean }): readonly { ns: string; value: unknown }[] }
    | undefined
  let profile: Record<string, unknown> | undefined
  if (configurable && settings) {
    const ns = settings
      .describe({ redactSecrets: true })
      .find(item => item.ns === configurable.settingsNs)
    const rawProfile = readPath(ns?.value, configurable.settingsPath)
    if (isPlainRecord(rawProfile)) profile = rawProfile
  }
  const configuredUrl = typeof profile?.baseURL === 'string' ? profile.baseURL.trim() : ''
  const rawDefaultUrl = readConfigurableDefaultBaseUrl(configurable)
  const fallbackDefaultUrl =
    protocol === 'gemini-native' ? DEFAULT_GEMINI_BASE_URL : DEFAULT_OPENAI_BASE_URL
  const baseUrl = validateHttpBaseUrl(configuredUrl || rawDefaultUrl || fallbackDefaultUrl)

  const explicitApiKeyEnv = typeof profile?.apiKeyEnv === 'string' ? profile.apiKeyEnv.trim() : ''
  let apiKey: string | undefined
  if (explicitApiKeyEnv.length > 0) {
    const resolved = await resolveSingleProviderKey(ctx, explicitApiKeyEnv)
    if (!resolved.found || !resolved.value) {
      throw new Error(
        `提供商「${providerId}」显式指定的凭据「${explicitApiKeyEnv}」尚未配置，请先在「设置 → 模型」填写密钥`,
      )
    }
    apiKey = resolved.value
  } else {
    const candidateRefs: string[] = []
    if (configurable?.nativeAuth?.env) {
      for (const envName of configurable.nativeAuth.env) candidateRefs.push(envName)
    }
    // 仅对官方 google / openai 提供商按约定回退默认环境变量，严禁把官方密钥发给自定义第三方端点。
    if (candidateRefs.length === 0) {
      if (providerId === 'google' && protocol === 'gemini-native') {
        candidateRefs.push('GEMINI_API_KEY')
      } else if (providerId === 'openai' && protocol === 'openai-images') {
        candidateRefs.push('OPENAI_API_KEY')
      }
    }
    apiKey = await resolveProviderKey(ctx, candidateRefs)
  }
  const headers = sanitizeHeaders(profile?.headers)
  return { baseUrl, ...(apiKey ? { apiKey } : {}), headers }
}

function collectSecrets(connection: ResolvedImageProviderConnection): string[] {
  const secrets: string[] = []
  if (connection.apiKey) secrets.push(connection.apiKey)
  for (const [key, value] of Object.entries(connection.headers)) {
    if (/(?:key|token|auth|secret|cookie|pass)/iu.test(key) && value) {
      secrets.push(value)
    }
  }
  return secrets
}

function normalizeImageMime(raw: unknown): ImageMediaType {
  const lowered = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (lowered === 'image/jpeg' || lowered === 'image/jpg') return 'image/jpeg'
  if (lowered === 'image/webp') return 'image/webp'
  if (lowered === 'image/gif') return 'image/gif'
  return 'image/png'
}

function extensionForMime(mediaType: ImageMediaType): string {
  if (mediaType === 'image/jpeg') return 'jpg'
  if (mediaType === 'image/webp') return 'webp'
  if (mediaType === 'image/gif') return 'gif'
  return 'png'
}

function createTimeoutSignal(signal?: AbortSignal): {
  readonly combined: AbortSignal
  readonly cleanup: () => void
} {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error('生图请求超时')),
    DEFAULT_IMAGE_TIMEOUT_MS,
  )
  const onAbort = () => controller.abort(signal?.reason)
  if (signal?.aborted) controller.abort(signal.reason)
  else signal?.addEventListener('abort', onAbort, { once: true })
  return {
    combined: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    },
  }
}

async function readResponseBytesBounded(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declaredLen = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new Error('远端生图响应体积超过安全上限')
  }
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.byteLength > maxBytes) throw new Error('远端生图响应体积超过安全上限')
    return buffer
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      // oxlint-disable-next-line no-await-in-loop -- 流式累加响应体以便在超限时立即中止读取。
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('远端生图响应体积超过安全上限')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

async function readRedactedErrorDetail(
  response: Response,
  secrets: readonly string[],
): Promise<string> {
  try {
    const bytes = await readResponseBytesBounded(response, MAX_ERROR_BODY_BYTES)
    const text = new TextDecoder().decode(bytes).slice(0, 300)
    return redactErrorMessage(text, secrets)
  } catch {
    return ''
  }
}

function readInlinePart(part: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isPlainRecord(part.inlineData)) return part.inlineData
  if (isPlainRecord(part.inline_data)) return part.inline_data
  return undefined
}

function extractGeminiGeneratedImage(payload: unknown): RawGeneratedImage {
  if (!isPlainRecord(payload) || !Array.isArray(payload.candidates)) {
    throw new Error('Gemini 生图接口未返回有效候选内容')
  }
  const texts: string[] = []
  for (const candidate of payload.candidates) {
    if (!isPlainRecord(candidate) || !isPlainRecord(candidate.content)) continue
    const parts = Array.isArray(candidate.content.parts) ? candidate.content.parts : []
    let foundImage: { data: Uint8Array; mediaType: ImageMediaType } | undefined
    for (const part of parts) {
      if (!isPlainRecord(part)) continue
      if (typeof part.text === 'string' && part.text.trim()) texts.push(part.text.trim())
      const inline = readInlinePart(part)
      if (!inline || typeof inline.data !== 'string' || !inline.data) continue
      const mime = inline.mimeType ?? inline.mime_type
      const data = new Uint8Array(Buffer.from(inline.data, 'base64'))
      foundImage = {
        data,
        mediaType: sniffImageMagicMime(data) ?? normalizeImageMime(mime),
      }
    }
    if (foundImage) {
      return {
        ...foundImage,
        ...(texts.length > 0 ? { caption: texts.join('\n') } : {}),
      }
    }
  }
  const hint = texts.length > 0 ? `（模型回复：${texts.join(' ').slice(0, 200)}）` : ''
  throw new Error(`Gemini 生图响应中未包含图片数据${hint}`)
}

async function callGeminiNativeImage(input: {
  readonly connection: ResolvedImageProviderConnection
  readonly model: string
  readonly prompt: string
  readonly references: readonly ReferenceImageBytes[]
  readonly aspectRatio?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly fetchImpl: FetchLike
}): Promise<RawGeneratedImage> {
  const { connection, model, prompt, references, aspectRatio, signal, fetchImpl } = input
  const headers = new Headers(connection.headers)
  if (!connection.apiKey && !headers.has('x-goog-api-key') && !headers.has('authorization')) {
    throw new Error('缺少 Gemini 生图模型 API 密钥，请先在「设置 → 模型」对应提供商中配置密钥')
  }
  headers.set('content-type', 'application/json')
  if (connection.apiKey && !headers.has('x-goog-api-key') && !headers.has('authorization')) {
    headers.set('x-goog-api-key', connection.apiKey)
  }
  const normalizedModel = model.replace(/^models\//u, '')
  const url = `${connection.baseUrl}/models/${encodeURIComponent(normalizedModel)}:generateContent`
  const parts: Record<string, unknown>[] = references.map(ref => ({
    inlineData: {
      mimeType: ref.mediaType,
      data: Buffer.from(ref.data).toString('base64'),
    },
  }))
  parts.push({ text: prompt })
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['IMAGE', 'TEXT'],
      ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
    },
  }
  const secrets = collectSecrets(connection)
  const { combined, cleanup } = createTimeoutSignal(signal)
  try {
    let response: Response
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: Object.fromEntries(headers.entries()),
        body: JSON.stringify(body),
        signal: combined,
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new Error(`Gemini 生图网络请求失败：${redactErrorMessage(msg, secrets)}`, {
        cause: error,
      })
    }
    if (!response.ok) {
      const detail = await readRedactedErrorDetail(response, secrets)
      throw new Error(
        `Gemini 生图请求失败（HTTP ${String(response.status)}）：${detail || response.statusText}`,
      )
    }
    const rawBytes = await readResponseBytesBounded(response, MAX_JSON_RESPONSE_BYTES)
    return extractGeminiGeneratedImage(JSON.parse(new TextDecoder().decode(rawBytes)) as unknown)
  } finally {
    cleanup()
  }
}

async function decodeOpenAiImageEntry(
  entry: Record<string, unknown>,
  fetchImpl: FetchLike,
  signal: AbortSignal,
): Promise<RawGeneratedImage> {
  const caption = typeof entry.revised_prompt === 'string' ? entry.revised_prompt : undefined
  if (typeof entry.b64_json === 'string' && entry.b64_json.length > 0) {
    const data = new Uint8Array(Buffer.from(entry.b64_json, 'base64'))
    return {
      data,
      mediaType: sniffImageMagicMime(data) ?? 'image/png',
      ...(caption ? { caption } : {}),
    }
  }
  if (typeof entry.url === 'string' && entry.url.trim().length > 0) {
    const safeUrl = assertSafeDownloadImageUrl(entry.url.trim())
    const fetched = await fetchImpl(safeUrl, { signal, redirect: 'manual' })
    if (fetched.status >= 300 && fetched.status < 400) {
      throw new Error('拒绝跟随生图图片下载地址的跨站重定向')
    }
    if (!fetched.ok) throw new Error(`下载生成的图片失败（HTTP ${String(fetched.status)}）`)
    const bytes = await readResponseBytesBounded(fetched, MAX_DOWNLOADED_IMAGE_BYTES)
    const contentType = fetched.headers.get('content-type')?.split(';')[0]
    return {
      data: bytes,
      mediaType: sniffImageMagicMime(bytes) ?? normalizeImageMime(contentType),
      ...(caption ? { caption } : {}),
    }
  }
  throw new Error('OpenAI 兼容生图接口未返回 b64_json 或图片 URL')
}

function buildOpenAiEditFormData(input: {
  readonly model: string
  readonly prompt: string
  readonly isGptImageModel: boolean
  readonly size: string | undefined
  readonly references: readonly ReferenceImageBytes[]
}): FormData {
  const form = new FormData()
  form.append('model', input.model)
  form.append('prompt', input.prompt)
  if (!input.isGptImageModel) form.append('response_format', 'b64_json')
  if (input.size) form.append('size', input.size)
  for (const [index, ref] of input.references.entries()) {
    const ext = extensionForMime(ref.mediaType)
    const fileName = ref.name || `reference-${String(index + 1)}.${ext}`
    const fieldName = input.references.length > 1 ? 'image[]' : 'image'
    form.append(fieldName, new Blob([Buffer.from(ref.data)], { type: ref.mediaType }), fileName)
  }
  return form
}

async function callOpenAiCompatibleImage(input: {
  readonly connection: ResolvedImageProviderConnection
  readonly model: string
  readonly prompt: string
  readonly references: readonly ReferenceImageBytes[]
  readonly aspectRatio?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly fetchImpl: FetchLike
}): Promise<RawGeneratedImage> {
  const { connection, model, prompt, references, aspectRatio, signal, fetchImpl } = input
  const headers = new Headers(connection.headers)
  if (!connection.apiKey && !headers.has('authorization')) {
    throw new Error('缺少 OpenAI 兼容生图模型 API 密钥，请先在「设置 → 模型」对应提供商中配置密钥')
  }
  if (connection.apiKey && !headers.has('authorization')) {
    headers.set('authorization', `Bearer ${connection.apiKey}`)
  }
  const size = aspectRatio ? ASPECT_RATIO_TO_OPENAI_SIZE[aspectRatio.trim()] : undefined
  const isGptImageModel = /^gpt-image/iu.test(model.trim())
  const secrets = collectSecrets(connection)
  const { combined, cleanup } = createTimeoutSignal(signal)
  try {
    let response: Response
    try {
      if (references.length === 0) {
        headers.set('content-type', 'application/json')
        response = await fetchImpl(`${connection.baseUrl}/images/generations`, {
          method: 'POST',
          headers: Object.fromEntries(headers.entries()),
          body: JSON.stringify({
            model,
            prompt,
            ...(!isGptImageModel ? { response_format: 'b64_json' } : {}),
            ...(size ? { size } : {}),
          }),
          signal: combined,
        })
      } else {
        headers.delete('content-type')
        const form = buildOpenAiEditFormData({
          model,
          prompt,
          isGptImageModel,
          size,
          references,
        })
        response = await fetchImpl(`${connection.baseUrl}/images/edits`, {
          method: 'POST',
          headers: Object.fromEntries(headers.entries()),
          body: form,
          signal: combined,
        })
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new Error(`OpenAI 生图网络请求失败：${redactErrorMessage(msg, secrets)}`, {
        cause: error,
      })
    }
    if (!response.ok) {
      const detail = await readRedactedErrorDetail(response, secrets)
      throw new Error(
        `OpenAI 生图请求失败（HTTP ${String(response.status)}）：${detail || response.statusText}`,
      )
    }
    const rawBytes = await readResponseBytesBounded(response, MAX_JSON_RESPONSE_BYTES)
    const payload = JSON.parse(new TextDecoder().decode(rawBytes)) as unknown
    const first =
      isPlainRecord(payload) && Array.isArray(payload.data) ? payload.data[0] : undefined
    if (!isPlainRecord(first)) throw new Error('OpenAI 兼容生图响应缺少 data 项')
    return await decodeOpenAiImageEntry(first, fetchImpl, combined)
  } finally {
    cleanup()
  }
}

/** 按指定协议调用远端生图或参考图修图接口，返回原始图像字节。 */
export async function invokeRemoteImageGeneration(input: {
  readonly protocol: ImageGenerationProtocol
  readonly connection: ResolvedImageProviderConnection
  readonly model: string
  readonly prompt: string
  readonly references: readonly ReferenceImageBytes[]
  readonly aspectRatio?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly fetchImpl?: FetchLike | undefined
}): Promise<RawGeneratedImage> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch
  if (input.protocol === 'gemini-native') {
    return callGeminiNativeImage({ ...input, fetchImpl })
  }
  return callOpenAiCompatibleImage({ ...input, fetchImpl })
}
