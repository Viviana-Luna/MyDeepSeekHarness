/**
 * ACP 协议载荷归一化器：解析 `initialize`、`session/new|load`、`session/update` 与
 * `session/request_permission`，兼容 camelCase 与 snake_case 变体并保持有界文本预览。
 * 无状态纯转换模块，可同时运行在后台 Runtime 与单元测试中。
 */
import type {
  AcpAuthMethod,
  AcpAvailableCommand,
  AcpImageAttachment,
  AcpModelQuota,
  AcpOptionItem,
  AcpPermissionOption,
  AcpPermissionRequest,
  AcpPlanEntry,
  AcpSessionUsage,
  AcpToolDiff,
} from '../types.d.ts'
import { extractImagesFromAcpContent } from './image-attachments.ts'
import { buildUnifiedDiff } from './text-diff.ts'

/** 解析后的 `initialize` 握手能力摘要。 */
export interface ParsedInitializeResult {
  readonly protocolVersion: number | null
  readonly agentName: string | null
  readonly agentVersion: string | null
  readonly supportsLoad: boolean
  readonly supportsList: boolean
  readonly supportsResume: boolean
  readonly supportsClose: boolean
  readonly supportsLogout: boolean
  readonly authMethods: AcpAuthMethod[]
}

/** 解析后的 `session/new` 或 `session/load` 元数据（模型、推理强度、模式与配置键）。 */
export interface ParsedSessionMetadata {
  readonly remoteSessionId: string | null
  readonly currentModelId: string | null
  readonly availableModels: AcpOptionItem[]
  readonly modelConfigId: string | null
  readonly currentThoughtLevelId: string | null
  readonly availableThoughtLevels: AcpOptionItem[]
  readonly thoughtLevelConfigId: string | null
  readonly currentModeId: string | null
  readonly availableModes: AcpOptionItem[]
  readonly modeConfigId: string | null
  readonly hasConfigOptions: boolean
}

/** 解析后的 `session/update` 规范化动作。 */
export type NormalizedSessionUpdate =
  | { readonly kind: 'user-chunk'; readonly text: string; readonly images?: AcpImageAttachment[] }
  | { readonly kind: 'assistant-chunk'; readonly text: string }
  | { readonly kind: 'thought-chunk'; readonly text: string }
  | {
      readonly kind: 'tool'
      readonly toolCallId: string
      readonly toolName: string | null
      readonly title: string | null
      readonly toolKind: string | null
      readonly status: string | null
      readonly inputPreview: string | null
      readonly outputText: string | null
      readonly diffs: AcpToolDiff[]
    }
  | { readonly kind: 'plan'; readonly entries: AcpPlanEntry[] }
  | { readonly kind: 'mode-changed'; readonly modeId: string }
  | {
      readonly kind: 'options-changed'
      readonly currentModelId?: string | null
      readonly availableModels?: AcpOptionItem[]
      readonly modelConfigId?: string | null
      readonly currentThoughtLevelId?: string | null
      readonly availableThoughtLevels?: AcpOptionItem[]
      readonly thoughtLevelConfigId?: string | null
      readonly currentModeId?: string | null
      readonly availableModes?: AcpOptionItem[]
      readonly modeConfigId?: string | null
      readonly hasConfigOptions?: boolean
    }
  | {
      readonly kind: 'usage-update'
      readonly usage: Partial<AcpSessionUsage>
    }
  | {
      readonly kind: 'commands-updated'
      readonly commands: AcpAvailableCommand[]
    }
  | { readonly kind: 'ignore' }

const MAX_PREVIEW_CHARS = 4_000
const MAX_DIFF_CHARS = 4_000
// 已生成带行号 unified diff 时，oldText/newText 仅保留极短回退预览，将百次改文件会话快照体积压缩 80% 以上。
const MAX_COMPACT_DIFF_FALLBACK_CHARS = 256
const MAX_TOOL_DIFFS = 20
const MAX_AVAILABLE_COMMANDS = 200
const MAX_COMMAND_TEXT_CHARS = 400

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

function truncateText(value: string, limit = MAX_PREVIEW_CHARS): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function isEmptyStructuredValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim().length === 0
  if (Array.isArray(value)) return value.length === 0
  if (isRecord(value)) return Object.keys(value).length === 0
  return false
}

