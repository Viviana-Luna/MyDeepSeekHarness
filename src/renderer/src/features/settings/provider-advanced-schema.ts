/**
 * 模型提供商高级配置 Schema 常量与类型定义：运行在 renderer。
 * 严格对齐 `packages/llm/llm-pi-ai/src/config.ts` 与 `catalog.ts`，
 * 集中声明额外选项清单、常用 `compat` 快速开关与允许/禁止字段白名单。
 */
import { THINKING_FORMAT_OPTIONS, THINKING_LEVEL_OPTIONS } from './model-provider-meta.ts'

/** 禁止出现在配置 JSON 中的明文密钥字段名集合。 */
export const FORBIDDEN_SECRET_FIELDS = new Set([
  'apiKey',
  'api_key',
  'apikey',
  'secret',
  'secretKey',
  'token',
  'accessToken',
])

/** 思考等级枚举键列表。 */
export const THINKING_LEVEL_KEYS: readonly string[] = THINKING_LEVEL_OPTIONS.map(
  option => option.key,
)

/** 思考格式枚举值列表。 */
export const THINKING_FORMAT_KEYS: readonly string[] = THINKING_FORMAT_OPTIONS.map(
  option => option.value,
)

/** 缓存保留策略允许值。 */
export const CACHE_RETENTION_VALUES = ['none', 'short', 'long'] as const

/** 流式传输模式允许值。 */
export const TRANSPORT_VALUES = ['sse', 'websocket', 'websocket-cached', 'auto'] as const

const MAX_TOKENS_FIELDS = ['max_completion_tokens', 'max_tokens'] as const
const THINKING_BUDGET_FIELDS = [
  'thinking_token_budget',
  'thinking_budget',
  'thinking_budget_tokens',
] as const
const CACHE_CONTROL_FORMATS = ['anthropic'] as const
const PROMPT_CACHE_KEY_MODES = ['auto', 'enabled', 'disabled'] as const

/** 默认输入模态允许值。 */
export const MODALITIES = ['text', 'image'] as const

/** `compat` 支持的布尔开关键集合。 */
export const COMPAT_BOOLEAN_KEYS = new Set([
  'supportsStore',
  'supportsDeveloperRole',
  'supportsReasoningEffort',
  'supportsUsageInStreaming',
  'supportsFinishReason',
  'requiresToolResultName',
  'requiresAssistantAfterToolResult',
  'requiresNonNullAssistantContent',
  'requiresToolsWithToolHistory',
  'requiresThinkingAsText',
  'requiresReasoningContentOnAssistantMessages',
  'supportsThinkingTokenBudget',
  'supportsMaxOutputTokens',
  'supportsStrictMode',
  'supportsLongCacheRetention',
  'supportsEagerToolInputStreaming',
  'supportsCacheControlOnTools',
  'supportsTemperature',
  'forceAdaptiveThinking',
  'allowEmptySignature',
  'supportsStrictTools',
  'supportsMessageThreads',
  'supportsMidConvoSystemMessages',
  'supportsMidConvoToolChanges',
])

/** `compat` 支持的字符串枚举字段及其可选值。 */
export const COMPAT_ENUM_FIELDS: Readonly<Record<string, readonly string[]>> = {
  maxTokensField: MAX_TOKENS_FIELDS,
  thinkingFormat: THINKING_FORMAT_KEYS,
  thinkingTokenBudgetField: THINKING_BUDGET_FIELDS,
  cacheControlFormat: CACHE_CONTROL_FORMATS,
  promptCacheKeyMode: PROMPT_CACHE_KEY_MODES,
}

/** 额外选项字段的值类型种类。 */
export type ExtraOptionValueKind =
  'natural' | 'positive-int' | 'positive-number' | 'enum' | 'json-object' | 'json-array'

/** 单个 `pi-ai` 提供商额外选项元数据。 */
export interface ProviderExtraOptionSpec {
  readonly key: string
  readonly label: string
  readonly description: string
  readonly kind: ExtraOptionValueKind
  readonly placeholder: string
  readonly defaultValue: unknown
  readonly enumOptions?: readonly { readonly value: string; readonly label: string }[]
  readonly quick?: boolean
}

