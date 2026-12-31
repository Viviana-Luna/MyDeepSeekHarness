/**
 * 设置中心 Host 数据投影与边界校验模块：在 renderer 将运行时返回的设置文档、模型目录、
 * 提供商列表、Agent 预设清单与凭据状态解析为可信强类型结构，并提供 Schemastery 枚举提取。
 * 纯数据转换模块，不持有外部连接或需要释放的资源。
 */
import type {
  ModelCatalogModel,
  ModelProviderGroup,
  ModelSelection,
} from '../../domain/session-controls.ts'
import { isRecord } from '../../../../shared/validation.ts'

/** 复用会话控制领域定义的繁忙时 Enter 键发送行为类型。 */
export type { BusyEnterBehavior } from '../../domain/session-controls.ts'

/** 单条主机设置路径变更操作：支持写入值或清除覆写项。 */
export type HostSettingsPathOperation =
  | {
      readonly op: 'set'
      readonly path: readonly string[]
      readonly value: unknown
    }
  | {
      readonly op: 'unset'
      readonly path: readonly string[]
    }

/** 单个设置命名空间声明的敏感路径元信息。 */
export interface HostSettingsSecret {
  readonly path: readonly string[]
  readonly set: boolean
}

/** 运行时返回的单个设置命名空间快照，包含生效值、基础层、用户层、Schema 与修订号。 */
export interface HostSettingsNamespace {
  readonly ns: string
  readonly schema: unknown
  readonly value: Record<string, unknown>
  readonly base?: Record<string, unknown>
  readonly user?: Record<string, unknown>
  readonly applies: 'live' | 'restart'
  readonly secrets: readonly HostSettingsSecret[]
  readonly revision: number
}

/** 完整的运行时设置文档描述，指示是否可写及是否存在持久化配置文件。 */
export interface HostSettingsDocument {
  readonly writable: boolean
  readonly hasDocument: boolean
  readonly namespaces: readonly HostSettingsNamespace[]
}

/** 运行时已装配的模型目录，包含可用提供商分组与加载失败摘要。 */
export interface HostModelCatalog {
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly { id: string; name: string; message: string }[]
}

/** 单个可配置或已激活的模型提供商描述。 */
export interface HostModelProvider {
  readonly provider: string
  readonly displayName: string
  readonly settingsNs: string
  readonly settingsPath: readonly string[]
  readonly active: boolean
  readonly declared?: boolean
}

/** 单个 Agent 预设清单条目。 */
export interface AgentPresetEntry {
  readonly id: string
  readonly trust: 'system' | 'user'
  readonly isDefault: boolean
  readonly name?: string
  readonly description?: string
  readonly broken?: string
}

/** 运行时返回的 Agent 预设总览与创作权限描述。 */
export interface AgentPresetRoster {
  readonly presets: readonly AgentPresetEntry[]
  readonly authorable: boolean
  readonly hasDocument: boolean
}

/** 本机单个凭据引用的脱敏配置状态（不含明文值）。 */
export interface CredentialState {
  readonly configured: boolean
  readonly source?: string
  readonly writable: boolean
}

const LIMITS = {
  namespaces: 256,
  secretsPerNamespace: 128,
  pathDepth: 24,
  modelsPerProvider: 512,
  providers: 128,
  presets: 128,
  credentials: 128,
  reasoningEfforts: 64,
  modalities: 8,
} as const

const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

function readRequiredString(value: unknown, maxLength = 1_024): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return null
  return value
}

function readOptionalString(value: unknown, maxLength = 1_024): string | undefined {
  if (value === undefined) return undefined
  return readRequiredString(value, maxLength) ?? undefined
}

function parseSegmentList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > LIMITS.pathDepth) return null
  const segments: string[] = []
  for (const item of value) {
    const segment = readRequiredString(item, 160)
    if (segment === null) return null
    segments.push(segment)
  }
  return segments
}

function parseList<T>(
  raw: unknown,
  maxItems: number,
  parseItem: (item: unknown) => T | null,
): T[] | null {
  if (!Array.isArray(raw) || raw.length > maxItems) return null
  const items: T[] = []
  for (const entry of raw) {
    const parsed = parseItem(entry)
    if (parsed === null) return null
    items.push(parsed)
  }
  return items
}

function parseSecretDescriptor(raw: unknown): HostSettingsSecret | null {
  if (!isRecord(raw) || typeof raw.set !== 'boolean') return null
  const path = parseSegmentList(raw.path)
  if (path === null) return null
  return { path, set: raw.set }
}

