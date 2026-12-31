/**
 * 数据库模型访问策略模块：归一化连接级访问档位与表级权限规则，合并会话临时提权，
 * 并计算具体库表或操作在运行时的生效权限集合。
 * 运行在后台 Runtime，纯策略计算无外部状态或资源占用。
 */
import type {
  DatabaseAgentAccess,
  DatabaseAgentAccessMode,
  DatabaseEngine,
  DatabasePermissionFlags,
  DatabasePermissionKey,
  DatabaseStatementTarget,
  DatabaseTablePermission,
} from '../types.d.ts'
import { isSystemSchema, isSystemTable, quoteIdentifier } from './dialect.ts'

export { isSystemSchema }

/** MySQL / MariaDB 系统库名称集合，保留导出以兼容既有单元测试引用。 */
export const SYSTEM_SCHEMAS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys'])

/** 用户在单次调用或当前会话内批准的临时业务表提权载荷；仅驻留内存，不修改持久化配置。 */
export interface DatabasePermissionElevation {
  mode?: DatabaseAgentAccessMode
  connectionPermissions?: DatabasePermissionFlags
  targets?: readonly DatabaseTablePermission[]
}

const ALL_PERMISSION_KEYS: readonly DatabasePermissionKey[] = [
  'select',
  'insert',
  'update',
  'delete',
  'ddl',
]

const OPERATION_LABELS: Readonly<Record<DatabasePermissionKey, string>> = {
  select: '查询（SELECT / 结构）',
  insert: '新增（INSERT）',
  update: '修改（UPDATE）',
  delete: '删除（DELETE）',
  ddl: '结构变更（DDL）',
}

const MODE_ORDER: Readonly<Record<DatabaseAgentAccessMode, number>> = {
  readonly: 0,
  readwrite: 1,
  full: 2,
}

const MODE_PRESETS: Readonly<Record<DatabaseAgentAccessMode, DatabasePermissionFlags>> =
  Object.freeze({
    readonly: Object.freeze({
      select: true,
      insert: false,
      update: false,
      delete: false,
      ddl: false,
    }),
    readwrite: Object.freeze({
      select: true,
      insert: true,
      update: true,
      delete: true,
      ddl: false,
    }),
    full: Object.freeze({
      select: true,
      insert: true,
      update: true,
      delete: true,
      ddl: true,
    }),
  })

const NONE_FLAGS: Readonly<DatabasePermissionFlags> = Object.freeze({
  select: false,
  insert: false,
  update: false,
  delete: false,
  ddl: false,
})

function emptyFlags(): DatabasePermissionFlags {
  return { ...NONE_FLAGS }
}

function intersectFlags(
  ceiling: DatabasePermissionFlags,
  candidate: DatabasePermissionFlags,
): DatabasePermissionFlags {
  return {
    select: ceiling.select && candidate.select,
    insert: ceiling.insert && candidate.insert,
    update: ceiling.update && candidate.update,
    delete: ceiling.delete && candidate.delete,
    ddl: ceiling.ddl && candidate.ddl,
  }
}

function mergeFlags(
  base: DatabasePermissionFlags,
  extra: DatabasePermissionFlags | undefined,
): DatabasePermissionFlags {
  if (!extra) return base
  return {
    select: base.select || extra.select,
    insert: base.insert || extra.insert,
    update: base.update || extra.update,
    delete: base.delete || extra.delete,
    ddl: base.ddl || extra.ddl,
  }
}

function promoteMode(
  current: DatabaseAgentAccessMode,
  requested: DatabaseAgentAccessMode | undefined,
): DatabaseAgentAccessMode {
  if (!requested) return current
  return MODE_ORDER[requested] > MODE_ORDER[current] ? requested : current
}

function inferLegacyMode(flags: DatabasePermissionFlags): DatabaseAgentAccessMode {
  if (flags.ddl) return 'full'
  if (flags.insert || flags.update || flags.delete) return 'readwrite'
  return 'readonly'
}

function ruleLookupKey(schema: string, table: string): string {
  return `${schema.toLowerCase()}\0${table.toLowerCase()}`
}

