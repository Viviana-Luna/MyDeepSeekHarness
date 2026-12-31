/**
 * 模型设置纯辅助工具：封装 API 协议文案、凭据徽章、容量格式化、思考档位契约与模型草稿校验。
 * 运行在 renderer；品牌规则拆分在同目录 `provider-brand-registry.ts`，本模块无副作用且不持有资源。
 */
import { isRecord } from '../../../../shared/validation.ts'
import type { ModelSelection } from '../../domain/session-controls.ts'
import {
  valueAtPath,
  type CredentialState,
  type HostModelProvider,
  type HostSettingsNamespace,
} from './settings-model.ts'

export {
  resolveProviderBrand,
  type ProviderBrandKey,
  type ProviderBrandMeta,
} from './provider-brand-registry.ts'

/** 凭据状态胶囊的视觉语义与说明文案。 */
export interface CredentialBadgeMeta {
  readonly state: 'positive' | 'neutral'
  readonly label: string
  readonly storageLabel: string
  readonly helperText: string
}

/** `llm-pi-ai` 支持的思考档位枚举键，按由低到高排序。 */
export type ThinkingLevelKey = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** 思考档位展示项定义。 */
export interface ThinkingLevelOption {
  readonly key: ThinkingLevelKey
  readonly label: string
  readonly shortLabel: string
}

/** 思考程度编辑器的三态模式：沿用默认、明确不支持或自定义档位。 */
export type ReasoningMode = 'inherit' | 'disabled' | 'custom'

/** 编辑单条模型草稿时的初始思考配置快照。 */
export interface InitialReasoningState {
  readonly mode: ReasoningMode
  readonly levels: readonly ThinkingLevelKey[]
  readonly wireValues: Readonly<Partial<Record<ThinkingLevelKey, string>>>
  readonly thinkingFormat: string | null
}

/** 单条模型草稿校验与构建所需输入。 */
export interface BuildModelDraftInput {
  readonly baseModel: Record<string, unknown> & { id: string }
  readonly id: string
  readonly name: string
  readonly contextText: string
  readonly maxTokensText: string
  readonly modalities: readonly string[] | undefined
  readonly reasoningMode: ReasoningMode
  readonly reasoningLevels: readonly ThinkingLevelKey[]
  readonly wireValues: Readonly<Partial<Record<ThinkingLevelKey, string>>>
  readonly thinkingFormat: string | null
  readonly existingIds: readonly string[]
  readonly inputField: 'input' | 'inputModalities'
}

/** 思考档位有序清单，与 `packages/llm/llm-pi-ai/src/catalog.ts` 的 `THINKING_LEVELS` 对齐。 */
export const THINKING_LEVEL_OPTIONS: readonly ThinkingLevelOption[] = [
  { key: 'off', label: '关闭', shortLabel: '关闭' },
  { key: 'minimal', label: '极低', shortLabel: '极低' },
  { key: 'low', label: '低', shortLabel: '低' },
  { key: 'medium', label: '中', shortLabel: '中' },
  { key: 'high', label: '高', shortLabel: '高' },
  { key: 'xhigh', label: '极高', shortLabel: '极高' },
  { key: 'max', label: '最高', shortLabel: '最高' },
]

/** 首次开启自定义思考档位时的默认预选档位。 */
export const DEFAULT_CUSTOM_THINKING_LEVELS: readonly ThinkingLevelKey[] = ['low', 'medium', 'high']

/** 思考参数格式选项，与 `packages/llm/llm-pi-ai/src/catalog.ts` 的 `SUPPORTED_THINKING_FORMATS` 对齐。 */
export const THINKING_FORMAT_OPTIONS: readonly {
  readonly value: string
  readonly label: string
}[] = [
  { value: 'openai', label: 'OpenAI（openai）' },
  { value: 'deepseek', label: 'DeepSeek（deepseek）' },
  { value: 'zai', label: '智谱 ZAI（zai）' },
  { value: 'qwen', label: '通义 Qwen（qwen）' },
  { value: 'openrouter', label: 'OpenRouter（openrouter）' },
  { value: 'together', label: 'Together（together）' },
  { value: 'baseten', label: 'Baseten（baseten）' },
  { value: 'chat-template', label: 'Chat Template（chat-template）' },
  { value: 'qwen-chat-template', label: 'Qwen Chat Template（qwen-chat-template）' },
  { value: 'string-thinking', label: 'String Thinking（string-thinking）' },
  { value: 'ant-ling', label: 'Ant Ling（ant-ling）' },
]

