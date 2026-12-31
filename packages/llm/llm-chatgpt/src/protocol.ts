/**
 * ChatGPT Responses 协议基础原语：定义提供商常量、类型校验、错误分类与用量换算。
 * 运行在后台 Runtime 进程；纯函数模块，不持有持久句柄或外部资源。
 */
import { LlmError, ProviderRequestId } from '@deepseek-ai/dsh-llm'
import type { LlmErrorOptions, TokenUsage } from '@deepseek-ai/dsh-llm'

/** ChatGPT 订阅模型提供商路由标识。 */
export const PROVIDER = 'chatgpt-subscription'

/** OpenAI Responses 无状态流式端点。 */
export const RESPONSE_URL = 'https://api.openai.com/v1/responses'

/** MyDSH 工具在 Responses 接口中使用的固定命名空间。 */
export const TOOL_NAMESPACE = 'mydsh'

/** 单次请求与流式响应允许的原始字节上限（32 MiB）。 */
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024

const IDENTIFIER_MAX_LENGTH = 512
const ERROR_CODE_PATTERN = /^[a-zA-Z0-9_]{1,160}$/u
const ERROR_PARAM_PATTERN = /^[\w.[\]-]{1,160}$/u
const REQUEST_ID_PATTERN = /^[\w-]{1,200}$/u

const SERVER_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  server_is_overloaded: 'ChatGPT 服务端暂时过载，请稍后继续；这不是参数或上下文超限错误',
  subscription_sharing_usage_limit_exceeded:
    'ChatGPT 订阅用量达到限制，请到 ChatGPT 设置查看用量后再试',
  subscription_sharing_user_not_eligible: '当前账号或工作区不符合订阅接入条件',
  subscription_sharing_usage_unavailable: '暂时无法核对 ChatGPT 订阅用量，请稍后重试',
  subscription_sharing_user_unavailable: 'ChatGPT 账号或工作区暂不可用，请稍后重试',
  subscription_sharing_unsupported_capability: '当前订阅接入不支持请求中的某项能力',
  subscription_sharing_route_not_supported: '当前订阅授权不支持此调用端点',
  subscription_sharing_invalid_user: 'ChatGPT 订阅身份无法核对，请检查账号授权',
  chatpass_v2_scope_not_authorized: '当前 ChatGPT 授权未允许此操作',
  chatpass_v2_invalid_authorization_context: 'ChatGPT 授权上下文无效，请检查账号授权',
  AUTH_REQUIRED: 'ChatGPT 授权未被接受，请重新连接',
  RATE_LIMIT: 'ChatGPT 请求受到限流，请查看用量后再试',
}

/** 订阅账号目录下单个可用模型的能力快照。 */
export interface ChatGPTModel {
  accountId?: string
  id: string
  name: string
  contextWindow: number
  reasoningEfforts: readonly string[]
  inputModalities?: readonly ('text' | 'image')[]
}

/** 适配器调用单次 Responses 请求所需的脱敏账号标识与访问令牌。 */
export interface ChatGPTCredential {
  accountId: string
  accessToken: string
}

/** 通用键值对象类型别名，用于边界协议解析。 */
export type RecordValue = Record<string, unknown>

/** 构造服务端响应失败错误时使用的结构化上下文。 */
export interface ResponseErrorContext {
  detail: unknown
  status?: number | undefined
  requestId?: string | null | undefined
  retryAfterMs?: number | undefined
}

/**
 * 判断未知值是否为非数组普通对象。
 * 独立工作区包有自己的构建链路，不引用 `src/shared/validation.ts`，在此保留最小类型守卫。
 */
export function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 抛出统一错误码为 `INVALID_RESPONSE` 的协议异常。
 * @throws 始终抛出 `LlmError`。
 */
export function failInvalidResponse(message: string): never {
  throw new LlmError(message, 'INVALID_RESPONSE')
}

/**
 * 通过 `LlmError.fromFailure` 构造携带 ChatGPT 自定义错误码的异常对象。
 */
export function buildChatGPTError(
  message: string,
  code: string,
  options?: LlmErrorOptions,
): LlmError {
  const failure = {
    message,
    code,
    ...(options?.status === undefined ? {} : { status: options.status }),
    ...(options?.providerRetryAfterMs === undefined
      ? {}
      : { providerRetryAfterMs: options.providerRetryAfterMs }),
    ...(options?.requestId === undefined ? {} : { requestId: options.requestId }),
    ...(options?.offloadImages === undefined ? {} : { offloadImages: options.offloadImages }),
  }
  const causeOption = options?.cause === undefined ? undefined : { cause: options.cause }
  return LlmError.fromFailure(failure, causeOption)
}

/**
 * 校验并提取协议中的字符串字段。
 * @throws 非字符串时抛出 `INVALID_RESPONSE`。
 */
export function requireText(value: unknown): string {
  if (typeof value !== 'string') {
    failInvalidResponse('ChatGPT 返回了无效的文本字段')
  }
  return value
}