function stringifyPreview(value: unknown, skipEmpty = false): string | null {
  if (value === undefined || value === null) return null
  if (skipEmpty && isEmptyStructuredValue(value)) return null
  if (typeof value === 'string') return truncateText(value)
  try {
    return truncateText(JSON.stringify(value, null, 2))
  } catch {
    return truncateText(String(value))
  }
}

function normalizeDisplayPath(rawPath: string): string {
  return rawPath.trim().replace(/^\/+([a-z]:(?:\/|\\|$))/iu, '$1')
}

function pickRecord(root: Record<string, unknown>, ...keys: string[]): Record<string, unknown> {
  for (const key of keys) {
    const value = root[key]
    if (isRecord(value)) return value
  }
  return {}
}

function pickArray(root: Record<string, unknown>, ...keys: string[]): unknown[] {
  for (const key of keys) {
    const value = root[key]
    if (Array.isArray(value)) return value
  }
  return []
}

function parseStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.length > 0 && item.length <= 256) out.push(item)
    if (out.length >= 16) break
  }
  return out.length > 0 ? out : undefined
}

function parseStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (!key || typeof value !== 'string' || value.length > 512) continue
    out[key] = value
    count += 1
    if (count >= 16) break
  }
  return count > 0 ? out : undefined
}

function parseAuthMethods(rawAuth: readonly unknown[]): AcpAuthMethod[] {
  const authMethods: AcpAuthMethod[] = []
  for (const entry of rawAuth) {
    if (!isRecord(entry)) continue
    const id = readString(entry, 'id')
    const name = readString(entry, 'name') ?? id
    if (!id || !name) continue
    const meta = isRecord(entry['_meta']) ? entry['_meta'] : null
    const legacyTerminal = meta && isRecord(meta['terminal-auth']) ? meta['terminal-auth'] : null
    const isTerminal = entry.type === 'terminal' || legacyTerminal !== null
    const args = parseStringList(entry.args ?? legacyTerminal?.args)
    const env = parseStringRecord(entry.env ?? legacyTerminal?.env)
    authMethods.push({
      id,
      name,
      description: readString(entry, 'description'),
      type: isTerminal ? 'terminal' : 'agent',
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
    })
  }
  return authMethods
}

/** 解析 ACP `initialize` 返回包中的版本、名称、会话能力与认证方式。 */
export function parseInitializeResult(raw: unknown): ParsedInitializeResult {
  const root = isRecord(raw) ? raw : {}
  const caps = pickRecord(root, 'agentCapabilities', 'agent_capabilities')
  const sessionCaps = pickRecord(caps, 'sessionCapabilities', 'session_capabilities')
  const authCaps = pickRecord(caps, 'auth')
  const info = pickRecord(root, 'agentInfo', 'agent_info')
  const authMethods = parseAuthMethods(pickArray(root, 'authMethods', 'auth_methods'))
  return {
    protocolVersion: typeof root.protocolVersion === 'number' ? root.protocolVersion : null,
    agentName: readString(info, 'name'),
    agentVersion: readString(info, 'version'),
    supportsLoad:
      caps.loadSession === true || caps.load_session === true || sessionCaps.load !== undefined,
    supportsList: sessionCaps.list !== undefined,
    supportsResume: sessionCaps.resume !== undefined,
    supportsClose: sessionCaps.close !== undefined,
    supportsLogout: authCaps.logout !== undefined && authCaps.logout !== null,
    authMethods,
  }
}

function readNumber(record: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  }
  return null
}

function parseModelQuota(entry: Record<string, unknown>): AcpModelQuota | null {
  const rawMeta = entry['_meta']
  const meta = isRecord(rawMeta) ? rawMeta : null
  const quotaSource =
    (isRecord(entry.quota) ? entry.quota : null) ??
    (meta && isRecord(meta.quota) ? meta.quota : null) ??
    meta
  if (!quotaSource) return null
  const fraction = readNumber(quotaSource, 'remainingFraction', 'remaining_fraction')
  const rawPercent = readNumber(quotaSource, 'remainingPercent', 'remaining_percent')
  let remainingPercent: number | null = null
  if (rawPercent !== null) {
    remainingPercent = Math.min(100, Math.round(rawPercent))
  } else if (fraction !== null) {
    const scaled = fraction <= 1 ? fraction * 100 : fraction
    remainingPercent = Math.min(100, Math.round(scaled))
  }
  const resetAt = readString(quotaSource, 'resetTime', 'reset_time', 'resetAt', 'reset_at')
  const label = readString(quotaSource, 'quotaLabel', 'quota_label', 'label')
  if (remainingPercent === null && resetAt === null && label === null) return null
  return { remainingPercent, resetAt, label }
}

