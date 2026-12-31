/**
 * 数据库 DDL 语句准入解析与安全边界子模块：拆解 `CREATE`、`ALTER`、`DROP`、`TRUNCATE` 与 `RENAME`，
 * 提取涉及的库表目标及回滚风险提示，并拦截账号、扩展、文件及表空间管理关键字。
 * 运行在后台 Runtime，纯语法分析无外部状态。
 */
import type { DatabaseEngine, DatabaseStatementTarget } from '../types.d.ts'
import { isSystemSchema, isSystemTable } from './dialect.ts'
import { parseSelectFromCursor, readQualifiedTable, TokenCursor } from './read-query.ts'
import { unquoteIdentifier, type SqlToken } from './sql-tokens.ts'
import type { AdmittedMutationStatement } from './write-query.ts'

const FORBIDDEN_DDL_WORDS = new Set([
  'OUTFILE',
  'DUMPFILE',
  'USER',
  'ROLE',
  'GRANT',
  'REVOKE',
  'PLUGIN',
  'PROCEDURE',
  'FUNCTION',
  'TRIGGER',
  'EVENT',
  'SERVER',
  'LOGFILE',
  'LOAD',
  'HANDLER',
  'PREPARE',
  'EXECUTE',
  'CALL',
  'FLUSH',
  'RESET',
  'PURGE',
  'KILL',
  'SHUTDOWN',
  'INSTALL',
  'UNINSTALL',
  'EXTENSION',
  'POLICY',
  'SYSTEM',
  'PUBLICATION',
  'SUBSCRIPTION',
  'LANGUAGE',
  'SECURITY',
  'ATTACH',
  'DETACH',
  'PRAGMA',
  'VACUUM',
  'REINDEX',
  'COPY',
  'LISTEN',
  'NOTIFY',
])

const FORBIDDEN_DDL_PAIRS: readonly (readonly [string, string])[] = [
  ['DATA', 'DIRECTORY'],
  ['INDEX', 'DIRECTORY'],
  ['DISCARD', 'TABLESPACE'],
  ['IMPORT', 'TABLESPACE'],
  ['FOREIGN', 'DATA'],
  ['FOREIGN', 'SERVER'],
  ['FOREIGN', 'TABLE'],
]

const FORBIDDEN_DDL_FUNCTIONS = new Set([
  'LOAD_FILE',
  'PG_READ_FILE',
  'PG_READ_BINARY_FILE',
  'PG_LS_DIR',
  'PG_STAT_FILE',
  'LO_IMPORT',
  'LO_EXPORT',
  'LO_GET',
  'LO_PUT',
  'DBLINK',
  'DBLINK_EXEC',
  'DBLINK_CONNECT',
  'DBLINK_SEND_QUERY',
  'PG_EXECUTE_SERVER_PROGRAM',
  'PG_TERMINATE_BACKEND',
  'PG_CANCEL_BACKEND',
  'PG_RELOAD_CONF',
  'PG_ROTATE_LOGFILE',
  'SET_CONFIG',
  'LOAD_EXTENSION',
  'READFILE',
  'WRITEFILE',
])

const NON_TABLE_RENAME_SUBJECTS = new Set(['COLUMN', 'INDEX', 'KEY', 'PARTITION'])

function ddlRollbackRisks(engine: DatabaseEngine): string[] {
  if (engine === 'postgresql') {
    return ['DDL 结构变更在 PostgreSQL 事务中执行（失败自动回滚），但结构修改仍具有破坏性']
  }
  if (engine === 'sqlite') {
    return ['DDL 结构变更在 SQLite 事务中执行（失败自动回滚），但结构修改仍具有破坏性']
  }
  if (engine === 'mariadb') {
    return ['DDL 结构变更在 MariaDB 中会隐式提交，无法回滚']
  }
  return ['DDL 结构变更在 MySQL 中会隐式提交，无法回滚']
}

function consumeBalancedParens(cursor: TokenCursor): void {
  cursor.require('(')
  let depth = 1
  while (cursor.index < cursor.tokens.length && depth > 0) {
    if (cursor.take('(')) depth += 1
    else if (cursor.take(')')) depth -= 1
    else cursor.index += 1
  }
  if (depth !== 0) cursor.fail('DDL 括号未闭合')
}

function takeIfNotExists(cursor: TokenCursor): void {
  if (!cursor.take('IF')) return
  cursor.require('NOT')
  cursor.require('EXISTS')
}

