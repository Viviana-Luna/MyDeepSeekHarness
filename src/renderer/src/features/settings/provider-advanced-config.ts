/**
 * 模型提供商高级配置纯逻辑引擎：运行在 renderer。
 * 严格对齐 `packages/llm/llm-pi-ai/src/config.ts` 与 `catalog.ts` 的配置 schema，
 * 负责自定义请求头校验、额外选项按类型自动解析、`compat` 开关校验以及配置 JSON 双向同步与格式化。
 */
import { isRecord } from '../../../../shared/validation.ts'
import { modelDraftError, modelDrafts } from './ModelCatalogEditor.tsx'
import {
  CACHE_RETENTION_VALUES,
  COMPAT_BOOLEAN_KEYS,
  COMPAT_ENUM_FIELDS,
  DEEPSEEK_PROFILE_ALLOWED_KEYS,
  EXTRA_OPTION_MAP,
  FORBIDDEN_SECRET_FIELDS,
  MODALITIES,
  PI_AI_EXTRA_OPTIONS,
  PI_AI_PROFILE_ALLOWED_KEYS,
  QUICK_COMPAT_BOOLEAN_SWITCHES,
  THINKING_LEVEL_KEYS,
  TRANSPORT_VALUES,
  type CustomHeaderRow,
  type ExtraOptionValueKind,
  type ProviderExtraOptionSpec,
} from './provider-advanced-schema.ts'

export {
  CACHE_RETENTION_VALUES,
  PI_AI_EXTRA_OPTIONS,
  QUICK_COMPAT_BOOLEAN_SWITCHES,
  THINKING_LEVEL_KEYS,
  TRANSPORT_VALUES,
  type CustomHeaderRow,
  type ExtraOptionValueKind,
  type ProviderExtraOptionSpec,
}

const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u
const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u
const MAX_TIMER_DELAY_MS = 2_147_483_647
const MAX_CUSTOM_HEADERS = 64

/** 校验 HTTP 请求头名称是否合法。 */
export function isValidHttpHeaderName(name: string): boolean {
  return name.length > 0 && name.length <= 128 && HTTP_HEADER_NAME_PATTERN.test(name)
}

/** 校验 HTTP 请求头值是否符合 Fetch Headers 约束（不含换行与控制字符）。 */
export function isValidHttpHeaderValue(value: string): boolean {
  if (value.length > 8_192) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    const allowed =
      code === 0x09 || (code >= 0x20 && code <= 0x7e) || (code >= 0x80 && code <= 0xff)
    if (!allowed) return false
  }
  return true
}

/** 从草稿对象中安全提取可发送的自定义请求头映射。 */
export function sanitizeDraftHeaders(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {}
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    const trimmedKey = key.trim()
    if (
      trimmedKey === '' ||
      typeof value !== 'string' ||
      !isValidHttpHeaderName(trimmedKey) ||
      !isValidHttpHeaderValue(value)
    ) {
      continue
    }
    clean[trimmedKey] = value
  }
  return clean
}

/** 校验自定义请求头对象并返回首条中文错误，合法时返回 `null`。 */
export function validateHeadersMap(value: unknown): string | null {
  if (value === undefined) return null
  if (!isRecord(value)) return '自定义请求头（headers）必须是 JSON 对象。'
  const entries = Object.entries(value)
  if (entries.length > MAX_CUSTOM_HEADERS) {
    return `自定义请求头最多配置 ${String(MAX_CUSTOM_HEADERS)} 项。`
  }
  const seenLower = new Set<string>()
  for (const [name, headerValue] of entries) {
    if (!isValidHttpHeaderName(name)) {
      return `请求头名称“${name}”无效，只能使用标准 HTTP Header 字符。`
    }
    const lower = name.toLowerCase()
    if (seenLower.has(lower)) {
      return `请求头名称重复（不区分大小写）：${name}`
    }
    seenLower.add(lower)
    if (typeof headerValue !== 'string' || !isValidHttpHeaderValue(headerValue)) {
      return `请求头“${name}”的值必须是单行有效文本。`
    }
  }
  return null
}