/** 合并增量或轮次结算返回的会话用量读数，保留已有字段不被空值覆盖。 */
export function mergeSessionUsage(
  previous: AcpSessionUsage | null | undefined,
  incoming: Partial<AcpSessionUsage>,
): AcpSessionUsage {
  const base: AcpSessionUsage = previous ?? {
    contextUsed: null,
    contextSize: null,
    inputTokens: null,
    outputTokens: null,
    cachedReadTokens: null,
    totalTokens: null,
    costAmount: null,
    costCurrency: null,
  }
  const merged: AcpSessionUsage = {
    contextUsed: incoming.contextUsed ?? base.contextUsed,
    contextSize: incoming.contextSize ?? base.contextSize,
    inputTokens: incoming.inputTokens ?? base.inputTokens,
    outputTokens: incoming.outputTokens ?? base.outputTokens,
    cachedReadTokens: incoming.cachedReadTokens ?? base.cachedReadTokens,
    totalTokens: incoming.totalTokens ?? base.totalTokens,
    costAmount: incoming.costAmount ?? base.costAmount,
    costCurrency: incoming.costCurrency ?? base.costCurrency,
  }
  if (
    previous &&
    previous.contextUsed === merged.contextUsed &&
    previous.contextSize === merged.contextSize &&
    previous.inputTokens === merged.inputTokens &&
    previous.outputTokens === merged.outputTokens &&
    previous.cachedReadTokens === merged.cachedReadTokens &&
    previous.totalTokens === merged.totalTokens &&
    previous.costAmount === merged.costAmount &&
    previous.costCurrency === merged.costCurrency
  ) {
    return previous
  }
  return merged
}

/** 解析 ACP `usage_update` 通知或 `session/prompt` 返回包中的上下文占用、Token 与费用字段。 */
export function parseSessionUsage(raw: unknown): Partial<AcpSessionUsage> | null {
  if (!isRecord(raw)) return null
  const source = isRecord(raw.usage) ? raw.usage : raw
  const cost = isRecord(source.cost) ? source.cost : null
  const usage: Partial<AcpSessionUsage> = {}
  const contextUsed = readNumber(source, 'used', 'contextUsed', 'context_used')
  const contextSize = readNumber(source, 'size', 'contextSize', 'context_size')
  const inputTokens = readNumber(source, 'inputTokens', 'input_tokens')
  const outputTokens = readNumber(source, 'outputTokens', 'output_tokens')
  const cachedReadTokens = readNumber(source, 'cachedReadTokens', 'cached_read_tokens')
  const totalTokens = readNumber(source, 'totalTokens', 'total_tokens')
  const costAmount = cost ? readNumber(cost, 'amount') : null
  const costCurrency = cost ? readString(cost, 'currency') : null
  if (contextUsed !== null) usage.contextUsed = contextUsed
  if (contextSize !== null) usage.contextSize = contextSize
  if (inputTokens !== null) usage.inputTokens = inputTokens
  if (outputTokens !== null) usage.outputTokens = outputTokens
  if (cachedReadTokens !== null) usage.cachedReadTokens = cachedReadTokens
  if (totalTokens !== null) usage.totalTokens = totalTokens
  if (costAmount !== null) usage.costAmount = costAmount
  if (costCurrency !== null) usage.costCurrency = costCurrency
  return Object.keys(usage).length > 0 ? usage : null
}

function parseOptionList(raw: unknown, idKeys: readonly string[]): AcpOptionItem[] {
  if (!Array.isArray(raw)) return []
  const items: AcpOptionItem[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const id = readString(entry, ...idKeys)
    const name = readString(entry, 'name', 'label') ?? id
    if (!id || !name) continue
    const quota = parseModelQuota(entry)
    items.push({
      id,
      name,
      description: readString(entry, 'description'),
      ...(quota ? { quota } : {}),
    })
  }
  return items
}

