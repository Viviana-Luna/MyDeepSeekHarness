/**
 * ChatGPT 订阅 LLM 适配器：封装模型能力校验、图片附件准备、zstd 请求压缩、401 单次刷新重试与 SSE 流式输出。
 * 运行在后台 Runtime 进程；追踪所有活跃请求的 AbortController，`cancelRequests()` 或 `dispose()` 时全部中止并释放定时器。
 */
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { constants, zstdCompress } from 'node:zlib'
import {
  attributionHeaders,
  errorChain,
  LlmAdapter,
  LlmError,
  redactErrorMessage,
  ReasoningEffortId,
  resolveRetryPolicy,
} from '@deepseek-ai/dsh-llm'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {
  GenerateOptions,
  ImageAttachmentAccessResolver,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  MAX_RESPONSE_BYTES,
  PROVIDER,
  RESPONSE_URL,
  buildChatGPTError,
  classifyResponseError,
} from './protocol.ts'
import type { ChatGPTCredential, ChatGPTModel, RecordValue } from './protocol.ts'
import { buildRequestPayload, sliceFromLatestCompaction } from './replay.ts'
import type { RequestImages } from './replay.ts'
import { readBoundedJson } from './auth.ts'
import { responseChunks } from './responses.ts'

const { version } = createRequire(import.meta.url)('../package.json') as { version: string }
const compressZstd = promisify(zstdCompress)

const IDLE_TIMEOUT_MS = 300_000
const ZSTD_COMPRESSION_LEVEL = 3
const MAX_REASONING_EFFORT_LENGTH = 160
const TRANSIENT_ERROR_CODES = new Set([
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
])
const RETRYABLE_FAILURE_CODES = [
  'SERVER',
  'TRANSPORT',
  'NETWORK',
  'STREAM_CLOSED',
  'TIMEOUT',
  'server_is_overloaded',
  'server_error',
  'internal_error',
  'subscription_sharing_usage_unavailable',
  'subscription_sharing_user_unavailable',
]

type RequestPhase = 'prepare' | 'headers' | 'stream'

/** 构造 `ChatGPTAdapter` 时由账号服务或测试夹具注入的依赖与回调。 */
export interface ChatGPTAdapterOptions {
  /** 返回当前账号已加载的模型能力快照。 */
  models: () => readonly ChatGPTModel[]
  /** 读取或串行刷新订阅访问令牌；传入 `rejected` 表示该令牌刚刚收到 401。 */
  credential: (
    signal: AbortSignal,
    rejected?: ChatGPTCredential,
  ) => Promise<ChatGPTCredential | undefined>
  /** 可选受控 `fetch` 实现，用于隔离测试注入合成响应，不开放自定义端点。 */
  fetch?: typeof fetch
  /** 可选附件仓储，用于在发送前复核并读取持久图片字节。 */
  attachments?: () => AttachmentStore | undefined
  /** 可选图片工作区访问路径解析器。 */
  imageAccess?: ImageAttachmentAccessResolver
  /** 账号或模型切换导致旧密文降级回放时触发的通知回调。 */
  onReplayDegrade?: () => void
  /** 401 刷新重试仍失败时通知账号服务刷新状态。 */
  onAuthFailure?: () => void
  /** 由独立压缩插件提供的每会话原生压缩阈值（仅对普通会话请求生效）。 */
  compactionThreshold?: (options: GenerateOptions, model: ChatGPTModel) => number | undefined
}

function isTransientNetworkError(error: unknown): boolean {
  let cursor: unknown = error
  for (let depth = 0; cursor instanceof Error && depth < 4; depth += 1) {
    const code = (cursor as NodeJS.ErrnoException).code
    if (code && TRANSIENT_ERROR_CODES.has(code)) return true
    cursor = cursor.cause
  }
  return false
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (headerValue === null) return undefined
  const delayMs = /^\d+(?:\.\d+)?$/u.test(headerValue)
    ? Number(headerValue) * 1000
    : Date.parse(headerValue) - Date.now()
  if (!Number.isFinite(delayMs) || delayMs <= 0) return undefined
  return Math.ceil(delayMs)
}

