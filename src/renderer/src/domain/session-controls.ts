/**
 * 会话模型与权限控制领域边界：运行于 renderer，负责校验运行时下发的模型目录、
 * 会话模型选择、权限预设目录与切换命令结果，并提供预设展示文案。纯数据解析模块，无外部资源。
 */
import {
  parseDesktopModelSelection,
  parseDesktopModelSelectionProjection,
  type DesktopModelSelection,
  type DesktopModelSelectionProjection,
} from '../../../shared/session-live.ts'
import { boundedString, isRecord } from '../../../shared/validation.ts'

/** 会话当前或待生效的模型选择标识。 */
export type ModelSelection = DesktopModelSelection

/** 智能体繁忙时，普通 Enter 键提交消息采用的公开 DSH 语义。 */
export type BusyEnterBehavior = 'queue' | 'steer'

/** 单个模型支持的推理强度档位描述。 */
export interface ModelReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** 模型目录中单个可选模型的元数据。 */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly inputModalities?: readonly ('text' | 'image')[]
  readonly reasoning?: {
    readonly efforts: readonly ModelReasoningEffort[]
    readonly defaultEffort?: string
  }
}

/** 按提供方分组的模型目录条目。 */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}

/** 合并进程目录与当前会话选择后的会话模型视图状态。 */
export interface SessionModels {
  readonly default: ModelSelection
  readonly routableProviders: readonly string[]
  readonly current: ModelSelection
  readonly routable: boolean
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly {
    readonly id: string
    readonly name: string
    readonly message: string
  }[]
}

/** 权限胶囊中的单个预设选项。 */
export interface PermissionPresetOption {
  readonly value: string
  readonly name: string
  readonly description?: string
  readonly selectable: boolean
}

/** 会话当前权限值与进程级可选目录合并后的展示契约。 */
export interface PermissionSelection {
  readonly currentValue: string
  readonly options: readonly PermissionPresetOption[]
}

const MAX_GROUPS = 64
const MAX_MODELS_PER_GROUP = 256
const MAX_REASONING_EFFORTS = 32
const MAX_PERMISSION_PRESETS = 32
const MAX_INPUT_MODALITIES = 8
const MAX_NESTED_PROJECTION_DEPTH = 4

const BUILTIN_PRESET_LABELS: ReadonlyMap<string, string> = new Map([
  ['read-only', '仅可查看'],
  ['workspace-write', '工作区内修改'],
  ['danger-full-access', '完全权限'],
  ['auto-review', '自动审核提权'],
])

/** 高风险或自动放行类权限预设集合，切换前须要求用户显式确认。 */
export const PERMISSION_RISK_PRESETS = new Set(['danger-full-access', 'auto', 'auto-review'])

/** 内置权限预设的中文说明；运行核心未提供描述时用作兜底文案。 */
export const PERMISSION_PRESET_DESCRIPTIONS = new Map<string, string>([
  ['read-only', '只能查看与读取，写入需要审批。'],
  ['workspace-write', '工作区内可写，扩大访问范围时需要审批。'],
  ['danger-full-access', '不限制文件访问，并且不再请求审批。'],
  ['auto-review', '保留工作区沙箱；低风险提权自动放行一次，其余转人工审批。'],
])

function optionalBoundedString(value: unknown, maximum: number): string | undefined {
  if (value === undefined) return undefined
  return boundedString(value, maximum) ?? undefined
}

function parseStrictArray<T>(
  raw: unknown,
  maxItems: number,
  parseItem: (item: unknown) => T | null,
): readonly T[] | null {
  if (!Array.isArray(raw) || raw.length > maxItems) return null
  const result: T[] = []
  for (const item of raw) {
    const parsed = parseItem(item)
    if (parsed === null) return null
    result.push(parsed)
  }
  return result
}

function parseReasoningEffort(raw: unknown): ModelReasoningEffort | null {
  if (!isRecord(raw)) return null
  const id = boundedString(raw.id, 160)
  const name = boundedString(raw.name, 240)
  if (id === null || name === null) return null
  const description = optionalBoundedString(raw.description, 1_000)
  return description === undefined ? { id, name } : { id, name, description }
}