const THOUGHT_LEVEL_KEYS = new Set(['thought_level', 'reasoning_effort'])

function isThoughtLevelOption(category: string | null, configId: string | null): boolean {
  return (
    (category !== null && THOUGHT_LEVEL_KEYS.has(category)) ||
    (configId !== null && THOUGHT_LEVEL_KEYS.has(configId))
  )
}

interface ExtractedConfigOptions {
  currentModelId: string | null
  availableModels: AcpOptionItem[]
  modelConfigId: string | null
  currentThoughtLevelId: string | null
  availableThoughtLevels: AcpOptionItem[]
  thoughtLevelConfigId: string | null
  currentModeId: string | null
  availableModes: AcpOptionItem[]
  modeConfigId: string | null
  hasConfigOptions: boolean
}

function extractConfigOptions(rawList: unknown): ExtractedConfigOptions {
  const result: ExtractedConfigOptions = {
    currentModelId: null,
    availableModels: [],
    modelConfigId: null,
    currentThoughtLevelId: null,
    availableThoughtLevels: [],
    thoughtLevelConfigId: null,
    currentModeId: null,
    availableModes: [],
    modeConfigId: null,
    hasConfigOptions: Array.isArray(rawList) && rawList.length > 0,
  }
  if (!Array.isArray(rawList)) return result
  for (const entry of rawList) {
    if (!isRecord(entry)) continue
    const category = readString(entry, 'category')
    const configId = readString(entry, 'id')
    const current = readString(entry, 'currentValue', 'current_value')
    const options = parseOptionList(entry.options, ['value', 'id'])
    if (category === 'model') {
      result.modelConfigId = configId
      result.currentModelId = current
      result.availableModels = options
    } else if (isThoughtLevelOption(category, configId)) {
      result.thoughtLevelConfigId = configId
      result.currentThoughtLevelId = current
      result.availableThoughtLevels = options
    } else if (category === 'mode') {
      result.modeConfigId = configId
      result.currentModeId = current
      result.availableModes = options
    }
  }
  return result
}

function attachPerModelEfforts(
  models: readonly AcpOptionItem[],
  legacyModels: readonly AcpOptionItem[],
  thoughtLevels: readonly AcpOptionItem[],
): AcpOptionItem[] {
  if (models.length === 0 || legacyModels.length === 0 || thoughtLevels.length === 0) {
    return [...models]
  }
  // 像 agy acp 会在 legacy `models.availableModels` 列出 `<modelId>-<levelId>` 展开项，据此精确识别各模型实际支持的强度档位。
  const legacyIds = new Set(legacyModels.map(item => item.id))
  let anyMatched = false
  const mapped = models.map(model => {
    const matched = thoughtLevels.filter(level => legacyIds.has(`${model.id}-${level.id}`))
    if (matched.length > 0) anyMatched = true
    return { ...model, efforts: matched }
  })
  return anyMatched ? mapped : [...models]
}

/** 解析 `session/new` 或 `session/load` 返回的会话标识、模型、推理强度与模式列表。 */
export function parseSessionMetadata(raw: unknown): ParsedSessionMetadata {
  const root = isRecord(raw) ? raw : {}
  const remoteSessionId = readString(root, 'sessionId', 'session_id')
  const configParsed = extractConfigOptions(root.configOptions ?? root.config_options)
  const modelsRecord = isRecord(root.models) ? root.models : null
  const modesRecord = isRecord(root.modes) ? root.modes : null
  const legacyModels = modelsRecord
    ? parseOptionList(modelsRecord.availableModels ?? modelsRecord.available_models, [
        'modelId',
        'model_id',
        'id',
      ])
    : []
  const legacyModes = modesRecord
    ? parseOptionList(modesRecord.availableModes ?? modesRecord.available_modes, ['id'])
    : []
  const currentModelId =
    configParsed.currentModelId ??
    (modelsRecord ? readString(modelsRecord, 'currentModelId', 'current_model_id') : null)
  const currentModeId =
    configParsed.currentModeId ??
    (modesRecord ? readString(modesRecord, 'currentModeId', 'current_mode_id') : null)
  const availableModels =
    configParsed.availableModels.length > 0
      ? attachPerModelEfforts(
          configParsed.availableModels,
          legacyModels,
          configParsed.availableThoughtLevels,
        )
      : legacyModels
  return {
    remoteSessionId,
    currentModelId,
    availableModels,
    modelConfigId: configParsed.modelConfigId,
    currentThoughtLevelId: configParsed.currentThoughtLevelId,
    availableThoughtLevels: configParsed.availableThoughtLevels,
    thoughtLevelConfigId: configParsed.thoughtLevelConfigId,
    currentModeId,
    availableModes:
      configParsed.availableModes.length > 0 ? configParsed.availableModes : legacyModes,
    modeConfigId: configParsed.modeConfigId,
    hasConfigOptions: configParsed.hasConfigOptions,
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(item => extractTextFromContent(item))
      .filter(Boolean)
      .join('\n')
  }
  if (!isRecord(content)) return ''
  if (typeof content.text === 'string') return content.text
  if (isRecord(content.content)) return extractTextFromContent(content.content)
  return ''
}