function findMatchingRule(
  rules: readonly DatabaseTablePermission[] | undefined,
  schema: string,
  table: string,
): DatabaseTablePermission | undefined {
  if (!rules || rules.length === 0) return undefined
  const lowerSchema = schema.toLowerCase()
  const lowerTable = table.toLowerCase()
  const exact = rules.find(
    rule => rule.schema.toLowerCase() === lowerSchema && rule.table.toLowerCase() === lowerTable,
  )
  if (exact) return exact
  return rules.find(rule => rule.schema.toLowerCase() === lowerSchema && rule.table === '*')
}

function parseFlagObject(raw: unknown, fallback: DatabasePermissionFlags): DatabasePermissionFlags {
  if (raw === undefined) return { ...fallback }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('数据库权限开关格式无效')
  }
  const record = raw as Record<string, unknown>
  const parsed: DatabasePermissionFlags = { ...fallback }
  for (const key of ALL_PERMISSION_KEYS) {
    if (!(key in record)) continue
    if (typeof record[key] !== 'boolean') {
      throw new Error(`权限开关 ${key} 必须是布尔值`)
    }
    parsed[key] = record[key]
  }
  return parsed
}

function parseTableRule(
  raw: unknown,
  mode: DatabaseAgentAccessMode,
  engine: DatabaseEngine,
): DatabaseTablePermission {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('表级权限规则必须是对象')
  }
  const record = raw as Record<string, unknown>
  if (typeof record.schema !== 'string' || typeof record.table !== 'string') {
    throw new Error('表级权限规则必须指定数据库和表名称')
  }
  const schema = record.schema.trim()
  const table = record.table.trim()
  quoteIdentifier(schema, engine)
  if (isSystemSchema(schema, engine)) {
    throw new Error(`表级权限规则不能针对系统库：${schema}`)
  }
  if (table !== '*') {
    quoteIdentifier(table, engine)
    if (isSystemTable(table, engine)) {
      throw new Error(`表级权限规则不能针对系统保留表：${table}`)
    }
  }
  const ceiling = permissionsForMode(mode)
  const flags = intersectFlags(ceiling, parseFlagObject(record, ceiling))
  return { schema, table, ...flags }
}

function resolveRequestedMode(record: Record<string, unknown>): DatabaseAgentAccessMode {
  if (record.mode === undefined) {
    const legacyBase = permissionsForMode(
      record.defaultPermissions === undefined ? 'readonly' : 'full',
    )
    return inferLegacyMode(parseFlagObject(record.defaultPermissions, legacyBase))
  }
  if (typeof record.mode !== 'string' || !Object.hasOwn(MODE_ORDER, record.mode)) {
    throw new Error('数据库模型访问档位无效')
  }
  return record.mode as DatabaseAgentAccessMode
}

/** 返回指定模型访问档位所允许的最大权限开关副本。 */
export function permissionsForMode(mode: DatabaseAgentAccessMode): DatabasePermissionFlags {
  return { ...MODE_PRESETS[mode] }
}

/** 合并两份临时提权，保留较高档位、连接级权限并集以及每张表的权限并集。 */
export function mergePermissionElevations(
  left: DatabasePermissionElevation | undefined,
  right: DatabasePermissionElevation | undefined,
): DatabasePermissionElevation | undefined {
  if (!left) return right
  if (!right) return left
  const mergedTargets = new Map<string, DatabaseTablePermission>()
  for (const rule of [...(left.targets ?? []), ...(right.targets ?? [])]) {
    const key = ruleLookupKey(rule.schema, rule.table)
    const prior = mergedTargets.get(key)
    mergedTargets.set(
      key,
      prior ? { schema: rule.schema, table: rule.table, ...mergeFlags(prior, rule) } : rule,
    )
  }
  const combinedMode = promoteMode(left.mode ?? 'readonly', right.mode)
  const hasConnectionPerms = Boolean(left.connectionPermissions || right.connectionPermissions)
  return {
    ...(combinedMode === 'readonly' ? {} : { mode: combinedMode }),
    ...(hasConnectionPerms
      ? {
          connectionPermissions: mergeFlags(
            left.connectionPermissions ?? emptyFlags(),
            right.connectionPermissions,
          ),
        }
      : {}),
    ...(mergedTargets.size > 0 ? { targets: [...mergedTargets.values()] } : {}),
  }
}