/** 校验自定义请求头表单行并转换为要写入草稿的对象（全空返回 `undefined`）。 */
export function compileHeaderRows(rows: readonly CustomHeaderRow[]): {
  readonly headers: Record<string, string> | undefined
  readonly error: string | null
} {
  const result: Record<string, string> = {}
  const seenLower = new Set<string>()
  for (const row of rows) {
    const key = row.key.trim()
    const value = row.value
    if (key === '' && value.trim() === '') continue
    if (key === '') return { headers: undefined, error: '存在已填写值但未填写名称的请求头。' }
    if (!isValidHttpHeaderName(key)) {
      return {
        headers: undefined,
        error: `请求头名称“${key}”无效，只能使用英文字母、数字和标准符号。`,
      }
    }
    const lower = key.toLowerCase()
    if (seenLower.has(lower)) {
      return { headers: undefined, error: `请求头名称重复：${key}` }
    }
    if (!isValidHttpHeaderValue(value)) {
      return { headers: undefined, error: `请求头“${key}”的值不能包含换行或非法字符。` }
    }
    seenLower.add(lower)
    result[key] = value
  }
  const keys = Object.keys(result)
  if (keys.length > MAX_CUSTOM_HEADERS) {
    return {
      headers: undefined,
      error: `自定义请求头最多配置 ${String(MAX_CUSTOM_HEADERS)} 项。`,
    }
  }
  return { headers: keys.length > 0 ? result : undefined, error: null }
}

/** 校验 `pi-ai` 的 `compat` 兼容开关对象。 */
export function validateCompatObject(value: unknown): string | null {
  if (!isRecord(value)) return 'compat 必须是 JSON 对象。'
  for (const [key, item] of Object.entries(value)) {
    if (COMPAT_BOOLEAN_KEYS.has(key)) {
      if (typeof item !== 'boolean') return `compat.${key} 必须是布尔值（true 或 false）。`
      continue
    }
    const allowedEnum = COMPAT_ENUM_FIELDS[key]
    if (allowedEnum !== undefined) {
      if (typeof item !== 'string' || !allowedEnum.includes(item)) {
        return `compat.${key} 仅支持：${allowedEnum.join(' / ')}。`
      }
      continue
    }
    if (key === 'vllmPriority') {
      if (typeof item !== 'number' || !Number.isSafeInteger(item)) {
        return 'compat.vllmPriority 必须是整数。'
      }
      continue
    }
    if (key === 'chatTemplateKwargs' || key === 'chatTemplateArgs') {
      if (!isRecord(item)) return `compat.${key} 必须是键值对象。`
      continue
    }
    return `compat 包含不受支持的开关字段：${key}`
  }
  return null
}

function validateThinkingBudgets(value: unknown): string | null {
  if (!isRecord(value)) return 'thinkingBudgets 必须是 JSON 对象。'
  const allowed = new Set(['minimal', 'low', 'medium', 'high'])
  for (const [key, item] of Object.entries(value)) {
    if (!allowed.has(key)) return `thinkingBudgets 包含不支持的档位：${key}`
    if (typeof item !== 'number' || !Number.isFinite(item) || item < 0) {
      return `thinkingBudgets.${key} 必须是非负数字。`
    }
  }
  return null
}