function takePgCascadeOption(cursor: TokenCursor): void {
  if (cursor.engine !== 'postgresql') return
  if (!cursor.take('CASCADE')) cursor.take('RESTRICT')
}

/**
 * 校验 DDL 词法序列不包含权限/账号管理、受限服务端函数、系统保留表或磁盘路径选项。
 * @throws 命中任一受禁关键字、函数或系统保留表时抛出。
 */
export function assertSafeDdlTokens(tokens: readonly SqlToken[], engine: DatabaseEngine): void {
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx]!
    const next = tokens[idx + 1]
    if (token.kind === 'word' && FORBIDDEN_DDL_WORDS.has(token.text)) {
      throw new Error(`DDL 不支持权限、服务器管理、扩展或外部文件关键字：${token.raw}`)
    }
    if (token.kind === 'quoted' || token.kind === 'word') {
      const name = token.kind === 'quoted' ? unquoteIdentifier(token) : token.raw
      if (FORBIDDEN_DDL_FUNCTIONS.has(name.toUpperCase()) && next?.text === '(') {
        throw new Error(`不允许调用受限服务端函数：${token.raw}`)
      }
      if (isSystemTable(name, engine)) {
        throw new Error(`不允许修改系统保留表：${name}`)
      }
    }
    const pairHit =
      token.kind === 'word' &&
      next?.kind === 'word' &&
      FORBIDDEN_DDL_PAIRS.some(([a, b]) => a === token.text && b === next.text)
    if (pairHit) {
      throw new Error(`DDL 不支持磁盘路径、外部表或表空间导入导出选项：${token.raw} ${next!.raw}`)
    }
  }
}

function extractAlterExtraTargets(
  tokens: readonly SqlToken[],
  defaultDatabase: string | null,
  engine: DatabaseEngine,
): { schema: string; table: string }[] {
  const extra: { schema: string; table: string }[] = []
  let depth = 0
  let atClauseStart = true
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx]!
    if (atClauseStart && token.text === 'RENAME') {
      const subject = tokens[idx + 1]?.text
      if (!NON_TABLE_RENAME_SUBJECTS.has(subject ?? '')) {
        let targetOffset = idx + 1
        if (tokens[targetOffset]?.text === 'TO' || tokens[targetOffset]?.text === 'AS') {
          targetOffset += 1
        }
        const sub = new TokenCursor(
          tokens.slice(targetOffset),
          'ALTER TABLE 的表重命名目标无效',
          engine,
        )
        extra.push(readQualifiedTable(sub, defaultDatabase))
        atClauseStart = false
        continue
      }
    } else if (atClauseStart && token.text === 'EXCHANGE') {
      let withIdx = idx + 1
      while (withIdx < tokens.length && tokens[withIdx]?.text !== 'WITH') withIdx += 1
      if (tokens[withIdx + 1]?.text === 'TABLE') {
        const sub = new TokenCursor(
          tokens.slice(withIdx + 2),
          'ALTER TABLE EXCHANGE PARTITION 的目标表无效',
          engine,
        )
        extra.push(readQualifiedTable(sub, defaultDatabase))
      }
    }
    if (token.text === '(') depth += 1
    else if (token.text === ')') depth = Math.max(0, depth - 1)
    if (token.text === ',' && depth === 0) atClauseStart = true
    else if (atClauseStart) atClauseStart = false
  }
  return extra
}

function parseCreateSchemaDdl(
  cursor: TokenCursor,
  raw: string,
  isSchema: boolean,
): AdmittedMutationStatement {
  if (cursor.engine === 'sqlite') {
    cursor.fail('SQLite 本地数据库不支持 CREATE DATABASE 或 CREATE SCHEMA')
  }
  if (cursor.engine === 'postgresql' && !isSchema) {
    cursor.fail('PostgreSQL 单连接仅绑定一个数据库，请使用 CREATE SCHEMA 管理命名空间')
  }
  takeIfNotExists(cursor)
  const schema = cursor.readIdentifier()
  if (isSystemSchema(schema, cursor.engine)) {
    throw new Error(`不允许创建或修改系统库 ${schema}`)
  }
  return {
    sql: raw,
    operation: 'ddl',
    schema,
    table: '*',
    targets: [{ schema, table: '*', operation: 'ddl' }],
    summary: `${isSchema ? 'CREATE SCHEMA' : 'CREATE DATABASE'} ${schema}`,
    risks: ddlRollbackRisks(cursor.engine),
  }
}

