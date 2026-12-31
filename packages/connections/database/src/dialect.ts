/**
 * 数据库多引擎方言与元数据模板模块：统一封装 MySQL、MariaDB、PostgreSQL 与 SQLite 的
 * 默认端口、系统命名空间硬边界、标识符引用及桌面工作区只读结构查询。
 * 运行在后台 Runtime，纯计算无持久状态或外部资源。
 */
import type { DatabaseEngine, DatabaseProfile } from '../types.d.ts'

/** 受支持的四种关系型数据库引擎列表。 */
export const DATABASE_ENGINES: readonly DatabaseEngine[] = [
  'mysql',
  'mariadb',
  'postgresql',
  'sqlite',
] as const

interface EngineDescriptor {
  readonly label: string
  readonly defaultPort: number
  readonly defaultDatabase: string | null
  readonly network: boolean
  readonly supportsCatalog: boolean
  readonly quoteChar: '`' | '"'
  readonly testSql: string
  readonly systemSchemas: readonly string[]
}

const MYSQL_SYSTEM_LIST = ['information_schema', 'mysql', 'performance_schema', 'sys'] as const
const POSTGRES_SYSTEM_LIST = ['information_schema', 'pg_catalog', 'pg_toast'] as const
const SQLITE_SYSTEM_LIST = [
  'sqlite_master',
  'sqlite_schema',
  'sqlite_temp_master',
  'sqlite_temp_schema',
] as const

const ENGINE_SPECS: Readonly<Record<DatabaseEngine, EngineDescriptor>> = {
  mysql: {
    label: 'MySQL',
    defaultPort: 3306,
    defaultDatabase: null,
    network: true,
    supportsCatalog: false,
    quoteChar: '`',
    testSql: 'SELECT VERSION() AS version',
    systemSchemas: MYSQL_SYSTEM_LIST,
  },
  mariadb: {
    label: 'MariaDB',
    defaultPort: 3306,
    defaultDatabase: null,
    network: true,
    supportsCatalog: false,
    quoteChar: '`',
    testSql: 'SELECT VERSION() AS version',
    systemSchemas: MYSQL_SYSTEM_LIST,
  },
  postgresql: {
    label: 'PostgreSQL',
    defaultPort: 5432,
    defaultDatabase: 'postgres',
    network: true,
    supportsCatalog: true,
    quoteChar: '"',
    testSql: 'SELECT version() AS version',
    systemSchemas: POSTGRES_SYSTEM_LIST,
  },
  sqlite: {
    label: 'SQLite',
    defaultPort: 0,
    defaultDatabase: null,
    network: false,
    supportsCatalog: false,
    quoteChar: '"',
    testSql: 'SELECT sqlite_version() AS version',
    systemSchemas: SQLITE_SYSTEM_LIST,
  },
}

const MYSQL_SYSTEM_SET = new Set<string>(MYSQL_SYSTEM_LIST)
const POSTGRES_SYSTEM_SET = new Set<string>(POSTGRES_SYSTEM_LIST)
const SQLITE_SYSTEM_SET = new Set<string>(SQLITE_SYSTEM_LIST)

/** 检查文本是否包含 ASCII 控制字符（U+0000 至 U+001F）。 */
export function hasAsciiControlChar(value: string): boolean {
  for (let idx = 0; idx < value.length; idx += 1) {
    if (value.charCodeAt(idx) <= 0x1f) return true
  }
  return false
}

/** 判断给定平台是否属于支持桌面连接功能的操作系统（macOS 与 Windows）。 */
export function isSupportedConnectionPlatform(platform: string = process.platform): boolean {
  return platform === 'darwin' || platform === 'win32'
}

/**
 * 规范化配置或请求中的引擎标识；缺省按旧版记录视为 `mysql`。
 * @throws 传入未知数据库引擎名称时抛出中文错误。
 */
export function normalizeEngine(value: unknown): DatabaseEngine {
  if (value === undefined) return 'mysql'
  if (typeof value === 'string' && Object.hasOwn(ENGINE_SPECS, value)) {
    return value as DatabaseEngine
  }
  throw new Error('不支持的数据库引擎类型，仅支持 mysql、mariadb、postgresql 与 sqlite')
}

/** 判断目标引擎是否通过网络端口（直连或 SSH 隧道）建立连接。 */
export function isNetworkEngine(engine: DatabaseEngine): boolean {
  return ENGINE_SPECS[engine].network
}

/** 返回引擎在界面卡片与错误提示中展示的标准名称。 */
export function engineDisplayName(engine: DatabaseEngine): string {
  return ENGINE_SPECS[engine].label
}

/** 返回目标引擎的默认监听端口；本地文件引擎 SQLite 固定为 0。 */
export function defaultPortForEngine(engine: DatabaseEngine): number {
  return ENGINE_SPECS[engine].defaultPort
}

/** 返回目标引擎建连时默认选中的数据库名（PostgreSQL 默认为 `postgres`）。 */
export function defaultDatabaseForEngine(engine: DatabaseEngine): string | null {
  return ENGINE_SPECS[engine].defaultDatabase
}