function validateRetryBackoff(value: unknown): string | null {
  if (!isRecord(value)) return 'retryPolicy.backoff 必须是 JSON 对象。'
  const allowed = new Set(['initialDelayMs', 'maxDelayMs', 'jitterRatio'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return `retryPolicy.backoff 包含不受支持的字段：${key}`
  }
  const initialDelay = value.initialDelayMs
  if (
    initialDelay !== undefined &&
    (typeof initialDelay !== 'number' ||
      !Number.isFinite(initialDelay) ||
      initialDelay <= 0 ||
      initialDelay > MAX_TIMER_DELAY_MS)
  ) {
    return 'retryPolicy.backoff.initialDelayMs 必须是有效正数。'
  }
  const maxDelay = value.maxDelayMs
  if (
    maxDelay !== undefined &&
    (typeof maxDelay !== 'number' ||
      !Number.isFinite(maxDelay) ||
      maxDelay <= 0 ||
      maxDelay > MAX_TIMER_DELAY_MS)
  ) {
    return 'retryPolicy.backoff.maxDelayMs 必须是有效正数。'
  }
  if (typeof initialDelay === 'number' && typeof maxDelay === 'number' && initialDelay > maxDelay) {
    return 'retryPolicy.backoff.initialDelayMs 不能大于 maxDelayMs。'
  }
  const jitter = value.jitterRatio
  if (
    jitter !== undefined &&
    (typeof jitter !== 'number' || !Number.isFinite(jitter) || jitter < 0 || jitter > 1)
  ) {
    return 'retryPolicy.backoff.jitterRatio 必须在 0 到 1 之间。'
  }
  return null
}

function validateRetryPolicy(value: unknown): string | null {
  if (!isRecord(value)) return 'retryPolicy 必须是 JSON 对象。'
  const allowed = new Set(['mode', 'maxRetries', 'retryableCodes', 'backoff'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return `retryPolicy 包含不受支持的字段：${key}`
  }
  if (value.mode !== 'normal' && value.mode !== 'always') {
    return 'retryPolicy.mode 为必填项，仅支持 normal 或 always。'
  }
  if (
    value.maxRetries !== undefined &&
    (typeof value.maxRetries !== 'number' ||
      !Number.isSafeInteger(value.maxRetries) ||
      value.maxRetries < 0)
  ) {
    return 'retryPolicy.maxRetries 必须是非负整数。'
  }
  if (value.retryableCodes !== undefined) {
    if (
      !Array.isArray(value.retryableCodes) ||
      value.retryableCodes.length === 0 ||
      value.retryableCodes.some(code => typeof code !== 'string' || code.length === 0)
    ) {
      return 'retryPolicy.retryableCodes 必须是非空字符串数组。'
    }
    if (new Set(value.retryableCodes).size !== value.retryableCodes.length) {
      return 'retryPolicy.retryableCodes 不能包含重复项。'
    }
  }
  if (value.backoff !== undefined) return validateRetryBackoff(value.backoff)
  return null
}

/** 校验单个 `pi-ai` 额外选项字段的值是否符合后端 schema。 */
export function validateExtraOptionValue(key: string, value: unknown): string | null {
  const spec = EXTRA_OPTION_MAP.get(key)
  if (spec === undefined) return `不支持的额外选项字段：${key}`
  if (spec.kind === 'natural') {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      return `${key} 必须是非负整数。`
    }
    return null
  }
  if (spec.kind === 'positive-int') {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      return `${key} 必须是正整数。`
    }
    return null
  }
  if (spec.kind === 'positive-number') {
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value <= 0 ||
      (key === 'streamIdleTimeoutMs' && value > MAX_TIMER_DELAY_MS)
    ) {
      return `${key} 必须是有效正数。`
    }
    return null
  }
  if (spec.kind === 'enum') {
    const allowed = spec.enumOptions?.map(option => option.value) ?? []
    if (typeof value !== 'string' || !allowed.includes(value)) {
      return `${key} 仅支持：${allowed.join(' / ')}。`
    }
    return null
  }
  if (key === 'compat') return validateCompatObject(value)
  if (key === 'thinkingBudgets') return validateThinkingBudgets(value)
  if (key === 'retryPolicy') return validateRetryPolicy(value)
  if (key === 'defaultInput') {
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      value.some(
        item => typeof item !== 'string' || !(MODALITIES as readonly string[]).includes(item),
      )
    ) {
      return 'defaultInput 必须是非空数组，元素仅支持 "text" 或 "image"。'
    }
    return null
  }
  return null
}