/** 判断连接是否处于全开放档位且未配置表级覆盖规则（可走通用完整 SQL 执行通道）。 */
export function hasUnrestrictedAgentAccess(access: DatabaseAgentAccess): boolean {
  return access.enabled && access.mode === 'full' && access.tableRules.length === 0
}

/**
 * 校验并归一化持久化或用户提交的模型访问配置；缺省时默认关闭且为只读档位。
 * @throws 字段类型无效、档位未知、规则数超过 200、存在重复或命中系统库/系统表时抛出。
 */
export function normalizeAgentAccess(
  value?: unknown,
  engine: DatabaseEngine = 'mysql',
): DatabaseAgentAccess {
  if (value === undefined || value === null) {
    return { enabled: false, mode: 'readonly', tableRules: [] }
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('模型访问配置必须是对象')
  }
  const record = value as Record<string, unknown>
  if (typeof record.enabled !== 'boolean') {
    throw new Error('模型访问总开关必须是布尔值')
  }
  const mode = resolveRequestedMode(record)
  if (!Array.isArray(record.tableRules) || record.tableRules.length > 200) {
    throw new Error('表级权限规则必须是列表且最多 200 条')
  }
  const deduplicated = new Set<string>()
  const tableRules = record.tableRules.map(item => {
    const parsed = parseTableRule(item, mode, engine)
    const key = ruleLookupKey(parsed.schema, parsed.table)
    if (deduplicated.has(key)) {
      throw new Error(`表级权限规则重复：${parsed.schema}.${parsed.table}`)
    }
    deduplicated.add(key)
    return parsed
  })
  return { enabled: record.enabled, mode, tableRules }
}

/* oxlint-disable max-params -- 既有五参公开契约，兼容策略模块与单测按位置调用。 */
/**
 * 解析具体库表最终生效的五项权限：精确表规则 > 整库通配规则 > 档位上限，再叠加临时提权。
 * 系统库与系统保留表始终返回全拒绝，不受任何提权影响。
 */
export function resolveTablePermissions(
  access: DatabaseAgentAccess,
  schema: string,
  table: string,
  elevation?: DatabasePermissionElevation,
  engine: DatabaseEngine = 'mysql',
): DatabasePermissionFlags {
  if (!access.enabled || isSystemSchema(schema, engine) || isSystemTable(table, engine)) {
    return emptyFlags()
  }
  const ceiling = permissionsForMode(promoteMode(access.mode, elevation?.mode))
  const configured = findMatchingRule(access.tableRules, schema, table)
  const base = configured ? intersectFlags(ceiling, configured) : ceiling
  const withConn = mergeFlags(base, elevation?.connectionPermissions)
  const elevatedTarget = findMatchingRule(elevation?.targets, schema, table)
  return mergeFlags(withConn, elevatedTarget)
}
/* oxlint-enable max-params */

/**
 * 校验连接级访问档位（及临时提权）是否允许执行指定操作类别。
 * @throws 连接未开放模型访问或档位不允许该操作时抛出 `PERMISSION_DENIED` 错误。
 */
export function assertOperationPermitted(
  access: DatabaseAgentAccess,
  operation: DatabasePermissionKey,
  elevation?: DatabasePermissionElevation,
): void {
  if (!access.enabled) {
    throw new Error('PERMISSION_DENIED：当前连接未开放给模型调用')
  }
  const effective = mergeFlags(
    permissionsForMode(promoteMode(access.mode, elevation?.mode)),
    elevation?.connectionPermissions,
  )
  if (!effective[operation]) {
    throw new Error(`PERMISSION_DENIED：当前连接的模型访问档位不允许${OPERATION_LABELS[operation]}`)
  }
}

/** 筛出未获授权的业务表目标以驱动权限提权协商；系统库与系统保留表留给硬边界直接拦截。 */
export function deniedTargets(
  access: DatabaseAgentAccess,
  targets: readonly DatabaseStatementTarget[],
  elevation?: DatabasePermissionElevation,
  engine: DatabaseEngine = 'mysql',
): DatabaseStatementTarget[] {
  if (!access.enabled) return [...targets]
  return targets.filter(target => {
    if (isSystemSchema(target.schema, engine) || isSystemTable(target.table, engine)) {
      return false
    }
    const flags = resolveTablePermissions(access, target.schema, target.table, elevation, engine)
    return !flags[target.operation]
  })
}

