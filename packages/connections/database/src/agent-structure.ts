/**
 * 模型数据库结构发现准入与固定元数据查询构造模块：按引擎生成受权限约束的参数化查询，
 * 并对返回行实施二次纵深权限过滤与标准结构化投影，绝不接受任意外部 SQL。
 * 运行在后台 Runtime，纯逻辑模块无状态或持久资源。
 */
import type { DatabaseAgentAccess, DatabaseEngine, DatabaseStructureRequest } from '../types.d.ts'
import {
  canListSchema,
  isSystemSchema,
  permissionsForMode,
  resolveTablePermissions,
  type DatabasePermissionElevation,
} from './agent-policy.ts'
import { isSystemTable, quoteIdentifier, systemSchemasForEngine } from './dialect.ts'

/** 经过准入校验并携带 SQL 端权限过滤条件的结构读取执行计划。 */
export interface DatabaseStructurePlan {
  readonly sql: string
  readonly values: unknown[]
  readonly rows: number
  readonly schema: string | null
  readonly catalog?: string | null
  readonly postFilterSqlitePragma?: 'columns' | 'indexes'
}

/** 结构结果过滤附加参数；兼容旧版直接传入提权对象或具名配置对象两种调用方式。 */
export type StructureFilterOptions =
  | DatabasePermissionElevation
  | {
      readonly elevation?: DatabasePermissionElevation
      readonly engine?: DatabaseEngine
    }

interface StructureQueryContext {
  readonly access: DatabaseAgentAccess
  readonly engine: DatabaseEngine
  readonly limit: number
  readonly offset: number
  readonly elevation?: DatabasePermissionElevation
}

const VALID_ACTIONS = new Set<DatabaseStructureRequest['action']>([
  'databases',
  'schemas',
  'tables',
  'columns',
  'indexes',
])
const PG_TEMPLATE_DBS = new Set(['template0', 'template1'])

/** 将工具原始入参组装为携带分页偏移与上限的结构读取请求对象。 */
export function databaseStructureRequestFromArguments(args: {
  action: DatabaseStructureRequest['action']
  database?: string
  schema?: string
  table?: string
  offset: number
  limit: number
}): DatabaseStructureRequest {
  return {
    action: args.action,
    offset: args.offset,
    limit: args.limit,
    ...(args.database === undefined ? {} : { database: args.database }),
    ...(args.schema === undefined ? {} : { schema: args.schema }),
    ...(args.table === undefined ? {} : { table: args.table }),
  }
}

function validatePagingAndAction(request: DatabaseStructureRequest): void {
  const validOffset =
    Number.isSafeInteger(request.offset) && request.offset >= 0 && request.offset <= 1_000_000
  const validLimit = Number.isInteger(request.limit) && request.limit >= 1 && request.limit <= 100
  if (!VALID_ACTIONS.has(request.action) || !validOffset || !validLimit) {
    throw new Error('结构读取动作或分页参数无效')
  }
}

function validateCatalogBoundary(database: string, engine: DatabaseEngine): void {
  if (database !== database.trim()) throw new Error('database 参数不能包含首尾空白')
  quoteIdentifier(database, engine)
  if (engine === 'sqlite' && database !== 'main') {
    throw new Error('SQLite 本地数据库仅包含 main 命名空间')
  }
  if (engine === 'postgresql' && PG_TEMPLATE_DBS.has(database.toLowerCase())) {
    throw new Error('PERMISSION_DENIED：系统模板库不允许模型访问')
  }
  if (engine !== 'postgresql' && isSystemSchema(database, engine)) {
    throw new Error(`PERMISSION_DENIED：系统库 ${database} 不允许模型读取`)
  }
}