function parseCreateViewDdl(input: {
  cursor: TokenCursor
  raw: string
  defaultDatabase: string | null
  allowIfNotExists: boolean
}): AdmittedMutationStatement {
  const { cursor, raw, defaultDatabase, allowIfNotExists } = input
  if (allowIfNotExists) takeIfNotExists(cursor)
  const view = readQualifiedTable(cursor, defaultDatabase)
  cursor.require('AS')
  const sources = parseSelectFromCursor(cursor, defaultDatabase, {
    allowJoins: true,
    requireTable: true,
  })
  if (cursor.index !== cursor.tokens.length) {
    cursor.fail('CREATE VIEW 仅支持标准 SELECT 定义')
  }
  return {
    sql: raw,
    operation: 'ddl',
    ...view,
    targets: [{ ...view, operation: 'ddl' }, ...sources],
    summary: `CREATE VIEW ${view.schema}.${view.table}`,
    risks: ddlRollbackRisks(cursor.engine),
  }
}

function parseCreateIndexDdl(
  cursor: TokenCursor,
  raw: string,
  defaultDatabase: string | null,
): AdmittedMutationStatement {
  if (cursor.engine !== 'mysql') takeIfNotExists(cursor)
  cursor.readIdentifier()
  cursor.require('ON')
  const target = readQualifiedTable(cursor, defaultDatabase)
  if (cursor.engine === 'postgresql' && cursor.take('USING')) cursor.readIdentifier()
  consumeBalancedParens(cursor)
  return {
    sql: raw,
    operation: 'ddl',
    ...target,
    targets: [{ ...target, operation: 'ddl' }],
    summary: `CREATE INDEX ON ${target.schema}.${target.table}`,
    risks: ddlRollbackRisks(cursor.engine),
  }
}

function parseCreateTableDdl(
  cursor: TokenCursor,
  raw: string,
  defaultDatabase: string | null,
): AdmittedMutationStatement {
  cursor.take('TEMPORARY')
  cursor.require('TABLE')
  takeIfNotExists(cursor)
  const target = readQualifiedTable(cursor, defaultDatabase)
  const targets: DatabaseStatementTarget[] = [{ ...target, operation: 'ddl' }]
  if (cursor.take('LIKE')) {
    const source = readQualifiedTable(cursor, defaultDatabase)
    targets.push({ ...source, operation: 'select' })
  } else if (cursor.peek() === '(') {
    consumeBalancedParens(cursor)
    if (cursor.peek() === 'AS' || cursor.peek() === 'SELECT') {
      cursor.fail('请使用 CREATE TABLE (...) 建表后再执行 INSERT INTO ... SELECT')
    }
  } else {
    cursor.fail('CREATE TABLE 必须提供列定义或 LIKE 源表')
  }
  return {
    sql: raw,
    operation: 'ddl',
    ...target,
    targets,
    summary: `CREATE TABLE ${target.schema}.${target.table}`,
    risks: ddlRollbackRisks(cursor.engine),
  }
}

function parseCreateDdl(
  cursor: TokenCursor,
  raw: string,
  defaultDatabase: string | null,
): AdmittedMutationStatement {
  cursor.require('CREATE')
  if (cursor.take('DATABASE')) return parseCreateSchemaDdl(cursor, raw, false)
  if (cursor.take('SCHEMA')) return parseCreateSchemaDdl(cursor, raw, true)
  if (cursor.take('OR')) {
    cursor.require('REPLACE')
    cursor.require('VIEW')
    return parseCreateViewDdl({ cursor, raw, defaultDatabase, allowIfNotExists: false })
  }
  if (cursor.take('VIEW')) {
    return parseCreateViewDdl({ cursor, raw, defaultDatabase, allowIfNotExists: true })
  }
  if (cursor.take('UNIQUE') || cursor.take('FULLTEXT') || cursor.take('SPATIAL')) {
    cursor.require('INDEX')
    return parseCreateIndexDdl(cursor, raw, defaultDatabase)
  }
  if (cursor.take('INDEX')) return parseCreateIndexDdl(cursor, raw, defaultDatabase)
  return parseCreateTableDdl(cursor, raw, defaultDatabase)
}

