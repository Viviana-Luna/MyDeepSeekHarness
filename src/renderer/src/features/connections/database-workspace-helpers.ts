/**
 * 数据库工作区纯辅助函数：运行在 renderer，提供连接状态派生、系统库识别、
 * 多级对象缓存键构造、默认库/Schema 选举与 PostgreSQL 容错探测算法。无状态、无副作用。
 */
import type {
  DatabaseEngine,
  DatabaseProfile,
  DatabaseTable,
} from '../../../../../packages/connections/database/types.d.ts'

/** 单个数据库连接的实时可视状态。 */
export type DatabaseConnectionState =
  'disconnected' | 'connecting' | 'connected' | 'error' | 'disabled'

const SYSTEM_NAMESPACE_SET: ReadonlySet<string> = new Set([
  'information_schema',
  'pg_catalog',
  'pg_toast',
  'mysql',
  'performance_schema',
  'sys',
])

const STATE_LABELS: Record<DatabaseConnectionState, string> = {
  connected: '已连接',
  connecting: '连接中…',
  error: '连接异常',
  disabled: '已禁用',
  disconnected: '未连接',
}

const TABLE_KIND_LABELS: Record<DatabaseTable['kind'], string> = {
  table: '表',
  view: '视图',
  materialized_view: '物化视图',
}

/** 根据档案禁用态、结构是否已加载、运行中任务与错误派生实时连接可视状态。 */
export function resolveConnectionState(input: {
  profile: Pick<DatabaseProfile, 'id' | 'engine' | 'disabled'>
  view:
    | {
        catalogs?: string[] | null
        schemas?: string[] | null
        connectionError?: string | null
      }
    | undefined
  connectingId: string | null
  busyIds: readonly string[]
}): DatabaseConnectionState {
  if (input.profile.disabled) return 'disabled'
  const hasLoadedStructure =
    input.profile.engine === 'postgresql'
      ? Boolean(input.view?.catalogs)
      : Boolean(input.view?.schemas)
  // 结构已就绪后，后续查询或切表期间保持在线态，避免状态回闪并导致断开按钮消失。
  if (hasLoadedStructure) return 'connected'
  if (input.connectingId === input.profile.id || input.busyIds.includes(input.profile.id)) {
    return 'connecting'
  }
  if (input.view?.connectionError) return 'error'
  return 'disconnected'
}

/** 返回数据库连接可视状态对应的简短中文标签。 */
export function connectionStateLabel(state: DatabaseConnectionState): string {
  return STATE_LABELS[state]
}

/** 判断命名空间名称是否属于系统保留库，用于在侧栏树中以低对比度样式呈现。 */
export function isSystemDatabaseNamespace(name: string): boolean {
  return SYSTEM_NAMESPACE_SET.has(name.toLowerCase())
}

/** 生成表清单缓存键：PostgreSQL 通过 `catalog\0schema` 隔离同名 Schema，其余引擎直接用 Schema。 */
export function databaseTableCacheKey(schema: string, catalog?: string | null): string {
  return catalog ? `${catalog}\0${schema}` : schema
}

/** 将表、视图与物化视图类型枚举转换为中文展示文本。 */
export function tableKindLabel(kind: DatabaseTable['kind']): string {
  return TABLE_KIND_LABELS[kind]
}

/** 从带 Catalog 前缀的表缓存中提取当前 Catalog 对应的纯 Schema 映射表。 */
export function tablesBySchemaForCatalog(
  schemas: readonly string[] | null,
  tables: Readonly<Record<string, DatabaseTable[]>>,
  catalog: string | null,
): Record<string, DatabaseTable[]> {
  if (!schemas) return {}
  const extracted: Record<string, DatabaseTable[]> = {}
  for (const schema of schemas) {
    const bucket = tables[databaseTableCacheKey(schema, catalog)]
    if (bucket) extracted[schema] = bucket
  }
  return extracted
}