function validateSchemaBoundary(request: DatabaseStructureRequest, engine: DatabaseEngine): void {
  if (typeof request.schema !== 'string') {
    throw new Error(`执行 ${request.action} 结构读取时必须提供 schema 参数`)
  }
  if (request.schema !== request.schema.trim()) throw new Error('schema 参数不能包含首尾空白')
  if (
    engine !== 'postgresql' &&
    request.database !== undefined &&
    request.database !== request.schema
  ) {
    throw new Error('当前引擎下 database 与 schema 指向同一个命名空间，不能同时传入不同名称')
  }
  quoteIdentifier(request.schema, engine)
  if (engine === 'sqlite' && request.schema !== 'main') {
    throw new Error('SQLite 本地数据库仅包含 main 命名空间')
  }
  if (isSystemSchema(request.schema, engine)) {
    throw new Error(`PERMISSION_DENIED：系统库 ${request.schema} 不允许模型读取`)
  }
}

/**
 * 校验结构读取请求的参数完备性、分页边界与系统库硬隔离，必须在任何权限提权弹窗前执行。
 * @throws 参数缺失、包含首尾空白、越界或指向系统库/模板库/系统保留表时抛出。
 */
export function assertStructureRequestValid(
  request: DatabaseStructureRequest,
  engine: DatabaseEngine = 'mysql',
): void {
  validatePagingAndAction(request)
  if (request.database !== undefined) validateCatalogBoundary(request.database, engine)
  if (request.action === 'databases') {
    if (
      request.database !== undefined ||
      request.schema !== undefined ||
      request.table !== undefined
    ) {
      throw new Error('列出数据库实例时不接受库表定位参数')
    }
    return
  }
  if (request.action === 'schemas') {
    if (request.schema !== undefined || request.table !== undefined) {
      throw new Error('列出数据库时不接受库表定位参数')
    }
    if (engine !== 'postgresql' && request.database !== undefined) {
      throw new Error('当前引擎列出数据库时不接受 database 参数')
    }
    return
  }
  validateSchemaBoundary(request, engine)
  if (request.action === 'tables') {
    if (request.table !== undefined) throw new Error('列出数据表时不接受 table 参数')
    return
  }
  if (typeof request.table !== 'string') {
    throw new Error(`执行 ${request.action} 结构读取时必须同时提供 schema 和 table 参数`)
  }
  if (request.table !== request.table.trim()) throw new Error('table 参数不能包含首尾空白')
  quoteIdentifier(request.table, engine)
  if (isSystemTable(request.table, engine)) {
    throw new Error(`PERMISSION_DENIED：系统保留表 ${request.table} 不允许模型读取`)
  }
}

function buildPlaceholders(count: number, engine: DatabaseEngine, startIndex = 1): string {
  if (engine === 'postgresql') {
    return Array.from({ length: count }, (_, idx) => `$${startIndex + idx}`).join(',')
  }
  return Array.from({ length: count }, () => '?').join(',')
}

function hasAnyReadGrant(
  access: DatabaseAgentAccess,
  elevation?: DatabasePermissionElevation,
): boolean {
  return (
    permissionsForMode(access.mode).select ||
    Boolean(elevation?.connectionPermissions?.select) ||
    access.tableRules.some(rule => rule.select) ||
    Boolean(elevation?.targets?.some(rule => rule.select))
  )
}

function hasElevatedSchemaRead(
  elevation: DatabasePermissionElevation | undefined,
  schema: string,
): boolean {
  if (elevation?.connectionPermissions?.select) return true
  const lower = schema.toLowerCase()
  return Boolean(
    elevation?.targets?.some(rule => rule.schema.toLowerCase() === lower && rule.select),
  )
}

function buildDatabasesSql(ctx: StructureQueryContext): { sql: string; values: unknown[] } {
  if (ctx.engine !== 'postgresql') return buildSchemasSql(ctx)
  if (!hasAnyReadGrant(ctx.access, ctx.elevation)) {
    throw new Error('PERMISSION_DENIED：当前连接的模型权限策略未开放任何数据库读取权限')
  }
  const sql = [
    'SELECT datname FROM pg_catalog.pg_database',
    "WHERE datistemplate = false AND datallowconn = true AND LOWER(datname) NOT IN ('template0', 'template1')",
    "AND (pg_catalog.has_database_privilege(oid, 'CONNECT') OR datname = pg_catalog.current_database())",
    "ORDER BY CASE WHEN datname = 'postgres' THEN 1 ELSE 0 END, datname LIMIT $1 OFFSET $2",
  ].join(' ')
  return { sql, values: [ctx.limit + 1, ctx.offset] }
}