function parseModelReasoning(raw: unknown): ModelCatalogModel['reasoning'] | null {
  if (!isRecord(raw)) return null
  const efforts = parseStrictArray(raw.efforts, MAX_REASONING_EFFORTS, parseReasoningEffort)
  if (efforts === null) return null
  if (raw.defaultEffort === undefined) return { efforts }
  const defaultEffort = boundedString(raw.defaultEffort, 160)
  return defaultEffort === null ? null : { efforts, defaultEffort }
}

function parseInputModalities(raw: unknown): readonly ('text' | 'image')[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_INPUT_MODALITIES) return undefined
  const modalities: ('text' | 'image')[] = []
  for (const entry of raw) {
    if ((entry === 'text' || entry === 'image') && !modalities.includes(entry)) {
      modalities.push(entry)
    }
  }
  return modalities.length > 0 ? modalities : undefined
}

function parseCatalogModel(raw: unknown): ModelCatalogModel | null {
  if (!isRecord(raw)) return null
  const id = boundedString(raw.id, 320)
  const name = boundedString(raw.name, 320)
  if (id === null || name === null) return null

  const description = optionalBoundedString(raw.description, 1_000)
  const inputModalities =
    raw.inputModalities === undefined ? undefined : parseInputModalities(raw.inputModalities)
  let reasoning: ModelCatalogModel['reasoning'] | undefined
  if (raw.reasoning !== undefined) {
    const parsedReasoning = parseModelReasoning(raw.reasoning)
    if (parsedReasoning === null) return null
    reasoning = parsedReasoning
  }

  return {
    id,
    name,
    ...(description === undefined ? {} : { description }),
    ...(inputModalities === undefined ? {} : { inputModalities }),
    ...(reasoning === undefined ? {} : { reasoning }),
  }
}

function parseProviderGroup(raw: unknown): ModelProviderGroup | null {
  if (!isRecord(raw)) return null
  const id = boundedString(raw.id, 160)
  const name = boundedString(raw.name, 240)
  const models = parseStrictArray(raw.models, MAX_MODELS_PER_GROUP, parseCatalogModel)
  if (id === null || name === null || models === null) return null
  return { id, name, models }
}

function parseProviderFailure(
  raw: unknown,
): { readonly id: string; readonly name: string; readonly message: string } | null {
  if (!isRecord(raw)) return null
  const id = boundedString(raw.id, 160)
  const name = boundedString(raw.name, 240)
  const message = boundedString(raw.message, 1_000)
  if (id === null || name === null || message === null) return null
  return { id, name, message }
}

function parsePermissionPresetOption(raw: unknown): PermissionPresetOption | null {
  if (!isRecord(raw)) return null
  const value = boundedString(raw.value, 80)
  const name = boundedString(raw.name, 240)
  if (value === null || name === null) return null
  const description = optionalBoundedString(raw.description, 1_000)
  return {
    value,
    name,
    ...(description === undefined ? {} : { description }),
    selectable: value !== 'custom',
  }
}

/** 校验并解析单个模型选择对象，字段非法时返回 null。 */
export function parseModelSelection(value: unknown): ModelSelection | null {
  return parseDesktopModelSelection(value)
}

/** 从直接载荷、投影映射或嵌套 `projections` 包装中提取会话模型选择投影。 */
export function parseModelSelectionProjection(
  value: unknown,
): DesktopModelSelectionProjection | null {
  let current: unknown = value
  for (let depth = 0; depth < MAX_NESTED_PROJECTION_DEPTH; depth += 1) {
    if (!isRecord(current)) return null
    const direct = parseDesktopModelSelectionProjection(current)
    if (direct !== null) return direct
    if (isRecord(current.values) && Object.hasOwn(current.values, 'modelSelection')) {
      return parseDesktopModelSelectionProjection(current.values.modelSelection)
    }
    if (!isRecord(current.projections)) return null
    current = current.projections
  }
  return null
}

/** 在保留既有目录结构的前提下替换当前模型选择，并重算其是否属于可路由提供方。 */
export function sessionModelsWithSelection(
  directory: SessionModels,
  selection: ModelSelection | null,
): SessionModels {
  const current = selection ?? directory.default
  return {
    ...directory,
    current,
    routable: directory.routableProviders.includes(current.provider),
  }
}