/** 判断在结构发现阶段是否允许向模型暴露指定业务命名空间（可叠加会话临时提权）。 */
export function canListSchema(
  access: DatabaseAgentAccess,
  schema: string,
  elevation?: DatabasePermissionElevation,
  engine: DatabaseEngine = 'mysql',
): boolean {
  if (!access.enabled || isSystemSchema(schema, engine)) return false
  if (!permissionsForMode(promoteMode(access.mode, elevation?.mode)).select) return false
  if (elevation?.connectionPermissions?.select) return true
  const lowerSchema = schema.toLowerCase()
  const hasElevatedSelect = elevation?.targets?.some(
    rule => rule.schema.toLowerCase() === lowerSchema && rule.select,
  )
  if (hasElevatedSelect) return true
  const wildcard = access.tableRules.find(
    rule => rule.schema.toLowerCase() === lowerSchema && rule.table === '*',
  )
  if (wildcard ? wildcard.select : true) return true
  return access.tableRules.some(
    rule => rule.schema.toLowerCase() === lowerSchema && rule.table !== '*' && rule.select,
  )
}

/**
 * 断言语句涉及的全部库表目标均满足连接策略与系统硬边界要求。
 * @throws 连接关闭、触及系统库/系统保留表或目标权限不足时立即抛出 `PERMISSION_DENIED`。
 */
export function assertTargetsPermitted(
  access: DatabaseAgentAccess,
  targets: readonly DatabaseStatementTarget[],
  elevation?: DatabasePermissionElevation,
  engine: DatabaseEngine = 'mysql',
): void {
  if (!access.enabled) {
    throw new Error('PERMISSION_DENIED：当前连接未开放给模型调用')
  }
  for (const target of targets) {
    if (isSystemSchema(target.schema, engine)) {
      throw new Error(`PERMISSION_DENIED：系统库 ${target.schema} 不允许模型访问`)
    }
    if (isSystemTable(target.table, engine)) {
      throw new Error(`PERMISSION_DENIED：系统保留表 ${target.table} 不允许模型访问`)
    }
    const flags = resolveTablePermissions(access, target.schema, target.table, elevation, engine)
    if (!flags[target.operation]) {
      const label = target.table === '*' ? `${target.schema}.*` : `${target.schema}.${target.table}`
      throw new Error(
        `PERMISSION_DENIED：当前连接的模型权限策略不允许对 ${label} 执行${OPERATION_LABELS[target.operation]}`,
      )
    }
  }
}

/** 生成当前会话临时提权的公开脱敏摘要，便于工具结果与轨迹区分静态策略和临时提权。 */
export function summarizePermissionElevation(elevation: DatabasePermissionElevation | undefined) {
  if (!elevation) return null
  return {
    ...(elevation.mode ? { mode: elevation.mode } : {}),
    ...(elevation.targets?.length
      ? {
          targets: elevation.targets.map(rule => ({
            schema: rule.schema,
            table: rule.table,
            select: rule.select,
            insert: rule.insert,
            update: rule.update,
            delete: rule.delete,
            ddl: rule.ddl,
          })),
        }
      : {}),
  }
}

/** 生成面向 `database_connections_list` 的脱敏模型访问策略摘要。 */
export function summarizeAgentAccess(access: DatabaseAgentAccess) {
  const modePerms = permissionsForMode(access.mode)
  return {
    enabled: access.enabled,
    mode: access.mode,
    mode_permissions: {
      select: modePerms.select,
      insert: modePerms.insert,
      update: modePerms.update,
      delete: modePerms.delete,
      ddl: modePerms.ddl,
    },
    table_rules: access.tableRules.map(rule => ({
      schema: rule.schema,
      table: rule.table,
      select: rule.select,
      insert: rule.insert,
      update: rule.update,
      delete: rule.delete,
      ddl: rule.ddl,
    })),
  }
}