function validateModelSnapshot(model: ChatGPTModel): ChatGPTModel {
  const hasBadEfforts =
    !Array.isArray(model.reasoningEfforts) ||
    model.reasoningEfforts.some(
      level =>
        typeof level !== 'string' ||
        level.length === 0 ||
        level.length > MAX_REASONING_EFFORT_LENGTH,
    ) ||
    new Set(model.reasoningEfforts).size !== model.reasoningEfforts.length

  const hasBadModalities =
    model.inputModalities !== undefined &&
    (!Array.isArray(model.inputModalities) ||
      !model.inputModalities.includes('text') ||
      model.inputModalities.some(value => value !== 'text' && value !== 'image'))

  if (
    !model.id ||
    !model.name ||
    !Number.isSafeInteger(model.contextWindow) ||
    model.contextWindow <= 0 ||
    hasBadEfforts ||
    hasBadModalities
  ) {
    throw new LlmError('ChatGPT 模型能力无效', 'INVALID_CONFIG')
  }
  return {
    ...model,
    reasoningEfforts: [...model.reasoningEfforts],
    inputModalities: [...(model.inputModalities ?? ['text'])],
  }
}

function validateCredentialFormat(credential: ChatGPTCredential): void {
  const isAccountValid =
    typeof credential.accountId === 'string' &&
    credential.accountId.length > 0 &&
    !/[\r\n]/u.test(credential.accountId)
  const isTokenValid =
    typeof credential.accessToken === 'string' &&
    credential.accessToken.length > 0 &&
    !/[\r\n]/u.test(credential.accessToken)
  if (!isAccountValid || !isTokenValid) {
    throw new LlmError('ChatGPT 授权记录无效，请重新连接', 'INVALID_CREDENTIAL')
  }
}

function collectPendingImages(options: GenerateOptions, model: ChatGPTModel): ImageAttachmentRef[] {
  const refs: ImageAttachmentRef[] = []
  for (const message of options.messages) {
    const startCount = refs.length
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) {
        refs.push(block.attachment)
      }
    }
    if (refs.length !== startCount && message.role !== 'user' && message.role !== 'tool') {
      throw new LlmError('ChatGPT 图片只能出现在用户消息或工具返回中', 'UNSUPPORTED_CONTENT')
    }
  }
  if (refs.length > 0 && !model.inputModalities?.includes('image')) {
    throw new LlmError('当前 ChatGPT 模型未声明图片输入能力', 'UNSUPPORTED_CONTENT')
  }
  // 按每次线上出现累计 Base64 字节，避免历史多次引用同一图片绕过单次请求体积上限。
  const encodedBytes = refs.reduce((sum, ref) => sum + 4 * Math.ceil(ref.bytes / 3), 0)
  if (!Number.isSafeInteger(encodedBytes) || encodedBytes > MAX_RESPONSE_BYTES) {
    throw buildChatGPTError('图片总量超过单次请求限制，请缩小图片或压缩历史', 'REQUEST_TOO_LARGE')
  }
  return refs
}

function hasMatchingImageMetadata(left: ImageAttachmentRef, right: ImageAttachmentRef): boolean {
  return (
    left.bytes === right.bytes &&
    left.width === right.width &&
    left.height === right.height &&
    left.mediaType === right.mediaType
  )
}

async function loadVerifiedImages(params: {
  options: GenerateOptions
  model: ChatGPTModel
  store: AttachmentStore | undefined
  imageAccess: ImageAttachmentAccessResolver | undefined
  signal: AbortSignal
}): Promise<RequestImages> {
  const { options, model, store, imageAccess, signal } = params
  const refs = collectPendingImages(options, model)
  if (refs.length > 0 && !store) {
    throw buildChatGPTError('图片附件服务不可用', 'INVALID_ATTACHMENT')
  }

  const verifiedRefs = new Map<string, ImageAttachmentRef>()
  const urls = new Map<string, string>()

  for (const ref of refs) {
    signal.throwIfAborted()
    const existing = verifiedRefs.get(ref.attachmentId)
    if (existing) {
      if (!hasMatchingImageMetadata(existing, ref)) {
        throw buildChatGPTError('同一图片的附件元数据不一致，请重新添加图片', 'INVALID_ATTACHMENT')
      }
      continue
    }
    try {
      // 顺序经附件仓储复核摘要并解码，保持单次请求峰值内存有界。
      // oxlint-disable-next-line no-await-in-loop
      const image = await store!.readImage(ref, signal)
      signal.throwIfAborted()
      verifiedRefs.set(ref.attachmentId, image.ref)
      const base64 = Buffer.from(image.data).toString('base64')
      urls.set(ref.attachmentId, `data:${image.ref.mediaType};base64,${base64}`)
    } catch {
      signal.throwIfAborted()
      throw buildChatGPTError('图片附件缺失或校验失败，请重新添加图片', 'INVALID_ATTACHMENT')
    }
  }

  return {
    urls,
    ...(imageAccess === undefined ? {} : { access: imageAccess }),
  }
}