function parseAlterDdl(
  cursor: TokenCursor,
  raw: string,
  defaultDatabase: string | null,
): AdmittedMutationStatement {
  cursor.require('ALTER')
  const risks = ddlRollbackRisks(cursor.engine)
  const isDatabase = cursor.take('DATABASE')
  const isSchema = !isDatabase && cursor.take('SCHEMA')
  if (isDatabase || isSchema) {
    if (cursor.engine === 'sqlite') {
      cursor.fail('SQLite 本地数据库不支持 ALTER DATABASE 或 ALTER SCHEMA')
    }
    if (cursor.engine === 'postgresql' && isDatabase) {
      cursor.fail('PostgreSQL 单连接仅绑定一个数据库，请使用 ALTER SCHEMA 管理命名空间')
    }
    const schema = cursor.readIdentifier()
    if (isSystemSchema(schema, cursor.engine)) throw new Error(`不允许修改系统库 ${schema}`)
    return {
      sql: raw,
      operation: 'ddl',
      schema,
      table: '*',
      targets: [{ schema, table: '*', operation: 'ddl' }],
      summary: `${isSchema ? 'ALTER SCHEMA' : 'ALTER DATABASE'} ${schema}`,
      risks,
    }
  }
  cursor.require('TABLE')
  const target = readQualifiedTable(cursor, defaultDatabase)
  if (cursor.index >= cursor.tokens.length) cursor.fail('ALTER TABLE 缺少变更内容')
  const targets: DatabaseStatementTarget[] = [{ ...target, operation: 'ddl' }]
  for (const extra of extractAlterExtraTargets(
    cursor.tokens.slice(cursor.index),
    defaultDatabase,
    cursor.engine,
  )) {
    targets.push({ ...extra, operation: 'ddl' })
  }
  return {
    sql: raw,
    operation: 'ddl',
    ...target,
    targets,
    summary: `ALTER TABLE ${target.schema}.${target.table}`,
    risks,
  }
}

function parseTruncateDdl(
  cursor: TokenCursor,
  raw: string,
  defaultDatabase: string | null,
): AdmittedMutationStatement {
  cursor.require('TRUNCATE')
  if (cursor.engine === 'sqlite') {
    cursor.fail('SQLite 不支持 TRUNCATE，请改用 DELETE FROM 语句清空表数据')
  }
  cursor.take('TABLE')
  const target = readQualifiedTable(cursor, defaultDatabase)
  takePgCascadeOption(cursor)
  if (cursor.index !== cursor.tokens.length) cursor.fail()
  return {
    sql: raw,
    operation: 'ddl',
    ...target,
    targets: [{ ...target, operation: 'ddl' }],
    summary: `TRUNCATE ${target.schema}.${target.table}`,
    risks: ['不可逆清空整张表数据', ...ddlRollbackRisks(cursor.engine)],
  }
}

function parseRenameDdl(
  cursor: TokenCursor,
  raw: string,
  defaultDatabase: string | null,
): AdmittedMutationStatement {
  cursor.require('RENAME')
  if (cursor.engine === 'postgresql' || cursor.engine === 'sqlite') {
    cursor.fail('当前数据库引擎请使用 ALTER TABLE ... RENAME TO 重命名表')
  }
  cursor.require('TABLE')
  const targets: DatabaseStatementTarget[] = []
  let primary: { schema: string; table: string } | undefined
  do {
    const source = readQualifiedTable(cursor, defaultDatabase)
    cursor.require('TO')
    const destination = readQualifiedTable(cursor, defaultDatabase)
    primary ??= source
    targets.push({ ...source, operation: 'ddl' }, { ...destination, operation: 'ddl' })
  } while (cursor.take(','))
  if (cursor.index !== cursor.tokens.length) cursor.fail()
  return {
    sql: raw,
    operation: 'ddl',
    ...primary!,
    targets,
    summary: `RENAME TABLE ${primary!.schema}.${primary!.table}`,
    risks: ddlRollbackRisks(cursor.engine),
  }
}