const THINKING_LEVEL_LABELS = new Map<string, string>(
  THINKING_LEVEL_OPTIONS.map(option => [option.key, option.shortLabel]),
)

const PROTOCOL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  'openai-completions': 'OpenAI 兼容对话',
  'openai-responses': 'OpenAI Responses',
  'google-generative-ai': 'Google Gemini',
  'anthropic-messages': 'Anthropic Messages',
  'azure-openai-responses': 'Azure OpenAI Responses',
  'bedrock-converse-stream': 'AWS Bedrock Converse',
  'mistral-conversations': 'Mistral Conversations',
  'chat-completions': 'Chat Completions',
  messages: 'Anthropic Messages',
}

const CAPACITY_PATTERN = /^(\d+(?:\.\d+)?)\s*([km])?$/iu

/** 将不可信值收敛为键值对象，非纯对象时返回空对象。 */
export function asRecordObject(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

/** 将不可信值收敛为字符串，非字符串时返回空串。 */
export function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 将协议代号格式化为「中文说明（协议代号）」，未登记协议保留原值。 */
export function formatApiProtocol(protocol: string): string {
  const displayName = PROTOCOL_DISPLAY_NAMES[protocol]
  return displayName === undefined ? protocol : `${displayName}（${protocol}）`
}

/** 根据凭据快照生成状态徽章与存储说明，确保状态不单靠颜色传达。 */
export function describeCredentialBadge(credential?: CredentialState): CredentialBadgeMeta {
  if (!credential?.configured) {
    return {
      state: 'neutral',
      label: '未配置密钥',
      storageLabel: '本机私有凭据文件',
      helperText: '保存在本机 MyDSH 私有凭据文件中；留空时将尝试使用环境认证。',
    }
  }
  const fromEnv = credential.source === 'env' || credential.source === 'environment'
  if (fromEnv) {
    return {
      state: 'positive',
      label: '环境变量',
      storageLabel: '启动环境变量',
      helperText: '由启动环境变量提供，请在启动环境中修改或移除。',
    }
  }
  return {
    state: 'positive',
    label: '已配置密钥',
    storageLabel: '本机私有凭据文件',
    helperText: '默认以密文保存于本机 MyDSH 私有凭据文件，可点击右侧按钮按需显示或复制。',
  }
}

/** 从自定义 API 地址提取紧凑主机路径摘要，省略尾部斜杠与默认 `/v1`。 */
export function formatEndpointHost(baseURL: string): string | null {
  const trimmed = baseURL.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    const cleanPath = parsed.pathname.replace(/\/+$/u, '')
    if (!cleanPath || cleanPath === '/v1') return parsed.host
    return `${parsed.host}${cleanPath}`
  } catch {
    return trimmed
  }
}

/** 将 Token 容量数值格式化为易读标签（例如 128K、64K、1M），非正数返回 null。 */
export function formatTokenCount(tokens: unknown): string | null {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null
  if (tokens >= 1_000_000) {
    if (tokens % 1_048_576 === 0) return `${String(tokens / 1_048_576)}M`
    if (tokens % 1_000_000 === 0) return `${String(tokens / 1_000_000)}M`
    return `${String(Number((tokens / 1_000_000).toFixed(1)))}M`
  }
  if (tokens >= 1_000) {
    if (tokens >= 1_024 && tokens % 1_024 === 0) return `${String(tokens / 1_024)}K`
    if (tokens % 1_000 === 0) return `${String(tokens / 1_000)}K`
    return `${String(Number((tokens / 1_000).toFixed(1)))}K`
  }
  return String(tokens)
}

/** 解析容量文本框输入（支持正整数与 K / M 后缀），非法输入保留原文交由上层校验报错。 */
export function parseCapacityInput(raw: string): unknown {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const matched = CAPACITY_PATTERN.exec(trimmed)
  if (!matched) return trimmed
  const unit = matched[2]?.toLowerCase()
  let scale = 1
  if (unit === 'm') scale = 1_000_000
  else if (unit === 'k') scale = 1_000
  return Number(matched[1]) * scale
}