function collectAllowedSchemaWhitelist(
  access: DatabaseAgentAccess,
  elevation: DatabasePermissionElevation | undefined,
): string[] {
  const candidates = [
    ...access.tableRules.filter(rule => rule.select),
    ...(elevation?.targets ?? []).filter(rule => rule.select),
  ]
  return [...new Set(candidates.map(rule => rule.schema.toLowerCase()))]
}

function buildSchemasSql(ctx: StructureQueryContext): { sql: string; values: unknown[] } {
  const { access, engine, limit, offset, elevation } = ctx
  if (engine === 'sqlite') {
    if (!canListSchema(access, 'main', elevation, 'sqlite')) {
      throw new Error('PERMISSION_DENIED：当前连接的模型权限策略未开放任何数据库读取权限')
    }
    return { sql: "SELECT 'main' AS schema_name LIMIT ? OFFSET ?", values: [limit + 1, offset] }
  }
  const excluded = new Set(systemSchemasForEngine(engine))
  for (const rule of access.tableRules) {
    const blockedByWildcard =
      rule.table === '*' &&
      !rule.select &&
      !canListSchema(access, rule.schema, elevation, engine) &&
      !hasElevatedSchemaRead(elevation, rule.schema)
    if (blockedByWildcard) excluded.add(rule.schema.toLowerCase())
  }
  const values: unknown[] = [...excluded]
  const isPg = engine === 'postgresql'
  const col = isPg ? 'schema_name' : 'SCHEMA_NAME'
  let sql = isPg
    ? `SELECT ${col} FROM information_schema.schemata WHERE LOWER(${col}) NOT IN (${buildPlaceholders(values.length, engine)}) AND LOWER(${col}) NOT LIKE 'pg_temp_%' AND LOWER(${col}) NOT LIKE 'pg_toast_temp_%'`
    : `SELECT ${col} FROM information_schema.SCHEMATA WHERE LOWER(${col}) NOT IN (${buildPlaceholders(values.length, engine)})`
  if (!permissionsForMode(access.mode).select && !elevation?.connectionPermissions?.select) {
    const allowed = collectAllowedSchemaWhitelist(access, elevation)
    if (allowed.length === 0) {
      throw new Error('PERMISSION_DENIED：当前连接的模型权限策略未开放任何数据库读取权限')
    }
    sql += ` AND LOWER(${col}) IN (${buildPlaceholders(allowed.length, engine, values.length + 1)})`
    values.push(...allowed)
  }
  const orderCol = isPg ? col : `CAST(${col} AS BINARY)`
  const limitToken = isPg ? `$${values.length + 1}` : '?'
  const offsetToken = isPg ? `$${values.length + 2}` : '?'
  sql += ` ORDER BY ${orderCol} LIMIT ${limitToken} OFFSET ${offsetToken}`
  values.push(limit + 1, offset)
  return { sql, values }
}