function parseDropSchemaDdl(
  cursor: TokenCursor,
  raw: string,
  isSchema: boolean,
): AdmittedMutationStatement {
  if (cursor.engine === 'sqlite') {
    cursor.fail('SQLite 本地数据库不支持 DROP DATABASE 或 DROP SCHEMA')
  }
  if (cursor.engine === 'postgresql' && !isSchema) {
    cursor.fail('PostgreSQL 单连接仅绑定一个数据库，请勿删除整个数据库实例；可使用 DROP SCHEMA')
  }
  if (cursor.take('IF')) cursor.require('EXISTS')
  const schema = cursor.readIdentifier()
  takePgCascadeOption(cursor)
  if (isSystemSchema(schema, cursor.engine) || cursor.index !== cursor.tokens.length) {
    cursor.fail('不允许删除系统库或包含多余参数')
  }
  return {
    sql: raw,
    operation: 'ddl',
    schema,
    table: '*',
    targets: [{ schema, table: '*', operation: 'ddl' }],
    summary: `${isSchema ? 'DROP SCHEMA' : 'DROP DATABASE'} ${schema}`,
    risks: ['不可逆删除整个数据库或命名空间及其全部数据', ...ddlRollbackRisks(cursor.engine)],
  }
}

function parseDropIndexDdl(
  cursor: TokenCursor,
  raw: string,
  defaultDatabase: string | null,
): AdmittedMutationStatement {
  const risks = ddlRollbackRisks(cursor.engine)
  if (cursor.engine === 'postgresql' || cursor.engine === 'sqlite') {
    if (cursor.take('IF')) cursor.require('EXISTS')
    const idx = readQualifiedTable(cursor, defaultDatabase)
    takePgCascadeOption(cursor)
    if (cursor.index !== cursor.tokens.length) cursor.fail('DROP INDEX 包含多余参数')
    return {
      sql: raw,
      operation: 'ddl',
      schema: idx.schema,
      table: '*',
      targets: [{ schema: idx.schema, table: '*', operation: 'ddl' }],
      summary: `DROP INDEX ${idx.schema}.${idx.table}`,
      risks,
    }
  }
  cursor.readIdentifier()
  cursor.require('ON')
  const target = readQualifiedTable(cursor, defaultDatabase)
  return {
    sql: raw,
    operation: 'ddl',
    ...target,
    targets: [{ ...target, operation: 'ddl' }],
    summary: `DROP INDEX ON ${target.schema}.${target.table}`,
    risks,
  }
}

function parseDropDdl(
  cursor: TokenCursor,
  raw: string,
  defaultDatabase: string | null,
): AdmittedMutationStatement {
  cursor.require('DROP')
  if (cursor.take('DATABASE')) return parseDropSchemaDdl(cursor, raw, false)
  if (cursor.take('SCHEMA')) return parseDropSchemaDdl(cursor, raw, true)
  if (cursor.take('INDEX')) return parseDropIndexDdl(cursor, raw, defaultDatabase)
  const isTemp = cursor.take('TEMPORARY')
  const isView = !isTemp && cursor.take('VIEW')
  if (!isView) cursor.require('TABLE')
  if (cursor.take('IF')) cursor.require('EXISTS')
  const tables: { schema: string; table: string }[] = []
  do {
    tables.push(readQualifiedTable(cursor, defaultDatabase))
  } while (cursor.take(','))
  takePgCascadeOption(cursor)
  if (cursor.index !== cursor.tokens.length) cursor.fail()
  const primary = tables[0]!
  return {
    sql: raw,
    operation: 'ddl',
    ...primary,
    targets: tables.map(item => ({ ...item, operation: 'ddl' })),
    summary: `${isView ? 'DROP VIEW' : 'DROP TABLE'} ${tables.map(item => `${item.schema}.${item.table}`).join(', ')}`,
    risks: [
      isView ? '删除视图定义' : '不可逆删除表结构及全部数据',
      ...ddlRollbackRisks(cursor.engine),
    ],
  }
}

/**
 * 解析单条已通过词法安全检查的 DDL 语句（`CREATE` / `ALTER` / `DROP` / `TRUNCATE` / `RENAME`）。
 */
export function parseDdlMutation(
  cursor: TokenCursor,
  raw: string,
  defaultDatabase: string | null,
): AdmittedMutationStatement {
  const head = cursor.peek()
  if (head === 'CREATE') return parseCreateDdl(cursor, raw, defaultDatabase)
  if (head === 'DROP') return parseDropDdl(cursor, raw, defaultDatabase)
  if (head === 'ALTER') return parseAlterDdl(cursor, raw, defaultDatabase)
  if (head === 'TRUNCATE') return parseTruncateDdl(cursor, raw, defaultDatabase)
  return parseRenameDdl(cursor, raw, defaultDatabase)
}