function describeFailureStage(phase: RequestPhase): string {
  if (phase === 'stream') return '接收响应中断'
  if (phase === 'headers') return '发送请求或等待响应失败'
  return '准备请求失败'
}

function translateStreamError(params: {
  error: unknown
  signal: AbortSignal
  controller: AbortController
  nativeCompaction: boolean
  phase: RequestPhase
  requestTokens: readonly string[]
}): LlmError {
  const { error, signal, controller, nativeCompaction, phase, requestTokens } = params
  if (signal.aborted) {
    if (controller.signal.reason instanceof LlmError) return controller.signal.reason
    return new LlmError('ChatGPT 请求已取消', 'ABORTED')
  }
  if (error instanceof LlmError) {
    const redacted = redactErrorMessage(errorChain(error), requestTokens)
    if (nativeCompaction && error.code === 'CONTEXT_WINDOW_EXCEEDED') {
      return buildChatGPTError(
        `服务端在原生压缩完成前拒绝了超长输入，已停止请求。原会话和工具结果已保留；请新建会话并明确携带必要上下文，当前订阅不支持独立的手动压缩\n${redacted}`,
        'NATIVE_COMPACTION_CONTEXT_EXCEEDED',
        error.failure,
      )
    }
    return buildChatGPTError(redacted, error.code, error.failure)
  }
  const code = phase !== 'prepare' && isTransientNetworkError(error) ? 'NETWORK' : 'REQUEST_FAILED'
  const redacted = redactErrorMessage(errorChain(error), requestTokens)
  return buildChatGPTError(`ChatGPT ${describeFailureStage(phase)}：${redacted}`, code)
}

/**
 * 面向 MyDSH `LlmRuntime` 的 ChatGPT 订阅模型适配器。
 * 持有全部进行中请求的取消控制器，卸载或切换账号时须调用 `dispose()` / `cancelRequests()` 清理。
 */
export class ChatGPTAdapter extends LlmAdapter {
  private readonly activeControllers = new Set<AbortController>()
  private disposed = false

  constructor(private readonly options: ChatGPTAdapterOptions) {
    super()
  }

  override providerInfo() {
    return { id: PROVIDER, name: 'ChatGPT 订阅' }
  }

  override providerRetryPolicy() {
    // 只自动重试明确的临时服务/传输错误；限额、资格与权限错误直接返还给用户处理。
    return resolveRetryPolicy(
      {
        mode: 'normal',
        maxRetries: 5,
        retryableCodes: RETRYABLE_FAILURE_CODES,
        backoff: { initialDelayMs: 1000, maxDelayMs: 30_000 },
      },
      'chatgpt-subscription.retryPolicy',
    )
  }

  override async listModels() {
    return this.options.models().map(model => ({
      provider: PROVIDER,
      id: model.id,
      name: model.name,
      inputModalities: model.inputModalities ?? (['text'] as const),
    }))
  }

  override async resolveModel(provider: string, id: string): Promise<LlmResolvedModelInfo> {
    return this.toResolvedModelInfo(this.lookupModel(provider, id))
  }

  override async prepareCall(provider: string, id: string): Promise<PreparedAdapterCall> {
    const model = this.lookupModel(provider, id)
    return {
      model: this.toResolvedModelInfo(model),
      stream: options => this.executeStream(options, model),
    }
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.executeStream(options, this.lookupModel(options.provider, options.model))
  }

  /** 标记适配器已停止并中止全部在途请求。 */
  dispose(): void {
    this.disposed = true
    this.cancelRequests()
  }

  /** 立即中止当前适配器发起的所有未完成请求。 */
  cancelRequests(): void {
    for (const controller of this.activeControllers) {
      controller.abort()
    }
    this.activeControllers.clear()
  }