/** 校验并解析单个运行时设置命名空间对象；结构不合法或修订号越界时返回 null。 */
export function parseHostSettingsNamespace(value: unknown): HostSettingsNamespace | null {
  if (!isRecord(value)) return null
  if (value.applies !== 'live' && value.applies !== 'restart') return null
  if (!Number.isSafeInteger(value.revision) || Number(value.revision) < 0) return null

  const ns = readRequiredString(value.ns, 160)
  const secrets = parseList(value.secrets, LIMITS.secretsPerNamespace, parseSecretDescriptor)
  if (ns === null || secrets === null) return null

  return {
    ns,
    schema: value.schema,
    value: isRecord(value.value) ? value.value : {},
    ...(isRecord(value.base) ? { base: value.base } : {}),
    ...(isRecord(value.user) ? { user: value.user } : {}),
    applies: value.applies,
    secrets,
    revision: Number(value.revision),
  }
}

/** 校验并解析运行时 `describeSettings` 返回的完整设置文档；无效输入返回 null。 */
export function parseHostSettingsDocument(value: unknown): HostSettingsDocument | null {
  if (
    !isRecord(value) ||
    typeof value.writable !== 'boolean' ||
    typeof value.hasDocument !== 'boolean'
  ) {
    return null
  }
  const namespaces = parseList(value.namespaces, LIMITS.namespaces, parseHostSettingsNamespace)
  if (namespaces === null) return null
  return {
    writable: value.writable,
    hasDocument: value.hasDocument,
    namespaces,
  }
}

/** 按优先级顺序在设置文档中查找首个匹配的命名空间。 */
export function namespaceOf(
  document: HostSettingsDocument | null,
  ...names: readonly string[]
): HostSettingsNamespace | undefined {
  return document?.namespaces.find(item => names.includes(item.ns))
}

/** 沿属性路径安全读取嵌套对象字段，仅访问自有属性以防原型链污染。 */
export function valueAtPath(value: unknown, path: readonly string[]): unknown {
  let cursor = value
  for (const segment of path) {
    if (!isRecord(cursor) || !Object.hasOwn(cursor, segment)) return undefined
    cursor = cursor[segment]
  }
  return cursor
}

function parseReasoningEffort(raw: unknown): {
  readonly id: string
  readonly name: string
  readonly description?: string
} | null {
  if (!isRecord(raw)) return null
  const id = readRequiredString(raw.id, 160)
  const name = readRequiredString(raw.name, 240)
  if (id === null || name === null) return null
  const description = readOptionalString(raw.description, 1_000)
  return { id, name, ...(description === undefined ? {} : { description }) }
}

function parseReasoningSpec(value: unknown): ModelCatalogModel['reasoning'] | undefined {
  if (!isRecord(value)) return undefined
  const efforts = parseList(value.efforts, LIMITS.reasoningEfforts, parseReasoningEffort)
  if (efforts === null) return undefined
  const defaultEffort = readOptionalString(value.defaultEffort, 160)
  return { efforts, ...(defaultEffort === undefined ? {} : { defaultEffort }) }
}

function parseInputModalities(value: unknown): readonly ('text' | 'image')[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > LIMITS.modalities) {
    return undefined
  }
  const unique: ('text' | 'image')[] = []
  for (const item of value) {
    if ((item === 'text' || item === 'image') && !unique.includes(item)) {
      unique.push(item)
    }
  }
  return unique.length > 0 ? unique : undefined
}

function parseCatalogModel(raw: unknown): ModelCatalogModel | null {
  if (!isRecord(raw)) return null
  const id = readRequiredString(raw.id, 320)
  const name = readRequiredString(raw.name, 320)
  if (id === null || name === null) return null

  const reasoning = raw.reasoning === undefined ? undefined : parseReasoningSpec(raw.reasoning)
  if (raw.reasoning !== undefined && reasoning === undefined) return null

  const description = readOptionalString(raw.description, 1_000)
  const inputModalities =
    raw.inputModalities === undefined ? undefined : parseInputModalities(raw.inputModalities)
  return {
    id,
    name,
    ...(description === undefined ? {} : { description }),
    ...(inputModalities === undefined ? {} : { inputModalities }),
    ...(reasoning === undefined ? {} : { reasoning }),
  }
}

function parseCatalogGroup(raw: unknown): ModelProviderGroup | null {
  if (!isRecord(raw)) return null
  const id = readRequiredString(raw.id, 160)
  const name = readRequiredString(raw.name, 240)
  const models = parseList(raw.models, LIMITS.modelsPerProvider, parseCatalogModel)
  if (id === null || name === null || models === null) return null
  return { id, name, models }
}

function parseCatalogFailure(
  raw: unknown,
): { readonly id: string; readonly name: string; readonly message: string } | null {
  if (!isRecord(raw)) return null
  const id = readRequiredString(raw.id, 160)
  const name = readRequiredString(raw.name, 240)
  const message = readRequiredString(raw.message, 2_000)
  if (id === null || name === null || message === null) return null
  return { id, name, message }
}

