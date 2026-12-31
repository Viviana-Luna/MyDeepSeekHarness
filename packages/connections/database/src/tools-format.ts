/**
 * 数据库模型工具共享契约、作用域解析与结果裁剪辅助模块：提供分页与执行输出 Schema、
 * 参数白名单校验、PostgreSQL Catalog/Schema 边界检查以及有界只读批次载荷组装。
 * 运行在后台 Runtime，纯函数模块无外部状态。
 */
import { boundTableRows, CONNECTION_TOOL_BYTES } from '@mydsh/connection-access/output'
import type { DatabaseProfile, DatabaseResult } from '../types.d.ts'
import { isSystemSchema, quoteIdentifier, resolveDefaultSqlSchema } from './dialect.ts'
import type { ResolvedAgentDatabaseTarget } from './index.ts'
import type { AdmittedReadQuery } from './read-query.ts'

const PG_TEMPLATE_DBS = new Set(['template0', 'template1'])

/** 连接目录与结构读取工具复用的分页入参 Schema。 */
export const pageParameters = {
  cursor: {
    oneOf: [{ type: 'string' as const }, { type: 'null' as const }],
    description: '上次返回的 next_cursor；首次读取时省略或传 null。',
  },
  limit: {
    type: 'integer' as const,
    description: '本页项目数；连接默认 20、最多 50，结构默认 50、最多 100。',
  },
} as const

/** 分页列表工具统一遵循的输出 Schema。 */
export const pageSchema = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    items: { type: 'array' as const, items: { type: 'json' as const }, required: true },
    next_cursor: {
      oneOf: [{ type: 'string' as const }, { type: 'null' as const }],
      required: true,
    },
    truncated: { type: 'boolean' as const, required: true },
  },
} as const

/** `database_query` 与 `database_mutate` 统一使用的执行结果输出 Schema。 */
export const executeOutputSchema = {
  type: 'object' as const,
  additionalProperties: false,
  properties: {
    mode: { type: 'string' as const, enum: ['read', 'mutation'], required: true },
    connection_id: { type: 'string' as const, required: true },
    database: { oneOf: [{ type: 'string' as const }, { type: 'null' as const }], required: true },
    query_count: { type: 'integer' as const },
    results: { type: 'array' as const, items: { type: 'json' as const } },
    statement_count: { type: 'integer' as const },
    total_affected_rows: { type: 'integer' as const },
    rolled_back: { type: 'boolean' as const },
    has_ddl: { type: 'boolean' as const },
    elapsed_ms: { type: 'integer' as const },
    authorization: { type: 'string' as const },
    warning: { type: 'string' as const },
  },
} as const

/** 校验工具参数对象中仅出现允许字段，拒绝多余未知参数。 */
export function checkFields(args: object, fields: readonly string[]): void {
  if (Object.keys(args).some(key => !fields.includes(key))) {
    throw new Error('数据库工具包含未知参数')
  }
}

/** 从单条字符串字段与数组字段收集全部非空 SQL 文本输入。 */
export function collectSqlInputs(
  single: unknown,
  list: unknown,
  singleName: string,
  listName: string,
): string[] {
  const collected: string[] = []
  if (single !== undefined) {
    if (typeof single !== 'string') throw new Error(`${singleName} 参数必须是 SQL 字符串`)
    if (single.trim()) collected.push(single)
  }
  if (list !== undefined) {
    if (!Array.isArray(list) || list.some(item => typeof item !== 'string')) {
      throw new Error(`${listName} 参数必须是 SQL 字符串数组`)
    }
    for (const item of list) {
      if (item.trim()) collected.push(item)
    }
  }
  return collected
}

/** 校验可选默认库/命名空间参数非空且不含首尾空白，缺省返回回退值。 */
export function resolveDefaultDatabase(
  requested: unknown,
  fallback: string | null,
  label = 'database',
): string | null {
  if (requested === undefined) return fallback
  if (typeof requested !== 'string' || !requested.trim() || requested !== requested.trim()) {
    throw new Error(`${label} 参数必须是非空且不含首尾空白的数据库名称`)
  }
  quoteIdentifier(requested)
  return requested
}

/** 解析 PostgreSQL 生效的目标物理数据库（Catalog）；非 PostgreSQL 返回 `null`。 */
export function effectiveAgentCatalog(
  profile: DatabaseProfile,
  catalog: string | null | undefined,
): string | null {
  if (profile.engine !== 'postgresql') return null
  return catalog?.trim() || profile.database?.trim() || 'postgres'
}