/**
 * 校验并提取协议中的非空有界条目标识（长度 1～512）。
 * @throws 长度越界或非字符串时抛出 `INVALID_RESPONSE`。
 */
export function requireIdentifier(value: unknown): string {
  const text = requireText(value)
  if (text.length === 0 || text.length > IDENTIFIER_MAX_LENGTH) {
    failInvalidResponse('ChatGPT 返回了无效的条目标识')
  }
  return text
}

function requireNonNegativeCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    failInvalidResponse('ChatGPT 用量计数无效')
  }
  return value
}

/**
 * 将 Responses 返回的 `usage` 对象规范化为 MyDSH 的 `TokenUsage`。
 * 缓存读/写是输入子集，推理是输出子集；服务端缺失的细分字段保持省略。
 * @throws 结构非法、计数非法或细分之和超过总量时抛出 `INVALID_RESPONSE`。
 */
export function parseTokenUsage(value: unknown): TokenUsage | undefined {
  if (value == null) return undefined
  if (!isRecord(value)) {
    failInvalidResponse('ChatGPT 用量结构无效')
  }

  const totalInput = requireNonNegativeCount(value.input_tokens)
  const totalOutput = requireNonNegativeCount(value.output_tokens)
  const inputDetails = isRecord(value.input_tokens_details) ? value.input_tokens_details : {}
  const outputDetails = isRecord(value.output_tokens_details) ? value.output_tokens_details : {}

  const cacheRead =
    inputDetails.cached_tokens === undefined
      ? undefined
      : requireNonNegativeCount(inputDetails.cached_tokens)
  const cacheWrite =
    inputDetails.cache_write_tokens === undefined
      ? undefined
      : requireNonNegativeCount(inputDetails.cache_write_tokens)
  const reasoning =
    outputDetails.reasoning_tokens === undefined
      ? undefined
      : requireNonNegativeCount(outputDetails.reasoning_tokens)

  const cachedTotal = (cacheRead ?? 0) + (cacheWrite ?? 0)
  if (cachedTotal > totalInput || (reasoning ?? 0) > totalOutput) {
    failInvalidResponse('ChatGPT 用量细分超过总量')
  }

  const totalTokens =
    value.total_tokens === undefined
      ? totalInput + totalOutput
      : requireNonNegativeCount(value.total_tokens)
  if (!Number.isSafeInteger(totalTokens) || totalTokens !== totalInput + totalOutput) {
    failInvalidResponse('ChatGPT 用量总数不一致')
  }

  return {
    inputTokens: totalInput - cachedTotal,
    outputTokens: totalOutput,
    totalTokens,
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
  }
}

function resolveServerErrorCode(detail: RecordValue, status?: number): string {
  if (typeof detail.code === 'string' && ERROR_CODE_PATTERN.test(detail.code)) {
    return detail.code
  }
  if (status === 401) return 'AUTH_REQUIRED'
  if (status === 429) return 'RATE_LIMIT'
  if (status !== undefined && status >= 500) return 'SERVER'
  return 'INVALID_RESPONSE'
}

function extractRawErrorText(detail: unknown, parsed: RecordValue): string {
  if (typeof parsed.message === 'string') return parsed.message
  if (typeof detail === 'string') return detail
  return ''
}

/**
 * 将服务端错误负载与 HTTP 元信息归类为携带机器错误码的 `LlmError`。
 * 返回的错误消息保留服务端说明，令牌脱敏由适配器统一出口处理。
 */
export function classifyResponseError(context: ResponseErrorContext): LlmError {
  const parsed = isRecord(context.detail) ? context.detail : {}
  const rawCode = resolveServerErrorCode(parsed, context.status)
  const normalizedCode = rawCode === 'context_length_exceeded' ? 'CONTEXT_WINDOW_EXCEEDED' : rawCode
  const summary = SERVER_ERROR_MESSAGES[rawCode] ?? 'ChatGPT 请求未完成'

  const statusSuffix = context.status === undefined ? '' : `，HTTP ${context.status}`
  const paramSuffix =
    typeof parsed.param === 'string' && ERROR_PARAM_PATTERN.test(parsed.param)
      ? `；参数 ${parsed.param}`
      : ''
  const waitSuffix =
    context.retryAfterMs === undefined
      ? ''
      : `；服务端要求至少等待 ${Math.ceil(context.retryAfterMs / 1000)} 秒`
  const detailText = extractRawErrorText(context.detail, parsed)
  const detailLine = detailText.trim().length > 0 ? `\n${detailText}` : ''
  const fullMessage = `${summary}（${rawCode}${statusSuffix}${paramSuffix}）${waitSuffix}${detailLine}`

  const errorOptions: LlmErrorOptions = {
    ...(context.status === undefined ? {} : { status: context.status }),
    ...(context.retryAfterMs === undefined ? {} : { providerRetryAfterMs: context.retryAfterMs }),
    ...(context.requestId && REQUEST_ID_PATTERN.test(context.requestId)
      ? { requestId: ProviderRequestId(context.requestId) }
      : {}),
  }

  return buildChatGPTError(fullMessage, normalizedCode, errorOptions)
}