/** 校验并解析运行时返回的模型目录（提供商分组与失败清单）。 */
export function parseHostModelCatalog(value: unknown): HostModelCatalog | null {
  if (!isRecord(value)) return null
  const groups = parseList(value.groups, LIMITS.providers, parseCatalogGroup)
  const failures = parseList(value.failures, LIMITS.providers, parseCatalogFailure)
  if (groups === null || failures === null) return null
  return { groups, failures }
}

function parseProviderEntry(raw: unknown): HostModelProvider | null {
  if (!isRecord(raw) || typeof raw.active !== 'boolean') return null
  const provider = readRequiredString(raw.provider, 160)
  const displayName = readRequiredString(raw.displayName, 240)
  const settingsNs =
    typeof raw.settingsNs === 'string' && raw.settingsNs.length <= 160 ? raw.settingsNs : null
  const settingsPath = parseSegmentList(raw.settingsPath)
  if (provider === null || displayName === null || settingsNs === null || settingsPath === null) {
    return null
  }
  return {
    provider,
    displayName,
    settingsNs,
    settingsPath,
    active: raw.active,
    ...(typeof raw.declared === 'boolean' ? { declared: raw.declared } : {}),
  }
}

/** 校验并解析运行时返回的模型提供商清单。 */
export function parseHostModelProviders(value: unknown): HostModelProvider[] | null {
  if (!isRecord(value)) return null
  return parseList(value.providers, LIMITS.providers, parseProviderEntry)
}

/** 校验并解析默认模型选择二元组及可选推理档位。 */
export function parseModelSelection(value: unknown): ModelSelection | null {
  if (!isRecord(value)) return null
  const provider = readRequiredString(value.provider, 160)
  const model = readRequiredString(value.model, 320)
  if (provider === null || model === null) return null
  const reasoningEffort = readOptionalString(value.reasoningEffort, 160)
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
}

function resolvePresetTrust(record: Record<string, unknown>): 'system' | 'user' | null {
  if (record.trust !== undefined) {
    return record.trust === 'system' || record.trust === 'user' ? record.trust : null
  }
  // 0.3.0 预设清单改用 `source`（'shipped' | 'user'）表达来源，省略时默认为内置预设。
  if (record.source === 'user') return 'user'
  if (record.source === 'shipped' || record.source === undefined) return 'system'
  return null
}

function parsePresetEntry(raw: unknown): AgentPresetEntry | null {
  if (!isRecord(raw) || typeof raw.isDefault !== 'boolean') return null
  const id = readRequiredString(raw.id, 160)
  const trust = resolvePresetTrust(raw)
  if (id === null || trust === null) return null
  const name = readOptionalString(raw.name, 240)
  const description = readOptionalString(raw.description, 4_000)
  const broken = readOptionalString(raw.broken, 4_000)
  return {
    id,
    trust,
    isDefault: raw.isDefault,
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
    ...(broken === undefined ? {} : { broken }),
  }
}

/** 校验并解析运行时返回的 Agent 预设总览。 */
export function parseAgentPresetRoster(value: unknown): AgentPresetRoster | null {
  if (!isRecord(value) || typeof value.authorable !== 'boolean') return null
  if (value.hasDocument !== undefined && typeof value.hasDocument !== 'boolean') return null
  const presets = parseList(value.presets, LIMITS.presets, parsePresetEntry)
  if (presets === null) return null
  return {
    presets,
    authorable: value.authorable,
    hasDocument: typeof value.hasDocument === 'boolean' ? value.hasDocument : true,
  }
}

/** 校验并解析本机凭据状态映射，拒绝不符合环境变量命名规范的伪造引用键。 */
export function parseCredentialStates(value: unknown): Record<string, CredentialState> | null {
  if (!isRecord(value) || !isRecord(value.credentials)) return null
  const pairs = Object.entries(value.credentials)
  if (pairs.length > LIMITS.credentials) return null

  const states: Record<string, CredentialState> = {}
  for (const [reference, entry] of pairs) {
    if (
      !CREDENTIAL_REF_PATTERN.test(reference) ||
      !isRecord(entry) ||
      typeof entry.configured !== 'boolean' ||
      typeof entry.writable !== 'boolean'
    ) {
      return null
    }
    const source = readOptionalString(entry.source, 120)
    states[reference] = {
      configured: entry.configured,
      writable: entry.writable,
      ...(source === undefined ? {} : { source }),
    }
  }
  return states
}

interface SchemaTraversalFrame {
  readonly node: unknown
  readonly insideField: boolean
  readonly dereference: boolean
}