/** 按额外选项元数据自动解析用户输入的文本（数字、枚举、JSON 对象/数组）并校验。 */
export function parseExtraOptionInput(
  key: string,
  rawText: string,
): { readonly value?: unknown; readonly error: string | null } {
  const spec = EXTRA_OPTION_MAP.get(key)
  if (spec === undefined) return { error: `不支持的额外选项字段：${key}` }
  const trimmed = rawText.trim()
  if (trimmed === '') return { error: `请填写 ${key} 的值。` }

  let parsed: unknown
  if (spec.kind === 'natural' || spec.kind === 'positive-int' || spec.kind === 'positive-number') {
    if (!/^-?\d+(?:\.\d+)?$/u.test(trimmed)) return { error: `${key} 必须是有效数字。` }
    parsed = Number(trimmed)
  } else if (spec.kind === 'enum') {
    parsed = trimmed
  } else {
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return { error: `${key} 必须是有效的 JSON ${spec.kind === 'json-array' ? '数组' : '对象'}。` }
    }
  }
  const validationError = validateExtraOptionValue(key, parsed)
  if (validationError !== null) return { error: validationError }
  return { value: parsed, error: null }
}

/** 将额外选项值格式化为适合表单输入框回显的文本。 */
export function formatExtraOptionValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === undefined) return ''
  return JSON.stringify(value, null, 2)
}

/** 获取指定草稿中已配置的 `pi-ai` 额外选项键名列表（按注册表顺序）。 */
export function activeExtraOptionKeys(draft: Readonly<Record<string, unknown>>): string[] {
  return PI_AI_EXTRA_OPTIONS.filter(spec => Object.hasOwn(draft, spec.key)).map(spec => spec.key)
}

/** 将提供商草稿序列化为格式化的配置 JSON（仅保留 `apiKeyEnv` 引用，绝不包含明文密钥）。 */
export function serializeProviderProfileJson(
  draft: Readonly<Record<string, unknown>>,
  options: {
    readonly keyRef?: string
    readonly includeKeyRef?: boolean
  } = {},
): string {
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(draft)) {
    if (value === undefined || FORBIDDEN_SECRET_FIELDS.has(key)) continue
    clean[key] = structuredClone(value)
  }
  if (options.includeKeyRef && !Object.hasOwn(clean, 'apiKeyEnv') && options.keyRef) {
    clean.apiKeyEnv = options.keyRef
  }
  return JSON.stringify(clean, null, 2)
}

/** 一键格式化配置 JSON；语法错误时返回中文报错且保留原文本不清空。 */
export function formatProviderProfileJson(rawJson: string): {
  readonly formatted?: string
  readonly error: string | null
} {
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (!isRecord(parsed)) {
      return { error: '提供商配置 JSON 顶层必须是对象（{ ... }）。' }
    }
    return { formatted: JSON.stringify(parsed, null, 2), error: null }
  } catch (caught) {
    const detail = caught instanceof Error ? caught.message : '语法错误'
    return { error: `JSON 语法无效：${detail}` }
  }
}

function validateScalarProfileField(
  key: string,
  value: unknown,
  protocols: readonly string[],
): string | null {
  if (key === 'apiKeyEnv') {
    if (typeof value !== 'string' || !CREDENTIAL_REF_PATTERN.test(value)) {
      return 'apiKeyEnv 必须是环境变量格式的凭据引用（如 OPENAI_API_KEY）。'
    }
    return null
  }
  if (key === 'displayName') {
    if (typeof value !== 'string' || value.trim().length === 0) {
      return 'displayName 必须是非空字符串。'
    }
    return null
  }
  if (key === 'api') {
    if (typeof value !== 'string' || (protocols.length > 0 && !protocols.includes(value))) {
      return protocols.length > 0 ? `api 仅支持：${protocols.join(' / ')}。` : 'api 必须是字符串。'
    }
    return null
  }
  if (key === 'baseURL') {
    if (typeof value !== 'string' || value.trim().length === 0) {
      return 'baseURL 必须是有效的 HTTP 或 HTTPS 地址。'
    }
    try {
      const parsed = new URL(value.trim())
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        return 'baseURL 仅支持 http:// 或 https:// 协议。'
      }
    } catch {
      return 'baseURL 不是有效的 URL 地址。'
    }
    return null
  }
  return null
}