function computeTableVisibility(
  ctx: StructureQueryContext,
  schema: string,
): { defaultSelect: boolean; denied: string[]; allowed: string[] } {
  const { access, engine, elevation } = ctx
  if (!canListSchema(access, schema, elevation, engine)) {
    throw new Error(`PERMISSION_DENIED：当前连接的模型权限策略不允许读取数据库 ${schema}`)
  }
  const lowerSchema = schema.toLowerCase()
  const wildcard = access.tableRules.find(
    rule => rule.schema.toLowerCase() === lowerSchema && rule.table === '*',
  )
  const exactRules = access.tableRules.filter(
    rule => rule.schema.toLowerCase() === lowerSchema && rule.table !== '*',
  )
  const elevatedSelects = (elevation?.targets ?? []).filter(
    rule => rule.schema.toLowerCase() === lowerSchema && rule.select,
  )
  const defaultSelect = Boolean(
    elevation?.connectionPermissions?.select ||
    elevatedSelects.some(rule => rule.table === '*') ||
    (wildcard ? wildcard.select : permissionsForMode(access.mode).select),
  )
  const elevatedSet = new Set(elevatedSelects.map(rule => rule.table.toLowerCase()))
  const denied = [
    ...new Set(
      exactRules
        .filter(rule => !rule.select && !elevatedSet.has(rule.table.toLowerCase()))
        .map(rule => rule.table.toLowerCase()),
    ),
  ]
  const allowed = [
    ...new Set(
      [...exactRules.filter(rule => rule.select), ...elevatedSelects].map(rule =>
        rule.table.toLowerCase(),
      ),
    ),
  ]
  return { defaultSelect, denied, allowed }
}

function appendVisibilityFilter(input: {
  sql: string
  values: unknown[]
  columnExpr: string
  engine: DatabaseEngine
  visibility: { defaultSelect: boolean; denied: string[]; allowed: string[] }
}): string {
  const { values, columnExpr, engine, visibility } = input
  if (visibility.defaultSelect && visibility.denied.length > 0) {
    const start = values.length + 1
    values.push(...visibility.denied)
    return `${input.sql} AND LOWER(${columnExpr}) NOT IN (${buildPlaceholders(visibility.denied.length, engine, start)})`
  }
  if (!visibility.defaultSelect) {
    const start = values.length + 1
    values.push(...visibility.allowed)
    return `${input.sql} AND LOWER(${columnExpr}) IN (${buildPlaceholders(visibility.allowed.length, engine, start)})`
  }
  return input.sql
}

function buildTablesSql(
  ctx: StructureQueryContext,
  schema: string,
): { sql: string; values: unknown[] } {
  const { engine, limit, offset } = ctx
  quoteIdentifier(schema, engine)
  const visibility = computeTableVisibility(ctx, schema)
  if (engine === 'sqlite') {
    const values: unknown[] = []
    const base =
      "SELECT name, CASE WHEN type = 'view' THEN 'VIEW' ELSE 'BASE TABLE' END AS table_type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'"
    const filtered = appendVisibilityFilter({
      sql: base,
      values,
      columnExpr: 'name',
      engine,
      visibility,
    })
    values.push(limit + 1, offset)
    return { sql: `${filtered} ORDER BY name LIMIT ? OFFSET ?`, values }
  }
  const isPg = engine === 'postgresql'
  const columnExpr = isPg ? 'table_name' : 'TABLE_NAME'
  const base = isPg
    ? "SELECT table_name, table_type FROM (SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = $1 UNION ALL SELECT c.relname AS table_name, 'MATERIALIZED VIEW' AS table_type FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'm' AND (pg_catalog.pg_has_role(c.relowner, 'USAGE') OR pg_catalog.has_table_privilege(c.oid, 'SELECT'))) t WHERE 1=1"
    : 'SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE CAST(TABLE_SCHEMA AS BINARY) = ?'
  const values: unknown[] = [schema]
  const filtered = appendVisibilityFilter({ sql: base, values, columnExpr, engine, visibility })
  const orderCol = isPg ? columnExpr : `CAST(${columnExpr} AS BINARY)`
  const limitToken = isPg ? `$${values.length + 1}` : '?'
  const offsetToken = isPg ? `$${values.length + 2}` : '?'
  values.push(limit + 1, offset)
  return {
    sql: `${filtered} ORDER BY ${orderCol} LIMIT ${limitToken} OFFSET ${offsetToken}`,
    values,
  }
}