function extractToolContentAndDiffs(rawContent: unknown): {
  outputText: string | null
  diffs: AcpToolDiff[]
} {
  if (!Array.isArray(rawContent)) {
    const text = extractTextFromContent(rawContent)
    return { outputText: text ? truncateText(text, 8_000) : null, diffs: [] }
  }
  const textParts: string[] = []
  const diffs: AcpToolDiff[] = []
  for (const item of rawContent) {
    if (!isRecord(item)) continue
    if (item.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string') {
      if (diffs.length < MAX_TOOL_DIFFS) {
        const fullOldText = typeof item.oldText === 'string' ? item.oldText : null
        const built = buildUnifiedDiff({ oldText: fullOldText, newText: item.newText })
        const fallbackLimit =
          built.patch.length > 0 ? MAX_COMPACT_DIFF_FALLBACK_CHARS : MAX_DIFF_CHARS
        diffs.push({
          path: normalizeDisplayPath(item.path),
          oldText: fullOldText !== null ? truncateText(fullOldText, fallbackLimit) : null,
          newText: truncateText(item.newText, fallbackLimit),
          patch: built.patch,
          additions: built.additions,
          deletions: built.deletions,
          truncated: built.truncated,
        })
      }
      continue
    }
    const text = extractTextFromContent(item)
    if (text) textParts.push(text)
  }
  const joined = textParts.join('\n').trim()
  return { outputText: joined ? truncateText(joined, 8_000) : null, diffs }
}

/** 将 ACP `session/update` 通知参数归一化为强类型增量动作。 */
export function normalizeSessionUpdate(params: unknown): NormalizedSessionUpdate {
  if (!isRecord(params)) return { kind: 'ignore' }
  const update = isRecord(params.update) ? params.update : params
  const kind = readString(update, 'sessionUpdate', 'session_update', 'type')
  if (kind === 'user_message_chunk') {
    const text = extractTextFromContent(update.content)
    const images = extractImagesFromAcpContent(update.content)
    if (!text && images.length === 0) return { kind: 'ignore' }
    return { kind: 'user-chunk', text, ...(images.length > 0 ? { images } : {}) }
  }
  if (kind === 'agent_message_chunk') {
    const text = extractTextFromContent(update.content)
    return text ? { kind: 'assistant-chunk', text } : { kind: 'ignore' }
  }
  if (kind === 'agent_thought_chunk') {
    const text = extractTextFromContent(update.content)
    return text ? { kind: 'thought-chunk', text } : { kind: 'ignore' }
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const toolCallId = readString(update, 'toolCallId', 'tool_call_id', 'id')
    if (!toolCallId) return { kind: 'ignore' }
    const { outputText, diffs } = extractToolContentAndDiffs(update.content)
    const fallbackOutput =
      outputText ?? stringifyPreview(update.rawOutput ?? update.raw_output, true)
    return {
      kind: 'tool',
      toolCallId,
      toolName: readString(update, 'name'),
      title: readString(update, 'title', 'name'),
      toolKind: readString(update, 'kind'),
      status: readString(update, 'status'),
      inputPreview: stringifyPreview(update.rawInput ?? update.raw_input ?? update.args),
      outputText: fallbackOutput,
      diffs,
    }
  }
  if (kind === 'plan' && Array.isArray(update.entries)) {
    const entries: AcpPlanEntry[] = []
    for (const item of update.entries) {
      if (!isRecord(item) || typeof item.content !== 'string') continue
      entries.push({
        content: item.content,
        status: readString(item, 'status') ?? 'pending',
        priority: readString(item, 'priority'),
      })
    }
    return { kind: 'plan', entries }
  }
  if (kind === 'current_mode_update') {
    const modeId = readString(update, 'currentModeId', 'current_mode_id', 'modeId')
    return modeId ? { kind: 'mode-changed', modeId } : { kind: 'ignore' }
  }
  if (kind === 'config_option_update') {
    const parsed = extractConfigOptions(update.configOptions ?? update.config_options)
    return { kind: 'options-changed', ...parsed }
  }
  if (kind === 'usage_update') {
    const usage = parseSessionUsage(update)
    return usage ? { kind: 'usage-update', usage } : { kind: 'ignore' }
  }
  if (kind === 'available_commands_update') {
    const rawList = update.availableCommands ?? update.available_commands
    if (!Array.isArray(rawList)) return { kind: 'ignore' }
    return { kind: 'commands-updated', commands: parseAvailableCommands(rawList) }
  }
  return { kind: 'ignore' }
}