function validateProfileModelsField(value: unknown): string | null {
  if (!Array.isArray(value)) return 'models 必须是数组。'
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.trim().length === 0) {
      return 'models 中每一项都必须包含非空字符串 id。'
    }
  }
  return modelDraftError(modelDrafts(value))
}

function rejectRemovedPiAiKey(key: string): string | null {
  if (key === 'provider') return '配置 JSON 中不应包含 provider 字段，提供商标识由上方标识栏决定。'
  if (key === 'maxRetries' || key === 'maxRetryDelayMs') {
    return `${key} 已废弃，请改用 retryPolicy 对象配置重试策略。`
  }
  if (key === 'maxImageBytes') return '请使用 requestImageMaxBytes，maxImageBytes 为内部字段。'
  if (key === 'imageTargetBytes') return 'imageTargetBytes 不可配置，请移除该字段。'
  return null
}

/**
 * 解析并按 `pi-ai` schema 严格校验提供商配置 JSON。
 * 明确拒绝明文密钥字段，校验通过后返回可直接同步回表单草稿的对象。
 */
export function parseAndValidateProviderProfileJson(
  rawJson: string,
  options: {
    readonly isDeepSeek: boolean
    readonly protocols: readonly string[]
  },
): { readonly draft?: Record<string, unknown>; readonly error: string | null } {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (caught) {
    const detail = caught instanceof Error ? caught.message : '语法错误'
    return { error: `JSON 语法无效：${detail}` }
  }
  if (!isRecord(parsed)) {
    return { error: '提供商配置 JSON 顶层必须是对象（{ ... }）。' }
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (FORBIDDEN_SECRET_FIELDS.has(key)) {
      return {
        error: `配置文件仅保存 apiKeyEnv 凭据引用，请勿在 JSON 中写入明文字段“${key}”；请在上方 API Key 输入框中配置密钥。`,
      }
    }
    if (options.isDeepSeek) {
      if (key === 'headers') {
        return { error: 'DeepSeek 官方提供商不支持自定义请求头（headers）。' }
      }
      if (key === 'protocol') {
        return { error: 'DeepSeek 提供商不支持 protocol 字段，请使用兼容的 baseURL。' }
      }
      if (!DEEPSEEK_PROFILE_ALLOWED_KEYS.has(key)) {
        return { error: `DeepSeek 提供商配置不支持字段：${key}` }
      }
      if (key === 'retryPolicy') {
        const retryError = validateRetryPolicy(value)
        if (retryError !== null) return { error: retryError }
        continue
      }
    } else {
      const removedError = rejectRemovedPiAiKey(key)
      if (removedError !== null) return { error: removedError }
      if (!PI_AI_PROFILE_ALLOWED_KEYS.has(key)) {
        return { error: `pi-ai 提供商配置不支持字段：${key}` }
      }
    }
    if (key === 'apiKeyEnv' || key === 'displayName' || key === 'api' || key === 'baseURL') {
      const scalarError = validateScalarProfileField(key, value, options.protocols)
      if (scalarError !== null) return { error: scalarError }
      continue
    }
    if (key === 'headers') {
      const headersError = validateHeadersMap(value)
      if (headersError !== null) return { error: headersError }
      continue
    }
    if (key === 'models') {
      const modelsError = validateProfileModelsField(value)
      if (modelsError !== null) return { error: modelsError }
      continue
    }
    if (key === 'modelOverrides') {
      if (!isRecord(value)) return { error: 'modelOverrides 必须是键值对象。' }
      continue
    }
    if (!options.isDeepSeek && EXTRA_OPTION_MAP.has(key)) {
      const optionError = validateExtraOptionValue(key, value)
      if (optionError !== null) return { error: optionError }
    }
  }
  if (!options.isDeepSeek && Array.isArray(parsed.models) && isRecord(parsed.modelOverrides)) {
    return { error: 'models 与 modelOverrides 不能同时配置，请只保留其中一项。' }
  }
  return { draft: structuredClone(parsed), error: null }
}