function buildPgTableDetailSql(action: 'columns' | 'indexes'): string {
  if (action === 'columns') {
    return [
      'SELECT a.attname AS column_name,',
      'pg_catalog.format_type(a.atttypid, a.atttypmod) AS column_type,',
      "CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable,",
      "CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_index ix WHERE ix.indrelid = c.oid AND ix.indisprimary AND a.attnum = ANY((ix.indkey::int2[])[1:ix.indnkeyatts])) THEN 'PRI' ELSE '' END AS column_key",
      'FROM pg_catalog.pg_class c',
      'JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace',
      'JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid',
      "WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped",
      "AND (pg_catalog.pg_has_role(c.relowner, 'USAGE') OR pg_catalog.has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') OR pg_catalog.has_any_column_privilege(c.oid, 'SELECT, INSERT, UPDATE, REFERENCES'))",
      'ORDER BY a.attnum LIMIT $3 OFFSET $4',
    ].join(' ')
  }
  return [
    'SELECT i.relname AS index_name,',
    "COALESCE(a.attname, '(expr)') AS column_name,",
    'k.ord::text AS seq_in_index,',
    "CASE WHEN ix.indisunique THEN '0' ELSE '1' END AS non_unique",
    'FROM pg_catalog.pg_class t',
    'JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace',
    'JOIN pg_catalog.pg_index ix ON ix.indrelid = t.oid',
    'JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid',
    'JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true',
    'LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum',
    'WHERE n.nspname = $1 AND t.relname = $2 ORDER BY i.relname, k.ord LIMIT $3 OFFSET $4',
  ].join(' ')
}

function buildTableDetailSql(
  ctx: StructureQueryContext,
  action: 'columns' | 'indexes',
  schema: string | undefined,
  table: string | undefined,
): { sql: string; values: unknown[]; postFilterSqlitePragma?: 'columns' | 'indexes' } {
  const { access, engine, limit, offset, elevation } = ctx
  if (typeof schema !== 'string' || typeof table !== 'string') {
    throw new Error(`执行 ${action} 结构读取时必须同时提供 schema 和 table 参数`)
  }
  quoteIdentifier(schema, engine)
  quoteIdentifier(table, engine)
  if (!resolveTablePermissions(access, schema, table, elevation, engine).select) {
    throw new Error(`PERMISSION_DENIED：当前连接的模型权限策略不允许读取 ${schema}.${table} 的结构`)
  }
  if (engine === 'sqlite') {
    const quoted = quoteIdentifier(table, 'sqlite')
    return {
      sql: action === 'columns' ? `PRAGMA table_info(${quoted})` : `PRAGMA index_list(${quoted})`,
      values: [],
      postFilterSqlitePragma: action,
    }
  }
  if (engine === 'postgresql') {
    return { sql: buildPgTableDetailSql(action), values: [schema, table, limit + 1, offset] }
  }
  const sql =
    action === 'columns'
      ? 'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY FROM information_schema.COLUMNS WHERE CAST(TABLE_SCHEMA AS BINARY) = ? AND CAST(TABLE_NAME AS BINARY) = ? ORDER BY ORDINAL_POSITION LIMIT ? OFFSET ?'
      : 'SELECT INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX, NON_UNIQUE FROM information_schema.STATISTICS WHERE CAST(TABLE_SCHEMA AS BINARY) = ? AND CAST(TABLE_NAME AS BINARY) = ? ORDER BY CAST(INDEX_NAME AS BINARY), SEQ_IN_INDEX LIMIT ? OFFSET ?'
  return { sql, values: [schema, table, limit + 1, offset] }
}

/**
 * 按连接权限策略与引擎方言生成固定结构查询计划；系统库和未授权库表直接在 SQL 层排除。
 * @throws 连接关闭模型访问、请求非法或策略不允许读取该对象时抛出。
 */