function dereferenceSchemaNode(candidate: unknown, refs: Record<string, unknown> | null): unknown {
  if (refs === null || (typeof candidate !== 'number' && typeof candidate !== 'string')) {
    return candidate
  }
  const refKey = String(candidate)
  return Object.hasOwn(refs, refKey) ? refs[refKey] : candidate
}

function collectLiteralsFromRecord(record: Record<string, unknown>, target: Set<string>): void {
  for (const singleKey of ['value', 'const', 'literal'] as const) {
    if (typeof record[singleKey] === 'string') target.add(record[singleKey])
  }
  for (const listKey of ['values', 'enum'] as const) {
    const list = record[listKey]
    if (!Array.isArray(list)) continue
    for (const candidate of list) {
      if (typeof candidate === 'string') target.add(candidate)
    }
  }
}

function pushRecordChildren(options: {
  readonly record: Record<string, unknown>
  readonly field: string
  readonly insideField: boolean
  readonly hasRefs: boolean
  readonly stack: SchemaTraversalFrame[]
}): void {
  const { record, field, insideField, hasRefs, stack } = options
  const entries = Object.entries(record)
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const [key, child] = entries[index]!
    // 引用图模式下跳过 meta.default 等展示元数据，避免把非选项示例值混入枚举列表。
    if (hasRefs && key === 'meta') continue
    if (key === 'dict' || key === 'properties') {
      if (!isRecord(child)) continue
      const propEntries = Object.entries(child)
      for (let pIndex = propEntries.length - 1; pIndex >= 0; pIndex -= 1) {
        const [propName, propSchema] = propEntries[pIndex]!
        stack.push({
          node: propSchema,
          insideField: insideField || propName === field,
          dereference: hasRefs,
        })
      }
      continue
    }
    const shouldDeref =
      hasRefs && (key === 'sKey' || key === 'inner' || key === 'list' || key === field)
    stack.push({
      node: child,
      insideField: insideField || key === field,
      dereference: shouldDeref,
    })
  }
}

/**
 * 从 Schemastery 序列化信封中提取指定字段的全部字符串枚举字面量。
 * 同时兼容顶层 `{ uid, refs }` 引用图与内联对象结构，并防御循环引用与共享节点。
 */
export function enumStringsAtField(schema: unknown, field: string): string[] {
  const refs = isRecord(schema) && isRecord(schema.refs) ? schema.refs : null
  const root = refs !== null && isRecord(schema) ? dereferenceSchemaNode(schema.uid, refs) : schema
  const visitedOutside = new Set<unknown>()
  const visitedInside = new Set<unknown>()
  const literals = new Set<string>()
  const stack: SchemaTraversalFrame[] = [{ node: root, insideField: false, dereference: false }]

  while (stack.length > 0) {
    const frame = stack.pop()!
    const current = frame.dereference ? dereferenceSchemaNode(frame.node, refs) : frame.node
    if (current === null || typeof current !== 'object') continue

    const visited = frame.insideField ? visitedInside : visitedOutside
    if (visited.has(current)) continue
    visited.add(current)

    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index -= 1) {
        stack.push({
          node: current[index],
          insideField: frame.insideField,
          dereference: frame.dereference,
        })
      }
      continue
    }

    const record = current as Record<string, unknown>
    if (frame.insideField) collectLiteralsFromRecord(record, literals)
    pushRecordChildren({
      record,
      field,
      insideField: frame.insideField,
      hasRefs: refs !== null,
      stack,
    })
  }

  return [...literals]
}

/** 读取指定命名空间中字符串类型的偏好字段，不存在或类型不符时返回 undefined。 */
export function preferenceOf(
  document: HostSettingsDocument | null,
  namespace: string,
  field: string,
): string | undefined {
  const value = namespaceOf(document, namespace)?.value[field]
  return typeof value === 'string' ? value : undefined
}

/** 设置中心内置核心命名空间集合，不归类到第三方扩展配置。 */
export const CORE_SETTINGS_NAMESPACES = new Set([
  'agent-default-model',
  'agent-presets',
  'locale',
  'permission',
  'permissionPresets',
  'ui-conversation',
  'ui-onboarding',
  'ui-theme',
])

/** 计算模型提供商对应的默认凭据环境变量名，优先采用配置对象声明的 `apiKeyEnv`。 */
export function providerKeyRef(provider: string, profile: unknown): string {
  if (isRecord(profile) && typeof profile.apiKeyEnv === 'string' && profile.apiKeyEnv) {
    return profile.apiKeyEnv
  }
  if (provider === 'deepseek-official') return 'DEEPSEEK_API_KEY'
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}_API_KEY`
}