/** 严格对齐 `packages/llm/llm-pi-ai/src/config.ts` 的 `pi-ai` 提供商额外选项清单。 */
export const PI_AI_EXTRA_OPTIONS: readonly ProviderExtraOptionSpec[] = [
  {
    key: 'timeoutMs',
    label: '请求超时（timeoutMs）',
    description: '单次 HTTP / SDK 请求超时时间（毫秒，非负整数）。',
    kind: 'natural',
    placeholder: '例如：60000',
    defaultValue: 60_000,
    quick: true,
  },
  {
    key: 'cacheRetention',
    label: '缓存策略（cacheRetention）',
    description: '提示词缓存保留偏好：none / short / long。',
    kind: 'enum',
    placeholder: '选择缓存策略',
    defaultValue: 'short',
    enumOptions: [
      { value: 'none', label: '关闭（none）' },
      { value: 'short', label: '短期（short）' },
      { value: 'long', label: '长期（long）' },
    ],
    quick: true,
  },
  {
    key: 'reasoning',
    label: '默认思考等级（reasoning）',
    description: '提供商级默认思考深度。',
    kind: 'enum',
    placeholder: '选择思考等级',
    defaultValue: 'medium',
    enumOptions: THINKING_LEVEL_OPTIONS.map(option => ({
      value: option.key,
      label: `${option.label}（${option.key}）`,
    })),
    quick: true,
  },
  {
    key: 'compat',
    label: '兼容开关（compat）',
    description: '协议兼容开关对象（如 thinkingFormat、supportsDeveloperRole 等）。',
    kind: 'json-object',
    placeholder: '{"supportsDeveloperRole": false, "thinkingFormat": "deepseek"}',
    defaultValue: {},
    quick: true,
  },
  {
    key: 'transport',
    label: '流式传输（transport）',
    description: '流式连接传输偏好：sse / websocket / websocket-cached / auto。',
    kind: 'enum',
    placeholder: '选择传输方式',
    defaultValue: 'auto',
    enumOptions: [
      { value: 'auto', label: '自动（auto）' },
      { value: 'sse', label: 'SSE（sse）' },
      { value: 'websocket', label: 'WebSocket（websocket）' },
      { value: 'websocket-cached', label: 'WebSocket 缓存（websocket-cached）' },
    ],
  },
  {
    key: 'streamIdleTimeoutMs',
    label: '流式空闲超时（streamIdleTimeoutMs）',
    description: '流式读取期间允许的最大空闲毫秒数。',
    kind: 'positive-number',
    placeholder: '例如：300000',
    defaultValue: 300_000,
  },
  {
    key: 'websocketConnectTimeoutMs',
    label: 'WebSocket 连接超时（websocketConnectTimeoutMs）',
    description: 'WebSocket 建连超时毫秒数（非负整数）。',
    kind: 'natural',
    placeholder: '例如：15000',
    defaultValue: 15_000,
  },
  {
    key: 'defaultContextWindow',
    label: '默认上下文窗口（defaultContextWindow）',
    description: '未显式标注上下文容量的模型使用的默认上下文 Token 数。',
    kind: 'positive-int',
    placeholder: '例如：128000',
    defaultValue: 128_000,
  },
  {
    key: 'defaultMaxTokens',
    label: '默认最大输出（defaultMaxTokens）',
    description: '未显式标注输出上限的模型使用的默认最大输出 Token 数。',
    kind: 'positive-int',
    placeholder: '例如：8192',
    defaultValue: 8_192,
  },
  {
    key: 'defaultInput',
    label: '默认输入模态（defaultInput）',
    description: '未标注模态的模型默认支持的输入类型数组（如 ["text", "image"]）。',
    kind: 'json-array',
    placeholder: '["text", "image"]',
    defaultValue: ['text', 'image'],
  },
  {
    key: 'thinkingBudgets',
    label: '思考 Token 预算（thinkingBudgets）',
    description:
      '按档位配置思考预算，如 {"minimal": 1024, "low": 4096, "medium": 8192, "high": 16384}。',
    kind: 'json-object',
    placeholder: '{"low": 4096, "medium": 8192, "high": 16384}',
    defaultValue: { low: 4_096, medium: 8_192, high: 16_384 },
  },
  {
    key: 'retryPolicy',
    label: '重试策略（retryPolicy）',
    description: '提供商级请求重试配置对象，如 {"mode": "normal", "maxRetries": 3}。',
    kind: 'json-object',
    placeholder: '{"mode": "normal", "maxRetries": 3}',
    defaultValue: { mode: 'normal', maxRetries: 3 },
  },
  {
    key: 'maxRequestImageBytes',
    label: '单请求图片总字节上限（maxRequestImageBytes）',
    description: '单次请求保留的 Base64 图片字节上限。',
    kind: 'positive-int',
    placeholder: '例如：20971520',
    defaultValue: 20 * 1024 * 1024,
  },
  {
    key: 'maxRequestImages',
    label: '单请求最大图片数（maxRequestImages）',
    description: '单次请求最多保留的图片张数。',
    kind: 'positive-int',
    placeholder: '例如：50',
    defaultValue: 50,
  },
  {
    key: 'imageOffloadCountQuantum',
    label: '图片卸载步长（imageOffloadCountQuantum）',
    description: '图片数量超限时单次卸载最旧图片的张数。',
    kind: 'positive-int',
    placeholder: '例如：10',
    defaultValue: 10,
  },
  {
    key: 'requestImageBudgetCount',
    label: '单图预算均分数（requestImageBudgetCount）',
    description: '均分图片总字节上限的固定份数。',
    kind: 'positive-int',
    placeholder: '例如：20',
    defaultValue: 20,
  },
  {
    key: 'requestImagePixelBudget',
    label: '单图总像素预算（requestImagePixelBudget）',
    description: '内联请求图片的总像素预算上限。',
    kind: 'positive-int',
    placeholder: '例如：4194304',
    defaultValue: 2048 * 2048,
  },
  {
    key: 'requestImageMaxDimension',
    label: '单图最大边长（requestImageMaxDimension）',
    description: '发送给模型的单张图片最大宽高（像素）。',
    kind: 'positive-int',
    placeholder: '例如：2048',
    defaultValue: 2_048,
  },
  {
    key: 'requestImageMaxBytes',
    label: '单图最大字节（requestImageMaxBytes）',
    description: '发送给模型的单张图片硬编码字节上限。',
    kind: 'positive-int',
    placeholder: '例如：1048576',
    defaultValue: 1024 * 1024,
  },
]