/** 按「上次选中 → 连接默认库 → 服务端返回列表」构造去重后的 PostgreSQL 探测候选序列。 */
export function orderPostgresCatalogCandidates(input: {
  catalogs: readonly string[]
  previous: string | null | undefined
  configured: string | null | undefined
}): string[] {
  const validSet = new Set(input.catalogs)
  const visited = new Set<string>()
  const result: string[] = []
  const pushCandidate = (candidate: string | null | undefined) => {
    if (!candidate || !validSet.has(candidate) || visited.has(candidate)) return
    visited.add(candidate)
    result.push(candidate)
  }
  pushCandidate(input.previous)
  pushCandidate(input.configured)
  for (const catalog of input.catalogs) pushCandidate(catalog)
  return result
}

/** 选出首选的 PostgreSQL 物理数据库名称；列表为空时返回 null。 */
export function pickDefaultCatalog(input: {
  catalogs: readonly string[]
  previous: string | null | undefined
  configured: string | null | undefined
}): string | null {
  return orderPostgresCatalogCandidates(input)[0] ?? null
}

/** 按引擎策略选出默认展示的 Schema（优先复用上次选中，再考虑默认库或 `public`）。 */
export function pickDefaultSchema(input: {
  engine: DatabaseEngine
  schemas: readonly string[]
  previous: string | null | undefined
  configured: string | null | undefined
}): string | null {
  const { engine, schemas, previous, configured } = input
  if (previous && schemas.includes(previous)) return previous
  if (engine !== 'postgresql' && configured && schemas.includes(configured)) return configured
  if (engine === 'postgresql' && schemas.includes('public')) return 'public'
  return schemas[0] ?? null
}

/** 格式化查询历史条目中的数据库/Schema 作用域后缀。 */
export function formatHistoryScopeLabel(entry: {
  readonly catalog?: string | null
  readonly schema: string | null
}): string {
  if (entry.catalog && entry.schema) return ` · ${entry.catalog}.${entry.schema}`
  const scope = entry.catalog ?? entry.schema
  return scope ? ` · ${scope}` : ''
}

/** 按结构与表的加载阶段返回表列表区域的空态提示文案。 */
export function emptyTableMessage(input: {
  busy: boolean
  structureLoaded: boolean
  hasTablesEntry: boolean
  hasSchema: boolean
}): string {
  if (input.busy) return '正在读取数据库对象…'
  if (!input.structureLoaded) return '连接后，在左侧展开数据库并选择表。'
  if (input.hasTablesEntry) return '此数据库没有可见的表。'
  return input.hasSchema ? '尚未读取此数据库的表。' : '此连接没有可访问的数据库。'
}

interface PostgresCatalogProbeResult {
  catalog: string | null
  schemas: string[] | null
  schema: string | null
  tables: DatabaseTable[]
  error: string | null
}

/** 依次探测 PostgreSQL 候选库，遇到无 CONNECT 权限库时自动跳过并保留首个错误供全失败时汇报。 */
export async function loadFirstAccessiblePostgresCatalog(input: {
  candidates: readonly string[]
  previousCatalog: string | null | undefined
  previousSchema: string | null | undefined
  configuredDatabase: string | null | undefined
  fetchSchemas: (catalog: string) => Promise<string[]>
  fetchTables: (catalog: string, schema: string) => Promise<DatabaseTable[]>
  messageOf: (error: unknown) => string
  signal?: AbortSignal
}): Promise<PostgresCatalogProbeResult> {
  const probeAt = async (
    index: number,
    firstFailure: string | null,
  ): Promise<PostgresCatalogProbeResult> => {
    if (input.signal?.aborted) {
      throw input.signal.reason ?? new DOMException('已取消', 'AbortError')
    }
    const candidate = input.candidates[index]
    if (!candidate) {
      return { catalog: null, schemas: null, schema: null, tables: [], error: firstFailure }
    }
    try {
      const schemas = await input.fetchSchemas(candidate)
      const schema = pickDefaultSchema({
        engine: 'postgresql',
        schemas,
        previous: input.previousCatalog === candidate ? input.previousSchema : null,
        configured: input.configuredDatabase,
      })
      const tables = schema ? await input.fetchTables(candidate, schema) : []
      return { catalog: candidate, schemas, schema, tables, error: null }
    } catch (cause) {
      if (input.signal?.aborted) throw cause
      return probeAt(index + 1, firstFailure ?? input.messageOf(cause))
    }
  }
  return probeAt(0, null)
}