function formatMissingWireError(prefix: string, level: string): string {
  const label = THINKING_LEVEL_LABELS.get(level) ?? level
  return `${prefix}思考档位「${label}（${level}）」的参数映射值不能为空。`
}

/**
 * 校验单条模型的 `reasoningEfforts` 配置是否符合 `llm-pi-ai` 契约。
 * 接受 `undefined`、`false` 或至少包含一个非 `off` 档位的有效映射字典。
 */
export function validateReasoningEfforts(value: unknown, prefix = ''): string | null {
  if (value === undefined || value === false) return null
  if (!isRecord(value)) return `${prefix}思考程度配置格式无效。`

  const entries = Object.entries(value).filter(([, wire]) => wire !== undefined)
  if (entries.length === 0) {
    return `${prefix}开启自定义思考档位时，请至少勾选一个非关闭（off）的思考档位。`
  }

  let hasActiveEffort = false
  for (const [level, wire] of entries) {
    if (!THINKING_LEVEL_LABELS.has(level)) {
      return `${prefix}包含不支持的思考档位：${level}`
    }
    if (level !== 'off') hasActiveEffort = true
    if (wire === null) {
      if (level !== 'off') return formatMissingWireError(prefix, level)
      continue
    }
    if (typeof wire !== 'string' || wire.trim().length === 0) {
      return formatMissingWireError(prefix, level)
    }
  }

  if (!hasActiveEffort) {
    return `${prefix}开启自定义思考档位时，请至少勾选一个非关闭（off）的思考档位。`
  }
  return null
}

/** 从现有模型对象提取初始思考模式、已选档位、参数映射值及 `compat.thinkingFormat`。 */
export function parseInitialReasoning(model: Record<string, unknown>): InitialReasoningState {
  const compat = asRecordObject(model.compat)
  const thinkingFormat =
    typeof compat.thinkingFormat === 'string' && compat.thinkingFormat.trim().length > 0
      ? compat.thinkingFormat
      : null

  const rawEfforts = model.reasoningEfforts
  if (rawEfforts === false) {
    return { mode: 'disabled', levels: [], wireValues: {}, thinkingFormat }
  }
  if (!isRecord(rawEfforts)) {
    return { mode: 'inherit', levels: [], wireValues: {}, thinkingFormat }
  }

  const levels: ThinkingLevelKey[] = []
  const wireValues: Partial<Record<ThinkingLevelKey, string>> = {}
  for (const option of THINKING_LEVEL_OPTIONS) {
    if (!Object.hasOwn(rawEfforts, option.key) || rawEfforts[option.key] === undefined) continue
    levels.push(option.key)
    const wire = rawEfforts[option.key]
    wireValues[option.key] = typeof wire === 'string' ? wire : ''
  }
  return { mode: 'custom', levels, wireValues, thinkingFormat }
}

/** 将表单中的三态思考配置转换为 `llm-pi-ai` 要求的 `reasoningEfforts` 载荷。 */
export function buildReasoningPayload(options: {
  readonly mode: ReasoningMode
  readonly levels: readonly ThinkingLevelKey[]
  readonly wireValues: Readonly<Partial<Record<ThinkingLevelKey, string>>>
}): false | Record<string, string | null> | undefined {
  if (options.mode === 'inherit') return undefined
  if (options.mode === 'disabled') return false
  const selected = new Set(options.levels)
  const payload: Record<string, string | null> = {}
  for (const option of THINKING_LEVEL_OPTIONS) {
    if (!selected.has(option.key)) continue
    const trimmedWire = (options.wireValues[option.key] ?? '').trim()
    payload[option.key] = option.key === 'off' && trimmedWire.length === 0 ? null : trimmedWire
  }
  return payload
}

function checkPositiveIntegerCapacity(value: unknown, fieldLabel: string): string | null {
  if (value === undefined) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    return `${fieldLabel}必须是正整数，可使用 K 或 M（例如 128K、1M）。`
  }
  return null
}