function readCommandInputHint(entry: Record<string, unknown>): string {
  const inputRecord = isRecord(entry.input) ? entry.input : null
  if (inputRecord && typeof inputRecord.hint === 'string') return inputRecord.hint.trim()
  if (typeof entry.inputHint === 'string') return entry.inputHint.trim()
  return ''
}

/** 解析 ACP `available_commands_update` 载荷中的斜杠命令列表，过滤非法空白名并按名称去重保序。 */
export function parseAvailableCommands(raw: unknown): AcpAvailableCommand[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: AcpAvailableCommand[] = []
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.name !== 'string') continue
    const trimmed = entry.name.trim().replace(/^\/+/u, '')
    if (!trimmed || /\s/u.test(trimmed) || trimmed.length > 120) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const rawDesc = typeof entry.description === 'string' ? entry.description.trim() : ''
    const rawHint = readCommandInputHint(entry)
    result.push({
      name: trimmed,
      description: truncateText(rawDesc, MAX_COMMAND_TEXT_CHARS),
      ...(rawHint ? { inputHint: truncateText(rawHint, MAX_COMMAND_TEXT_CHARS) } : {}),
    })
    if (result.length >= MAX_AVAILABLE_COMMANDS) break
  }
  return result
}

/** 解析 ACP `session/request_permission` 反向请求载荷。 */
export function parsePermissionRequest(requestId: string, params: unknown): AcpPermissionRequest {
  const root = isRecord(params) ? params : {}
  const toolCall = pickRecord(root, 'toolCall', 'tool_call')
  const rawOptions = Array.isArray(root.options) ? root.options : []
  const options: AcpPermissionOption[] = []
  for (const item of rawOptions) {
    if (!isRecord(item)) continue
    const optionId = readString(item, 'optionId', 'option_id', 'id')
    const name = readString(item, 'name', 'label') ?? optionId
    if (!optionId || !name) continue
    options.push({ optionId, name, kind: readString(item, 'kind') ?? 'allow_once' })
  }
  return {
    requestId,
    toolCallId: readString(toolCall, 'toolCallId', 'tool_call_id'),
    title: readString(toolCall, 'title', 'name') ?? '请求执行操作',
    toolKind: readString(toolCall, 'kind'),
    inputPreview: stringifyPreview(toolCall.rawInput ?? toolCall.raw_input),
    options,
    createdAt: Date.now(),
  }
}

/** 归一化跨平台项目目录路径（去除 Windows URI 样式前导斜杠 `/E:/...` 与尾斜杠），用于严格匹配会话归属。 */
export function normalizeComparableAcpPath(raw: string): string {
  const unified = raw
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\/+([a-z]:(?:\/|$))/iu, '$1')
  const trimmed =
    unified.length > 1 && !/^[a-z]:\/$/iu.test(unified) ? unified.replace(/\/+$/u, '') : unified
  return /^[a-z]:/iu.test(trimmed) ? trimmed.toLowerCase() : trimmed
}