/**
 * 校验数据库、命名空间、表或列名称是否满足非空、长度不超 64 且无控制字符的要求。
 * @throws 标识符格式不合法时抛出错误。
 */
export function validateIdentifierName(value: string, message = '数据库或表名称无效'): void {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim().length === 0 ||
    value.length > 64 ||
    hasAsciiControlChar(value)
  ) {
    throw new Error(message)
  }
}

/** 按指定数据库引擎的语法规则引用标识符并转义内部引号。 */
export function quoteIdentifier(value: string, engine: DatabaseEngine = 'mysql'): string {
  validateIdentifierName(value)
  const quote = ENGINE_SPECS[engine].quoteChar
  return `${quote}${value.replaceAll(quote, `${quote}${quote}`)}${quote}`
}

/** 返回目标引擎的系统保留命名空间清单，用于 SQL 端与结果端双重排除。 */
export function systemSchemasForEngine(engine: DatabaseEngine): readonly string[] {
  return [...ENGINE_SPECS[engine].systemSchemas]
}

/** 判断指定名称是否为目标引擎禁止模型访问的系统保留库或临时命名空间。 */
export function isSystemSchema(schema: string, engine: DatabaseEngine = 'mysql'): boolean {
  const normalized = schema.toLowerCase()
  if (engine === 'postgresql') {
    return (
      POSTGRES_SYSTEM_SET.has(normalized) ||
      normalized.startsWith('pg_temp_') ||
      normalized.startsWith('pg_toast_temp_')
    )
  }
  if (engine === 'sqlite') {
    return SQLITE_SYSTEM_SET.has(normalized) || normalized.startsWith('sqlite_')
  }
  return MYSQL_SYSTEM_SET.has(normalized)
}

/** 判断表名是否属于引擎内部保留元数据表（如 SQLite 的 `sqlite_*`）。 */
export function isSystemTable(table: string, engine: DatabaseEngine = 'mysql'): boolean {
  return engine === 'sqlite' && table.toLowerCase().startsWith('sqlite_')
}

/**
 * 解析模型 SQL 默认表定位使用的命名空间，并拦截非法的 SQLite 非 `main` 指定。
 * @throws SQLite 显式传入非 `main` 命名空间时抛出错误。
 */
export function resolveDefaultSqlSchema(
  profile: DatabaseProfile,
  requestedDatabase: string | null,
): string | null {
  if (profile.engine === 'sqlite') {
    if (requestedDatabase !== null && requestedDatabase !== 'main') {
      throw new Error('SQLite 本地数据库仅支持 main 命名空间')
    }
    return 'main'
  }
  if (profile.engine === 'postgresql') {
    return requestedDatabase ?? 'public'
  }
  return requestedDatabase ?? profile.database
}

/** 判断目标引擎是否在 Schema 之上具有独立的物理数据库（Catalog）导航层级。 */
export function supportsCatalogLevel(engine: DatabaseEngine): boolean {
  return ENGINE_SPECS[engine].supportsCatalog
}

/** 计算底层驱动建立单次会话连接时传入的数据库名称（区分 PostgreSQL 物理库与 Schema）。 */
export function connectionDatabaseForRun(
  profile: DatabaseProfile,
  selectedSchema: string | null,
  options?: { catalog?: string | null; omitDefaultDatabase?: boolean },
): string | null {
  if (profile.engine === 'sqlite') return null
  if (profile.engine === 'postgresql') {
    return options?.catalog?.trim() || profile.database?.trim() || 'postgres'
  }
  if (options?.omitDefaultDatabase) return null
  return selectedSchema ?? profile.database
}

/** 返回用于连通性探活的引擎专属只读版本查询。 */
export function buildTestQuery(engine: DatabaseEngine): string {
  return ENGINE_SPECS[engine].testSql
}

/** 将底层返回的原始版本字符串整理为简洁且不重复前缀的展示标签。 */
export function formatVersionLabel(engine: DatabaseEngine, raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return engineDisplayName(engine)
  if (engine === 'postgresql') {
    const core = trimmed.split(/\s+on\s+/iu)[0]?.trim() || trimmed
    return /^postgresql\b/iu.test(core) ? core : `PostgreSQL ${core}`
  }
  if (engine === 'sqlite') {
    return /^sqlite\b/iu.test(trimmed) ? trimmed : `SQLite ${trimmed}`
  }
  if (engine === 'mariadb') {
    return /mariadb/iu.test(trimmed) ? trimmed : `MariaDB ${trimmed}`
  }
  return trimmed
}