/** 校验 Host 返回的模型目录载荷并合并当前选择；任一必选数组或项损坏时整份拒绝。 */
export function parseSessionModels(
  value: unknown,
  selection: ModelSelection | null = null,
): SessionModels | null {
  if (!isRecord(value)) return null
  const defaultSelection = parseModelSelection(value.default)
  const routableProviders = parseStrictArray(value.routableProviders, MAX_GROUPS, item =>
    boundedString(item, 160),
  )
  const groups = parseStrictArray(value.groups, MAX_GROUPS, parseProviderGroup)
  const failures = parseStrictArray(value.failures, MAX_GROUPS, parseProviderFailure)

  if (
    defaultSelection === null ||
    routableProviders === null ||
    groups === null ||
    failures === null
  ) {
    return null
  }

  const current = selection ?? defaultSelection
  return {
    default: defaultSelection,
    routableProviders,
    current,
    routable: routableProviders.includes(current.provider),
    groups,
    failures,
  }
}

/** 从模型切换响应对象中提取新的已选模型；格式不合法时返回 null。 */
export function parseSelectedModelResponse(value: unknown): ModelSelection | null {
  return isRecord(value) ? parseModelSelection(value.selected) : null
}

/**
 * 读取权限投影中的当前预设键值。运行核心仅在会话投影中发布 `currentValue`，
 * 可选目录来自进程级 `permissionPresets`，由 `permissionSelectionFrom` 合并。
 */
export function parsePermissionCurrent(value: unknown): string | null {
  let current: unknown = value
  for (let depth = 0; depth < MAX_NESTED_PROJECTION_DEPTH; depth += 1) {
    if (!isRecord(current)) return null
    if (typeof current.currentValue === 'string') {
      return boundedString(current.currentValue, 80)
    }
    if (isRecord(current.values) && current.values.permissions !== undefined) {
      const candidate = current.values.permissions
      return isRecord(candidate) ? boundedString(candidate.currentValue, 80) : null
    }
    if (!isRecord(current.projections)) return null
    current = current.projections
  }
  return null
}

/** 校验进程级权限预设目录；空目录或包含残缺项时返回 null，避免展示半份选项。 */
export function parsePermissionCatalog(value: unknown): readonly PermissionPresetOption[] | null {
  if (!isRecord(value)) return null
  const options = parseStrictArray(
    value.options,
    MAX_PERMISSION_PRESETS,
    parsePermissionPresetOption,
  )
  return options !== null && options.length > 0 ? options : null
}

/**
 * 合并当前会话权限值与进程级可选目录。
 * 任一侧缺失返回 null；当前值不在目录中时（如 `custom`）仅作展示，不额外捏造切换项。
 */
export function permissionSelectionFrom(
  currentValue: string | null,
  catalog: readonly PermissionPresetOption[] | null,
): PermissionSelection | null {
  if (currentValue === null || catalog === null) return null
  return { currentValue, options: catalog }
}

/** 将纯 ASCII kebab-case 预设机器名格式化为标题式名称；其他名称原样返回。 */
export function displayPresetName(name: string): string {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/u.test(name)) return name
  return name
    .split('-')
    .map(segment => `${segment.charAt(0).toUpperCase()}${segment.slice(1)}`)
    .join(' ')
}

/**
 * 计算权限预设的展示名称：当核心未覆盖默认键名时使用中文产品文案，
 * 若部署自定义了名称则保留核心给出的名称。
 */
export function permissionPresetLabel(value: string, name: string): string {
  const builtinLabel = BUILTIN_PRESET_LABELS.get(value)
  if (builtinLabel !== undefined && name === value) return builtinLabel
  return displayPresetName(name)
}

/** 返回权限预设的说明文本：优先核心下发的描述，缺失时回退内置中文说明。 */
export function permissionPresetDescription(option: PermissionPresetOption): string | undefined {
  return option.description ?? PERMISSION_PRESET_DESCRIPTIONS.get(option.value)
}

/** 解析权限切换命令的返回值：成功返回 null，失败返回面向用户的中文错误文案。 */
export function permissionCommandError(value: unknown): string | null {
  if (!isRecord(value) || !isRecord(value.result)) return '权限切换暂不可用'
  if (value.result.kind === 'success') return null
  if (value.result.kind === 'error' && typeof value.result.text === 'string') {
    return value.result.text
  }
  return '运行核心返回了无效的权限切换结果'
}