/** 按键名索引的 `pi-ai` 额外选项查找表。 */
export const EXTRA_OPTION_MAP = new Map(PI_AI_EXTRA_OPTIONS.map(spec => [spec.key, spec] as const))

/** 常用 `compat` 快速开关，用于在额外选项中一键切换常见兼容行为。 */
export const QUICK_COMPAT_BOOLEAN_SWITCHES: readonly {
  readonly key: string
  readonly label: string
}[] = [
  { key: 'supportsDeveloperRole', label: '支持 developer 角色' },
  { key: 'supportsReasoningEffort', label: '支持 reasoning_effort' },
  { key: 'supportsStore', label: '支持 store 字段' },
  { key: 'supportsUsageInStreaming', label: '流式返回用量' },
  { key: 'requiresThinkingAsText', label: '思考按文本发送' },
  { key: 'requiresReasoningContentOnAssistantMessages', label: '助手消息附带 reasoning_content' },
  { key: 'supportsLongCacheRetention', label: '支持长缓存保留' },
]

/** `pi-ai` 提供商配置顶层允许的字段白名单。 */
export const PI_AI_PROFILE_ALLOWED_KEYS = new Set([
  'apiKeyEnv',
  'displayName',
  'api',
  'baseURL',
  'models',
  'modelOverrides',
  'headers',
  ...PI_AI_EXTRA_OPTIONS.map(option => option.key),
])

/** DeepSeek（`llm-deepseek`）提供商配置顶层允许的字段白名单，严格对齐后端 `deepSeekConfigFields`。 */
export const DEEPSEEK_PROFILE_ALLOWED_KEYS = new Set([
  'apiKeyEnv',
  'baseURL',
  'thinking',
  'reasoningEffort',
  'maxTokens',
  'defaultContextWindow',
  'models',
  'streamIdleTimeoutMs',
  'maxRequestFilesBytes',
  'maxInlineRequestImageBytes',
  'maxImagesPerRequest',
  'imageOffloadByteQuantum',
  'inlineImageOffloadByteQuantum',
  'imageOffloadCountQuantum',
  'fileUploadConcurrency',
  'fileUploadMaxRetries',
  'fileUploadRetryDelayMs',
  'filesApiTimeoutMs',
  'fileExpiresAfterSeconds',
  'fileRefreshMarginSeconds',
  'fileQuotaCleanupBatch',
  'retryPolicy',
  'modelsTimeoutMs',
  'modelsMaxAgeMs',
])

/** 单个自定义请求头表单行。 */
export interface CustomHeaderRow {
  readonly id: string
  readonly key: string
  readonly value: string
}