function applyReasoningToModelDraft(
  target: Record<string, unknown> & { id: string },
  input: BuildModelDraftInput,
): string | null {
  const payload = buildReasoningPayload({
    mode: input.reasoningMode,
    levels: input.reasoningLevels,
    wireValues: input.wireValues,
  })
  const error = validateReasoningEfforts(payload)
  if (error !== null) return error

  if (payload === undefined) delete target.reasoningEfforts
  else target.reasoningEfforts = payload

  if (input.reasoningMode !== 'custom') return null
  const nextCompat = isRecord(target.compat) ? { ...target.compat } : {}
  const trimmedFormat = input.thinkingFormat?.trim() ?? ''
  if (trimmedFormat.length > 0) nextCompat.thinkingFormat = trimmedFormat
  else delete nextCompat.thinkingFormat

  if (Object.keys(nextCompat).length > 0) target.compat = nextCompat
  else delete target.compat
  return null
}

/** 校验并构造完整模型草稿，通过深拷贝原对象保留未在弹窗中编辑的扩展字段。 */
export function buildValidatedModelDraft(
  input: BuildModelDraftInput,
): { readonly draft: Record<string, unknown> & { id: string } } | { readonly error: string } {
  const trimmedId = input.id.trim()
  if (!trimmedId) return { error: '请填写模型 ID。' }
  if (input.existingIds.includes(trimmedId)) return { error: `模型 ID 重复：${trimmedId}` }

  const contextWindow = parseCapacityInput(input.contextText)
  const contextError = checkPositiveIntegerCapacity(contextWindow, '上下文窗口')
  if (contextError !== null) return { error: contextError }

  const maxTokens = parseCapacityInput(input.maxTokensText)
  const maxTokensError = checkPositiveIntegerCapacity(maxTokens, '最大输出')
  if (maxTokensError !== null) return { error: maxTokensError }

  // 深拷贝原模型以保留 compat、图片限制及未知扩展属性。
  const next: Record<string, unknown> & { id: string } = {
    ...structuredClone(input.baseModel),
    id: trimmedId,
  }
  const trimmedName = input.name.trim()
  if (trimmedName) next.name = trimmedName
  else delete next.name

  if (contextWindow !== undefined) next.contextWindow = contextWindow
  else delete next.contextWindow

  if (maxTokens !== undefined) next.maxTokens = maxTokens
  else delete next.maxTokens

  if (input.modalities !== undefined) next[input.inputField] = [...input.modalities]
  else delete next[input.inputField]

  if (input.inputField === 'input') {
    const reasoningError = applyReasoningToModelDraft(next, input)
    if (reasoningError !== null) return { error: reasoningError }
  }
  return { draft: next }
}

/** 将 `reasoningEfforts` 格式化为简洁的能力摘要文案，未显式配置时返回 null。 */
export function formatReasoningSummary(value: unknown): string | null {
  if (value === false) return '不启用思考'
  if (!isRecord(value)) return null
  const labels = THINKING_LEVEL_OPTIONS.filter(option => value[option.key] !== undefined).map(
    option => option.shortLabel,
  )
  return labels.length > 0 ? `思考：${labels.join(' / ')}` : null
}

/** 将默认模型（提供商 + 模型 ID）序列化为稳定下拉选项值。 */
export function encodeModelKey(selection: ModelSelection): string {
  return JSON.stringify([selection.provider, selection.model])
}

/** 从下拉选项值反序列化默认模型二元组，格式非法时返回 null。 */
export function decodeModelKey(value: string): ModelSelection | null {
  try {
    const parsed: unknown = JSON.parse(value)
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      parsed.every(item => typeof item === 'string')
    ) {
      return { provider: parsed[0] as string, model: parsed[1] as string }
    }
    return null
  } catch {
    return null
  }
}

/** 判断提供商是否仅存在于用户配置层（不在只读基础层），用于决定是否展示移除入口。 */
export function isProviderRemovable(
  provider: HostModelProvider,
  namespace?: HostSettingsNamespace,
): boolean {
  return (
    provider.settingsPath.length > 0 &&
    valueAtPath(namespace?.user, provider.settingsPath) !== undefined &&
    valueAtPath(namespace?.base, provider.settingsPath) === undefined
  )
}