  private lookupModel(provider: string, id: string): ChatGPTModel {
    if (this.disposed) {
      throw buildChatGPTError('ChatGPT 提供商已停止', 'DISPOSED')
    }
    if (provider !== PROVIDER) {
      throw new LlmError('ChatGPT 提供方路由不匹配', 'NO_ADAPTER')
    }
    const found = this.options.models().find(item => item.id === id)
    if (!found) {
      throw new LlmError('ChatGPT 模型能力尚未加载', 'UNKNOWN_MODEL')
    }
    return validateModelSnapshot(found)
  }

  private toResolvedModelInfo(model: ChatGPTModel): LlmResolvedModelInfo {
    const efforts = model.reasoningEfforts.map(effort => ({
      id: ReasoningEffortId(effort),
      name: effort === 'none' ? '关闭推理' : effort,
    }))
    return {
      provider: PROVIDER,
      id: model.id,
      name: model.name,
      inputModalities: [...(model.inputModalities ?? ['text'])],
      context: { contextWindow: model.contextWindow },
      ...(efforts.length === 0 ? {} : { reasoning: { efforts } }),
    }
  }

  private async prepareCompressedRequest(params: {
    options: GenerateOptions
    model: ChatGPTModel
    accountId: string
    signal: AbortSignal
  }): Promise<{ body: Uint8Array<ArrayBuffer>; payload: RecordValue; nativeCompaction: boolean }> {
    const { options, model, accountId, signal } = params
    const slicedOptions: GenerateOptions = {
      ...options,
      messages: sliceFromLatestCompaction(options.messages, model.id, accountId),
    }
    const images = await loadVerifiedImages({
      options: slicedOptions,
      model,
      store: this.options.attachments?.(),
      imageAccess: this.options.imageAccess,
      signal,
    })
    signal.throwIfAborted()

    let degraded = false
    const payload = buildRequestPayload({
      options: slicedOptions,
      model,
      accountId,
      onReplayDegrade: () => {
        degraded = true
      },
      images,
    })

    let nativeCompaction = false
    const threshold =
      options.purpose === undefined ? this.options.compactionThreshold?.(options, model) : undefined
    if (threshold !== undefined) {
      if (!Number.isSafeInteger(threshold) || threshold <= 0 || threshold >= model.contextWindow) {
        throw new LlmError('ChatGPT 原生压缩阈值无效', 'INVALID_CONFIG')
      }
      payload.context_management = [{ type: 'compaction', compact_threshold: threshold }]
      nativeCompaction = true
    }

    const serialized = JSON.stringify(payload)
    if (degraded) this.options.onReplayDegrade?.()
    if (Buffer.byteLength(serialized) > MAX_RESPONSE_BYTES) {
      throw buildChatGPTError('ChatGPT 请求超过大小限制', 'REQUEST_TOO_LARGE')
    }
    // 先核对原始 JSON 上限再压缩，401 刷新重试复用同一份压缩字节。
    const compressed = await compressZstd(serialized, {
      params: { [constants.ZSTD_c_compressionLevel]: ZSTD_COMPRESSION_LEVEL },
    })
    signal.throwIfAborted()
    return { body: new Uint8Array(compressed), payload, nativeCompaction }
  }