/**
 * 限制配置了表级规则的 PostgreSQL 连接不得跨默认物理库访问，避免二维 `(schema, table)` 规则错配。
 * @throws 尝试访问与连接默认库不同的 PostgreSQL 物理库时抛出 `PERMISSION_DENIED`。
 */
export function assertPostgresTableRuleCatalogBoundary(
  profile: DatabaseProfile,
  catalog: string | null | undefined,
): void {
  if (profile.engine !== 'postgresql' || profile.agentAccess.tableRules.length === 0) return
  const requested = effectiveAgentCatalog(profile, catalog)
  const configured = effectiveAgentCatalog(profile, null)
  if (
    requested !== null &&
    configured !== null &&
    requested.toLowerCase() !== configured.toLowerCase()
  ) {
    throw new Error(
      'PERMISSION_DENIED：当前连接配置了表级规则，仅允许在连接默认数据库内访问；如需访问其他 PostgreSQL 数据库请单独建连或清空表级规则',
    )
  }
}

/** 按引擎分离解析 Catalog（物理库）与默认 Schema，并阻断模板库和系统命名空间。 */
export function resolveAgentSqlScope(
  profile: DatabaseProfile,
  args: { database?: string; schema?: string },
): { catalog: string | null; defaultSchema: string | null } {
  const requestedDatabase = resolveDefaultDatabase(args.database, null, 'database')
  const requestedSchema = resolveDefaultDatabase(args.schema, null, 'schema')
  if (profile.engine === 'postgresql') {
    if (requestedDatabase !== null && PG_TEMPLATE_DBS.has(requestedDatabase.toLowerCase())) {
      throw new Error('PERMISSION_DENIED：系统模板库不允许模型访问')
    }
    const defaultSchema = resolveDefaultSqlSchema(profile, requestedSchema)
    if (defaultSchema !== null && isSystemSchema(defaultSchema, profile.engine)) {
      throw new Error(`PERMISSION_DENIED：系统库 ${defaultSchema} 不允许模型访问`)
    }
    assertPostgresTableRuleCatalogBoundary(profile, requestedDatabase)
    return { catalog: requestedDatabase, defaultSchema }
  }
  if (
    requestedDatabase !== null &&
    requestedSchema !== null &&
    requestedDatabase !== requestedSchema
  ) {
    throw new Error('当前引擎下 database 与 schema 指向同一个命名空间，不能同时传入不同名称')
  }
  const defaultSchema = resolveDefaultSqlSchema(profile, requestedDatabase ?? requestedSchema)
  if (defaultSchema !== null && isSystemSchema(defaultSchema, profile.engine)) {
    throw new Error(`PERMISSION_DENIED：系统库 ${defaultSchema} 不允许模型访问`)
  }
  return { catalog: null, defaultSchema }
}

/** 将 SQL 压缩空白后截断为适合工具摘要与确认列表展示的单行文本。 */
export function trimPreviewSql(sql: string, maxChars = 240): string {
  const compact = sql.replace(/\s+/gu, ' ').trim()
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 3)}...` : compact
}

/** 按连接工具总字节预算裁剪批量只读结果集并生成标准输出结构。 */
export function formatReadBatchPayload(
  connectionId: string,
  database: string | null,
  admitted: readonly AdmittedReadQuery[],
  results: readonly DatabaseResult[],
) {
  let remaining = CONNECTION_TOOL_BYTES - 2048
  const items = results.map((result, index) => {
    const bounded = boundTableRows(result, Math.max(512, remaining))
    const entry = {
      index,
      sql: trimPreviewSql(admitted[index]?.sql ?? ''),
      columns: bounded.columns,
      rows: bounded.rows,
      row_count: bounded.rowCount,
      bytes: bounded.bytes,
      truncated: bounded.truncated,
      elapsed_ms: bounded.elapsedMs,
    }
    remaining = Math.max(0, remaining - Buffer.byteLength(JSON.stringify(entry), 'utf8'))
    return entry
  })
  return {
    mode: 'read' as const,
    connection_id: connectionId,
    database,
    query_count: items.length,
    results: items,
  }
}

/** 返回目标连接在发现列表中展示的通道类型标识。 */
export function transportForTarget(
  target: ResolvedAgentDatabaseTarget,
): 'direct' | 'ssh' | 'local-file' {
  if (target.profile.engine === 'sqlite') return 'local-file'
  return target.profile.sshConnectionId === null ? 'direct' : 'ssh'
}