export function databaseStructureQuery(
  access: DatabaseAgentAccess,
  request: DatabaseStructureRequest,
  elevation?: DatabasePermissionElevation,
  engine: DatabaseEngine = 'mysql',
): DatabaseStructurePlan {
  if (!access.enabled) throw new Error('PERMISSION_DENIED：当前连接未开放给模型调用')
  assertStructureRequestValid(request, engine)
  const ctx: StructureQueryContext = {
    access,
    engine,
    limit: request.limit,
    offset: request.offset,
    ...(elevation ? { elevation } : {}),
  }
  const catalog = engine === 'postgresql' ? (request.database ?? null) : null
  if (request.action === 'databases') {
    const built = buildDatabasesSql(ctx)
    return { ...built, rows: request.limit + 1, schema: null, catalog: null }
  }
  if (request.action === 'schemas') {
    const built = buildSchemasSql(ctx)
    return { ...built, rows: request.limit + 1, schema: null, catalog }
  }
  const schema = request.schema!
  if (request.action === 'tables') {
    const built = buildTablesSql(ctx, schema)
    return { ...built, rows: request.limit + 1, schema, catalog }
  }
  const built = buildTableDetailSql(ctx, request.action, schema, request.table)
  return {
    sql: built.sql,
    values: built.values,
    rows: engine === 'sqlite' ? 500 : request.limit + 1,
    schema,
    catalog,
    ...(built.postFilterSqlitePragma
      ? { postFilterSqlitePragma: built.postFilterSqlitePragma }
      : {}),
  }
}

function unwrapFilterOptions(options?: StructureFilterOptions): {
  elevation?: DatabasePermissionElevation
  engine: DatabaseEngine
} {
  if (!options) return { engine: 'mysql' }
  if ('engine' in options || 'elevation' in options) {
    const shaped = options as { elevation?: DatabasePermissionElevation; engine?: DatabaseEngine }
    return {
      engine: shaped.engine ?? 'mysql',
      ...(shaped.elevation ? { elevation: shaped.elevation } : {}),
    }
  }
  return { elevation: options as DatabasePermissionElevation, engine: 'mysql' }
}

/** 对结构查询返回行实施内存侧纵深二次过滤，消除不同排序规则大小写差异带来的泄露风险。 */
export function filterStructureRows(
  access: DatabaseAgentAccess,
  request: DatabaseStructureRequest,
  rows: (string | null)[][],
  options?: StructureFilterOptions,
): (string | null)[][] {
  const { elevation, engine } = unwrapFilterOptions(options)
  if (request.action === 'databases') {
    if (engine === 'postgresql') {
      return rows.filter(
        row => typeof row[0] === 'string' && !PG_TEMPLATE_DBS.has(row[0].toLowerCase()),
      )
    }
    return rows.filter(
      row => typeof row[0] === 'string' && canListSchema(access, row[0], elevation, engine),
    )
  }
  if (request.action === 'schemas') {
    return rows.filter(
      row => typeof row[0] === 'string' && canListSchema(access, row[0], elevation, engine),
    )
  }
  if (request.action === 'tables' && request.schema) {
    const schema = request.schema
    return rows.filter(
      row =>
        typeof row[0] === 'string' &&
        !isSystemTable(row[0], engine) &&
        resolveTablePermissions(access, schema, row[0], elevation, engine).select,
    )
  }
  return rows
}

function resolveTableKind(
  rawType: string | null | undefined,
): 'table' | 'view' | 'materialized_view' {
  if (rawType === 'VIEW') return 'view'
  if (rawType === 'MATERIALIZED VIEW') return 'materialized_view'
  return 'table'
}

/** 将结构查询返回的二维元数据行转换为工具公开结构体数组。 */
export function databaseStructureItems(
  action: DatabaseStructureRequest['action'],
  rows: (string | null)[][],
) {
  return rows.map(row => {
    if (typeof row[0] !== 'string') throw new Error('数据库结构返回了无效名称')
    if (action === 'databases' || action === 'schemas') return { name: row[0] }
    if (action === 'tables') return { name: row[0], kind: resolveTableKind(row[1]) }
    if (action === 'columns') {
      return { name: row[0], type: row[1] ?? '', nullable: row[2] === 'YES', key: row[3] ?? '' }
    }
    return {
      name: row[0],
      column: row[1] ?? null,
      sequence: row[2] ?? null,
      unique: row[3] === '0',
    }
  })
}