/** 构造桌面工作区列举顶层物理数据库实例的只读查询；非 Catalog 引擎退化为列举 Schema。 */
export function buildDesktopDatabasesQuery(engine: DatabaseEngine): {
  sql: string
  values: unknown[]
} {
  if (engine !== 'postgresql') return buildDesktopSchemasQuery(engine)
  // 完整展示非模板库的同时将当前账号可 CONNECT 的业务库排在前列，减少首屏默认打开报错。
  const sql = [
    'SELECT datname FROM pg_database',
    'WHERE datistemplate = false AND datallowconn = true',
    "ORDER BY CASE WHEN pg_catalog.has_database_privilege(oid, 'CONNECT') THEN 0 ELSE 1 END,",
    "CASE WHEN datname = 'postgres' THEN 1 ELSE 0 END, datname",
  ].join(' ')
  return { sql, values: [] }
}

/** 构造桌面工作区列举命名空间（Schema）的只读查询，业务命名空间优先于系统库排列。 */
export function buildDesktopSchemasQuery(engine: DatabaseEngine): {
  sql: string
  values: unknown[]
} {
  if (engine === 'sqlite') {
    return { sql: "SELECT 'main' AS schema_name", values: [] }
  }
  if (engine === 'postgresql') {
    const sql = [
      'SELECT schema_name FROM information_schema.schemata',
      "WHERE schema_name NOT LIKE 'pg_toast%' AND schema_name NOT LIKE 'pg_temp_%'",
      "ORDER BY CASE WHEN schema_name = 'public' THEN 0 WHEN schema_name IN ('information_schema', 'pg_catalog') THEN 2 ELSE 1 END, schema_name",
    ].join(' ')
    return { sql, values: [] }
  }
  const sql = [
    'SELECT SCHEMA_NAME FROM information_schema.SCHEMATA',
    "ORDER BY CASE WHEN LOWER(SCHEMA_NAME) IN ('information_schema', 'mysql', 'performance_schema', 'sys') THEN 1 ELSE 0 END, SCHEMA_NAME",
  ].join(' ')
  return { sql, values: [] }
}

/** 构造桌面工作区读取指定命名空间下表、视图与物化视图清单的查询。 */
export function buildDesktopTablesQuery(
  engine: DatabaseEngine,
  schema: string,
): { sql: string; values: unknown[] } {
  validateIdentifierName(schema)
  if (engine === 'sqlite') {
    if (schema !== 'main') throw new Error('SQLite 仅包含 main 数据库')
    return {
      sql: "SELECT name, CASE WHEN type = 'view' THEN 'VIEW' ELSE 'BASE TABLE' END AS table_type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
      values: [],
    }
  }
  if (engine === 'postgresql') {
    const sql = [
      'SELECT table_name, table_type FROM (',
      'SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = $1',
      'UNION ALL',
      "SELECT matviewname AS table_name, 'MATERIALIZED VIEW' AS table_type FROM pg_catalog.pg_matviews WHERE schemaname = $1",
      ') AS objects ORDER BY table_name',
    ].join(' ')
    return { sql, values: [schema] }
  }
  return {
    sql: 'SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
    values: [schema],
  }
}

/** 构造桌面工作区读取表、视图及物化视图列定义的查询（PostgreSQL 仅取主键键列，排除 INCLUDE 附加列）。 */
export function buildDesktopColumnsQuery(
  engine: DatabaseEngine,
  schema: string,
  table: string,
): { sql: string; values: unknown[] } {
  validateIdentifierName(schema)
  validateIdentifierName(table)
  if (engine === 'sqlite') {
    if (schema !== 'main') throw new Error('SQLite 仅包含 main 数据库')
    return { sql: `PRAGMA table_info(${quoteIdentifier(table, 'sqlite')})`, values: [] }
  }
  if (engine === 'postgresql') {
    const sql = [
      'SELECT a.attname AS column_name,',
      'pg_catalog.format_type(a.atttypid, a.atttypmod) AS column_type,',
      "CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS is_nullable,",
      "CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_index ix WHERE ix.indrelid = c.oid AND ix.indisprimary AND a.attnum = ANY((ix.indkey::int2[])[1:ix.indnkeyatts])) THEN 'PRI' ELSE '' END AS column_key",
      'FROM pg_catalog.pg_class c',
      'JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace',
      'JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid',
      "WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped",
      'ORDER BY a.attnum',
    ].join(' ')
    return { sql, values: [schema, table] }
  }
  return {
    sql: 'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
    values: [schema, table],
  }
}

/** 构造桌面工作区按页预览单表数据的有界查询计划（多取 1 行以判定是否还有下一页）。 */
export function buildDesktopPreviewQuery(input: {
  engine: DatabaseEngine
  schema: string
  table: string
  limit: number
  offset: number
}): { sql: string; values: unknown[] } {
  const { engine, schema, table, limit, offset } = input
  if (engine === 'sqlite' && schema !== 'main') throw new Error('SQLite 仅包含 main 数据库')
  const qualified = `${quoteIdentifier(schema, engine)}.${quoteIdentifier(table, engine)}`
  const sql =
    engine === 'postgresql'
      ? `SELECT * FROM ${qualified} LIMIT $1 OFFSET $2`
      : `SELECT * FROM ${qualified} LIMIT ? OFFSET ?`
  return { sql, values: [limit + 1, offset] }
}