  private async postResponsesStream(params: {
    body: Uint8Array<ArrayBuffer>
    credential: ChatGPTCredential
    signal: AbortSignal
    requestTokens: string[]
  }): Promise<{ response: Response; credential: ChatGPTCredential }> {
    const { body, signal, requestTokens } = params
    const fetchImpl = this.options.fetch ?? fetch
    const sendOnce = (current: ChatGPTCredential) =>
      fetchImpl(RESPONSE_URL, {
        method: 'POST',
        redirect: 'error',
        signal,
        body,
        headers: {
          ...attributionHeaders({
            product: 'mydsh-chatgpt',
            version,
            url: 'https://github.com/Viviana-Luna/MyDeepSeekHarness',
          }),
          authorization: `Bearer ${current.accessToken}`,
          originator: 'mydsh',
          'content-type': 'application/json',
          'content-encoding': 'zstd',
          accept: 'text/event-stream',
        },
      })

    let activeCredential = params.credential
    let response = await sendOnce(activeCredential)
    if (response.status === 401) {
      await response.body?.cancel()
      const refreshed = await this.options.credential(signal, activeCredential)
      if (!refreshed || refreshed.accountId !== activeCredential.accountId) {
        throw buildChatGPTError('ChatGPT 授权已失效或账号已变化，请重新连接', 'AUTH_REQUIRED')
      }
      activeCredential = refreshed
      requestTokens.push(activeCredential.accessToken)
      response = await sendOnce(activeCredential)
    }

    if (signal.aborted) {
      await response.body?.cancel()
      signal.throwIfAborted()
    }
    if (!response.ok) {
      if (response.status === 401) this.options.onAuthFailure?.()
      const errorData = await readBoundedJson(response).catch(() => ({}) as RecordValue)
      const requestId =
        response.headers.get('openai-request-id') ?? response.headers.get('x-request-id')
      throw classifyResponseError({
        detail: errorData.error ?? errorData,
        status: response.status,
        requestId,
        retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')),
      })
    }

    const contentType = response.headers.get('content-type')
    // 实测订阅端点可能省略 Content-Type；非空时必须为 SSE，空头交由解析器校验合法事件。
    if (!response.body || (contentType !== null && !contentType.includes('text/event-stream'))) {
      await response.body?.cancel()
      throw new LlmError('ChatGPT 未返回事件流', 'INVALID_RESPONSE')
    }
    return { response, credential: activeCredential }
  }

  private async acquireValidatedCredential(
    signal: AbortSignal,
    model: ChatGPTModel,
    requestTokens: string[],
  ): Promise<ChatGPTCredential> {
    const credential = await this.options.credential(signal)
    signal.throwIfAborted()
    if (!credential) {
      throw new LlmError('请先连接 ChatGPT 订阅', 'MISSING_CREDENTIAL')
    }
    validateCredentialFormat(credential)
    requestTokens.push(credential.accessToken)
    if (model.accountId && credential.accountId !== model.accountId) {
      throw buildChatGPTError('ChatGPT 账号已变化，请重新选择模型', 'ACCOUNT_CHANGED')
    }
    return credential
  }

  private createIdleWatchdog(controller: AbortController, getPhase: () => RequestPhase) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const touch = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const timeoutMessage =
          getPhase() === 'stream' ? 'ChatGPT 接收响应超时' : 'ChatGPT 发送请求或等待响应超时'
        controller.abort(new LlmError(timeoutMessage, 'TIMEOUT'))
      }, IDLE_TIMEOUT_MS)
      timer.unref()
    }
    const stop = () => {
      clearTimeout(timer)
    }
    touch()
    return { touch, stop }
  }

  private async *executeStream(
    options: GenerateOptions,
    model: ChatGPTModel,
  ): AsyncGenerator<StreamChunk> {
    if (this.disposed) {
      throw buildChatGPTError('ChatGPT 提供商已停止', 'DISPOSED')
    }
    if (options.provider !== PROVIDER || options.model !== model.id) {
      throw new LlmError('ChatGPT 调用与能力快照不匹配', 'INVALID_CONFIG')
    }

    const controller = new AbortController()
    this.activeControllers.add(controller)
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal

    let nativeCompaction = false
    let phase: RequestPhase = 'prepare'
    const requestTokens: string[] = []
    const watchdog = this.createIdleWatchdog(controller, () => phase)

    try {
      signal.throwIfAborted()
      const initialCredential = await this.acquireValidatedCredential(signal, model, requestTokens)
      const prepared = await this.prepareCompressedRequest({
        options,
        model,
        accountId: initialCredential.accountId,
        signal,
      })
      nativeCompaction = prepared.nativeCompaction

      phase = 'headers'
      const { response, credential } = await this.postResponsesStream({
        body: prepared.body,
        credential: initialCredential,
        signal,
        requestTokens,
      })

      phase = 'stream'
      const replayedCompaction =
        Array.isArray(prepared.payload.input) &&
        prepared.payload.input.some(item => item.type === 'compaction')
      yield* responseChunks({
        body: response.body!,
        signal,
        onActivity: watchdog.touch,
        accountId: credential.accountId,
        model: model.id,
        replayedCompaction,
      })
    } catch (error) {
      throw translateStreamError({
        error,
        signal,
        controller,
        nativeCompaction,
        phase,
        requestTokens,
      })
    } finally {
      watchdog.stop()
      controller.abort()
      this.activeControllers.delete(controller)
    }
  }
}
