/**
 * 模型完整 SQL 分类、脚本切分与硬边界审查模块：区分只读与变更批次，识别必须逐次确认的高危变更，
 * 并统一阻断系统库访问、服务端文件读写、账号及服务器对象管理。
 * 运行在后台 Runtime，纯静态分析无副作用或持久状态。
 */
import type { DatabaseEngine, DatabaseMutationOperation } from '../types.d.ts'
import { isSystemSchema, isSystemTable } from './dialect.ts'
import { scanSqlTokens, usesStandardSqlQuotes, type ScannedSqlToken } from './sql-tokens.ts'

/** 经过分类的单条模型 SQL 及其读写类别。 */
export interface ClassifiedDatabaseSql {
  readonly sql: string
  readonly mode: 'read' | 'mutation'
  readonly operation?: DatabaseMutationOperation
}

/** 要求全部同为读取或同为变更的批次分类结果。 */
export interface ClassifiedDatabaseSqlBatch {
  readonly mode: 'read' | 'mutation'
  readonly statements: readonly ClassifiedDatabaseSql[]
}

const MAX_SINGLE_SQL_BYTES = 64 * 1024
const SYSTEM_SCHEMA_HINT = '系统库不开放给模型；请改用 database_schema 读取业务库、表和字段结构'

const READ_VERBS = new Set(['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN'])
const MUTATION_VERB_MAP: Readonly<Record<string, DatabaseMutationOperation>> = {
  INSERT: 'insert',
  REPLACE: 'insert',
  UPDATE: 'update',
  DELETE: 'delete',
  CREATE: 'ddl',
  ALTER: 'ddl',
  DROP: 'ddl',
  TRUNCATE: 'ddl',
  RENAME: 'ddl',
}

const SYSTEM_LOOKUP_VERBS = new Set(['SHOW', 'DESCRIBE', 'DESC'])
const MUTATION_ALLOWED_OBJECTS: Readonly<Record<string, ReadonlySet<string>>> = {
  CREATE: new Set(['DATABASE', 'SCHEMA', 'TABLE', 'VIEW', 'INDEX']),
  ALTER: new Set(['DATABASE', 'SCHEMA', 'TABLE']),
  DROP: new Set(['DATABASE', 'SCHEMA', 'TABLE', 'VIEW', 'INDEX']),
  RENAME: new Set(['TABLE']),
}

const CREATE_MODIFIERS = new Set([
  'OR',
  'REPLACE',
  'TEMPORARY',
  'UNIQUE',
  'FULLTEXT',
  'SPATIAL',
  'ALGORITHM',
  'UNDEFINED',
  'MERGE',
  'TEMPTABLE',
  'SQL',
  'SECURITY',
  'INVOKER',
])
const ALTER_MODIFIERS = new Set(['ONLINE', 'OFFLINE', 'IGNORE'])
const DROP_MODIFIERS = new Set(['TEMPORARY'])

const MUTATION_MODIFIER_MAP: Readonly<Record<string, ReadonlySet<string>>> = {
  CREATE: CREATE_MODIFIERS,
  ALTER: ALTER_MODIFIERS,
  DROP: DROP_MODIFIERS,
  RENAME: new Set(),
}

const FORBIDDEN_DDL_PAIRS: readonly (readonly [string, string])[] = [
  ['DATA', 'DIRECTORY'],
  ['INDEX', 'DIRECTORY'],
  ['DISCARD', 'TABLESPACE'],
  ['IMPORT', 'TABLESPACE'],
  ['FOREIGN', 'DATA'],
  ['FOREIGN', 'SERVER'],
  ['FOREIGN', 'TABLE'],
]

const FORBIDDEN_FUNCTIONS = new Set([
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

const FORBIDDEN_HEAD_OBJECTS = new Set([
  'USER',
  'ROLE',
  'EVENT',
  'TRIGGER',
  'PROCEDURE',
  'FUNCTION',
  'SERVER',
  'TABLESPACE',
  'EXTENSION',
  'POLICY',
  'SYSTEM',
  'PUBLICATION',
  'SUBSCRIPTION',
  'LANGUAGE',
  'FOREIGN',
])

const SHOW_DIRECT_TARGETS = new Set([
  'TABLES',
  'COLUMNS',
  'FIELDS',
  'INDEX',
  'INDEXES',
  'KEYS',
  'DATABASES',
  'SCHEMAS',
  'WARNINGS',
  'ERRORS',
  'CHARSET',
  'COLLATION',
])
const SHOW_CREATE_TARGETS = new Set(['TABLE', 'VIEW', 'DATABASE', 'SCHEMA'])
const SHOW_MODIFIERS = new Set(['EXTENDED', 'FULL'])

function identifierText(token: ScannedSqlToken | undefined): string | null {
  return token?.kind === 'word' || token?.kind === 'quoted' ? token.text : null
}

function wordText(token: ScannedSqlToken | undefined): string | undefined {
  return token?.kind === 'word' ? token.text : undefined
}

function advanceBlockComment(sql: string, offset: number, engine: DatabaseEngine): number {
  let depth = 1
  let pos = offset + 2
  while (pos < sql.length && depth > 0) {
    if (engine === 'postgresql' && sql[pos] === '/' && sql[pos + 1] === '*') {
      depth += 1
      pos += 2
      continue
    }
    if (sql[pos] === '*' && sql[pos + 1] === '/') {
      depth -= 1
      pos += 2
      continue
    }
    pos += 1
  }
  if (depth !== 0) throw new Error('SQL 块注释未闭合')
  return pos
}

function skipLeadingTrivia(sql: string, start: number, engine: DatabaseEngine): number {
  let offset = start
  const standard = usesStandardSqlQuotes(engine)
  while (offset < sql.length) {
    const rest = sql.slice(offset)
    const ws = /^\s+/u.exec(rest)
    if (ws) {
      offset += ws[0].length
      continue
    }
    if (rest.startsWith('--') || (!standard && rest.startsWith('#'))) {
      const nl = sql.indexOf('\n', offset)
      offset = nl < 0 ? sql.length : nl + 1
      continue
    }
    if (rest.startsWith('/*')) {
      offset = advanceBlockComment(sql, offset, engine)
      continue
    }
    break
  }
  return offset
}

function peekKeyword(
  sql: string,
  start: number,
  engine: DatabaseEngine,
): { keyword: string; end: number } | undefined {
  const offset = skipLeadingTrivia(sql, start, engine)
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/u.exec(sql.slice(offset))
  return match ? { keyword: match[0].toUpperCase(), end: offset + match[0].length } : undefined
}

function skipOpeningParens(sql: string, start: number, engine: DatabaseEngine): number {
  let offset = skipLeadingTrivia(sql, start, engine)
  while (offset < sql.length && sql[offset] === '(') {
    offset = skipLeadingTrivia(sql, offset + 1, engine)
  }
  return offset
}

function skipBalancedTokenParens(tokens: readonly ScannedSqlToken[], start: number): number {
  if (tokens[start]?.text !== '(') return -1
  let depth = 0
  for (let idx = start; idx < tokens.length; idx += 1) {
    const text = tokens[idx]?.text
    if (text === '(') depth += 1
    else if (text === ')') {
      depth -= 1
      if (depth === 0) return idx + 1
    }
  }
  return -1
}

function locateWithMainStatementIndex(tokens: readonly ScannedSqlToken[]): number {
  let idx = 1
  if (wordText(tokens[idx]) === 'RECURSIVE') idx += 1
  while (idx < tokens.length) {
    if (identifierText(tokens[idx]) === null) break
    idx += 1
    if (tokens[idx]?.text === '(') {
      idx = skipBalancedTokenParens(tokens, idx)
      if (idx < 0) throw new Error('WITH 子句列定义括号未闭合')
    }
    if (wordText(tokens[idx]) !== 'AS') break
    idx += 1
    idx = skipBalancedTokenParens(tokens, idx)
    if (idx < 0) throw new Error('WITH 子句括号未闭合')
    if (tokens[idx]?.text !== ',') break
    idx += 1
  }
  return idx
}

function classifyWithClause(
  sql: string,
  fullSql: string,
  engine: DatabaseEngine,
): ClassifiedDatabaseSql {
  const tokens = scanSqlTokens(sql, undefined, engine)
  const mainIndex = locateWithMainStatementIndex(tokens)
  const verb = wordText(tokens[mainIndex])
  if (verb === 'SELECT' || (verb === 'VALUES' && usesStandardSqlQuotes(engine))) {
    return { sql: fullSql, mode: 'read' }
  }
  if (verb === 'UPDATE') return { sql: fullSql, mode: 'mutation', operation: 'update' }
  if (verb === 'DELETE') return { sql: fullSql, mode: 'mutation', operation: 'delete' }
  if (verb === 'INSERT' && usesStandardSqlQuotes(engine)) {
    return { sql: fullSql, mode: 'mutation', operation: 'insert' }
  }
  throw new Error(`暂不支持通过模型执行 WITH ${verb ?? ''} 语句`)
}

function hasTopLevelWhere(tokens: readonly ScannedSqlToken[], start: number): boolean {
  let depth = 0
  for (let idx = start; idx < tokens.length; idx += 1) {
    const token = tokens[idx]!
    if (token.text === '(') depth += 1
    else if (token.text === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && token.kind === 'word' && token.text === 'WHERE') return true
  }
  return false
}

function detectDropDestructiveReason(tokens: readonly ScannedSqlToken[], start: number): string[] {
  let idx = start + 1
  while (wordText(tokens[idx]) === 'TEMPORARY') idx += 1
  const target = wordText(tokens[idx])
  if (target === 'DATABASE' || target === 'SCHEMA') {
    return ['DROP DATABASE 会不可逆删除整个数据库，必须每次单独确认']
  }
  if (target === 'TABLE') return ['DROP TABLE 会不可逆删除表及全部数据，必须每次单独确认']
  if (target === 'VIEW') return ['DROP VIEW 会删除视图定义，必须每次单独确认']
  return []
}

function detectCreateOrAlterDatabaseReason(
  tokens: readonly ScannedSqlToken[],
  start: number,
  verb: 'CREATE' | 'ALTER',
): string[] {
  const modifiers = verb === 'CREATE' ? CREATE_MODIFIERS : ALTER_MODIFIERS
  for (let idx = start + 1; idx < tokens.length; idx += 1) {
    const word = wordText(tokens[idx])
    if (!word) continue
    if (word === 'DATABASE' || word === 'SCHEMA') {
      return ['库级 DDL（CREATE/ALTER DATABASE）影响整个数据库，必须每次单独确认']
    }
    if (!modifiers.has(word)) break
  }
  return []
}

/**
 * 识别不可逆或整表/整库级高危变更（库级 DDL、DROP TABLE/VIEW、TRUNCATE、无 WHERE 删改）。
 * 命中任意一条时，确认流程必须逐次单独向用户确认且不提供会话复用按钮。
 */
export function destructiveMutationReasons(
  sql: string,
  engine: DatabaseEngine = 'mysql',
): string[] {
  const tokens = scanSqlTokens(sql, undefined, engine)
  const start = wordText(tokens[0]) === 'WITH' ? locateWithMainStatementIndex(tokens) : 0
  const verb = wordText(tokens[start])
  if (verb === 'TRUNCATE') return ['TRUNCATE 会不可逆清空整张表，必须每次单独确认']
  if (verb === 'DELETE' && !hasTopLevelWhere(tokens, start + 1)) {
    return ['无 WHERE 条件的 DELETE 会删除整张表所有数据，必须每次单独确认']
  }
  if (verb === 'UPDATE' && !hasTopLevelWhere(tokens, start + 1)) {
    return ['无 WHERE 条件的 UPDATE 会修改整张表所有数据，必须每次单独确认']
  }
  if (verb === 'DROP') return detectDropDestructiveReason(tokens, start)
  if (verb === 'CREATE' || verb === 'ALTER') {
    return detectCreateOrAlterDatabaseReason(tokens, start, verb)
  }
  return []
}

function classifyParenthesizedHead(sql: string, engine: DatabaseEngine): ClassifiedDatabaseSql {
  const triviaEnd = skipLeadingTrivia(sql, 0, engine)
  const innerOffset = skipOpeningParens(sql, 0, engine)
  if (innerOffset > triviaEnd) {
    const inner = peekKeyword(sql, innerOffset, engine)
    if (inner?.keyword === 'SELECT') return { sql, mode: 'read' }
    if (inner?.keyword === 'WITH') {
      const classified = classifyWithClause(sql.slice(innerOffset), sql, engine)
      if (classified.mode === 'read') return classified
    }
  }
  throw new Error('SQL 必须从可识别的语句关键字开始')
}

/**
 * 将单条模型 SQL 分类为只读查询或写/DDL 变更。
 * 支持 `WITH` 主语句识别与括号包裹的 `SELECT`/`UNION`；底层执行仍由数据库只读事务提供最终隔离。
 * @throws 语句为空、超 64 KiB、首关键字不受支持或触及账号/服务器对象管理时抛出。
 */
export function classifyDatabaseSql(
  sql: string,
  engine: DatabaseEngine = 'mysql',
): ClassifiedDatabaseSql {
  if (
    typeof sql !== 'string' ||
    !sql.trim() ||
    Buffer.byteLength(sql, 'utf8') > MAX_SINGLE_SQL_BYTES
  ) {
    throw new Error('请输入不超过 64 KiB 的单条 SQL')
  }
  const head = peekKeyword(sql, 0, engine)
  if (!head) return classifyParenthesizedHead(sql, engine)
  if (head.keyword === 'WITH') return classifyWithClause(sql, sql, engine)
  if (
    READ_VERBS.has(head.keyword) ||
    (head.keyword === 'VALUES' && usesStandardSqlQuotes(engine))
  ) {
    return { sql, mode: 'read' }
  }
  const operation = MUTATION_VERB_MAP[head.keyword]
  if (!operation) throw new Error(`暂不支持通过模型执行 ${head.keyword} 语句`)
  if (engine === 'sqlite' && head.keyword === 'TRUNCATE') {
    throw new Error('SQLite 不支持 TRUNCATE，请改用带确认的 DELETE FROM 语句')
  }
  const second = peekKeyword(sql, head.end, engine)
  const isDdlHead = head.keyword === 'CREATE' || head.keyword === 'ALTER' || head.keyword === 'DROP'
  if (isDdlHead && FORBIDDEN_HEAD_OBJECTS.has(second?.keyword ?? '')) {
    throw new Error(
      `不允许通过模型 SQL 管理数据库账号或服务器对象：${head.keyword} ${second!.keyword}`,
    )
  }
  return { sql, mode: 'mutation', operation }
}

function assertShowWhitelist(tokens: readonly ScannedSqlToken[]): void {
  let idx = 1
  while (SHOW_MODIFIERS.has(wordText(tokens[idx]) ?? '')) idx += 1
  const target = wordText(tokens[idx])
  if (target && SHOW_DIRECT_TARGETS.has(target)) return
  const next = wordText(tokens[idx + 1])
  if (target === 'TABLE' && next === 'STATUS') return
  if (target === 'CHARACTER' && next === 'SET') return
  if (target === 'CREATE' && next && SHOW_CREATE_TARGETS.has(next)) return
  const suffix = target === 'CREATE' && next ? ` ${next}` : ''
  throw new Error(`不允许通过模型执行 SHOW ${target ?? ''}${suffix}，仅开放业务表和库结构读取`)
}

function assertSchemaDdlBoundary(
  tokens: readonly ScannedSqlToken[],
  index: number,
  engine: DatabaseEngine,
): void {
  if (engine === 'sqlite') {
    throw new Error('SQLite 本地数据库不支持 DATABASE 或 SCHEMA 管理语句')
  }
  if (engine === 'postgresql' && wordText(tokens[index]) === 'DATABASE') {
    throw new Error('PostgreSQL 单连接仅绑定一个数据库，请勿通过模型创建、修改或删除数据库实例')
  }
  let cursor = index + 1
  if (wordText(tokens[cursor]) === 'IF') {
    cursor += 1
    if (wordText(tokens[cursor]) === 'NOT') cursor += 1
    if (wordText(tokens[cursor]) === 'EXISTS') cursor += 1
  }
  const schema = identifierText(tokens[cursor])
  if (schema && isSystemSchema(schema, engine)) {
    throw new Error(`不允许访问系统库 ${schema}；${SYSTEM_SCHEMA_HINT}`)
  }
}

function assertAllowedMutationTargetObject(
  tokens: readonly ScannedSqlToken[],
  engine: DatabaseEngine,
): void {
  const head = identifierText(tokens.find(token => identifierText(token) !== null))
  if (!head || READ_VERBS.has(head) || head === 'VALUES') return
  if (head === 'INSERT' || head === 'REPLACE' || head === 'UPDATE' || head === 'DELETE') return
  if (head === 'TRUNCATE') {
    if (engine === 'sqlite') {
      throw new Error('SQLite 不支持 TRUNCATE，请改用带确认的 DELETE FROM 语句')
    }
    return
  }
  const allowedObjects = MUTATION_ALLOWED_OBJECTS[head]
  if (!allowedObjects) {
    throw new Error(`不允许通过模型执行 ${head} 语句，仅开放业务表数据与表结构操作`)
  }
  const modifiers = MUTATION_MODIFIER_MAP[head] ?? new Set<string>()
  let skippedHead = false
  for (const token of tokens) {
    const word = identifierText(token)
    if (!word) continue
    if (!skippedHead) {
      skippedHead = true
      continue
    }
    if (allowedObjects.has(word)) return
    if (!modifiers.has(word)) {
      throw new Error(`不允许通过模型管理数据库账号、服务器对象或${word}：${head} ${word}`)
    }
  }
  throw new Error(`无法确认 ${head} 操作的业务表对象，请使用明确的表、库、索引或视图语句`)
}

function assertExplainReadOnly(tokens: readonly ScannedSqlToken[]): void {
  if (wordText(tokens[1]) === 'FOR' && wordText(tokens[2]) === 'CONNECTION') {
    throw new Error('不允许通过模型检查其他数据库会话的执行计划')
  }
  for (const token of tokens) {
    const word = wordText(token)
    if (word && Object.hasOwn(MUTATION_VERB_MAP, word)) {
      throw new Error(`EXPLAIN 仅允许分析只读查询，不能包含变更动词：${word}`)
    }
  }
}

function assertTokenSafeInGeneralMode(input: {
  tokens: readonly ScannedSqlToken[]
  index: number
  head: string | null
  engine: DatabaseEngine
}): void {
  const { tokens, index, head, engine } = input
  const current = tokens[index]!
  const next = tokens[index + 1]
  const ident = identifierText(current)
  if (ident && isSystemTable(ident, engine)) {
    throw new Error(`不允许访问系统保留表 ${ident}；${SYSTEM_SCHEMA_HINT}`)
  }
  if (
    ident &&
    isSystemSchema(ident, engine) &&
    (next?.text === '.' || SYSTEM_LOOKUP_VERBS.has(head ?? ''))
  ) {
    throw new Error(`不允许访问系统库 ${ident}；${SYSTEM_SCHEMA_HINT}`)
  }
  const isSchemaDdl =
    current.kind === 'word' &&
    (current.text === 'DATABASE' || current.text === 'SCHEMA') &&
    (head === 'CREATE' || head === 'ALTER' || head === 'DROP')
  if (isSchemaDdl) assertSchemaDdlBoundary(tokens, index, engine)
  const hasForbiddenPair =
    current.kind === 'word' &&
    next?.kind === 'word' &&
    FORBIDDEN_DDL_PAIRS.some(([a, b]) => a === current.text && b === next.text)
  if (hasForbiddenPair) {
    throw new Error(
      `不允许通过模型使用磁盘路径、外部表或表空间导入导出选项：${current.raw} ${next!.raw}`,
    )
  }
  if (ident && FORBIDDEN_FUNCTIONS.has(ident.toUpperCase()) && next?.text === '(') {
    throw new Error('不允许通过模型读取或修改服务端文件及运行环境')
  }
  const upper = ident?.toUpperCase()
  const isOutfile =
    (upper === 'OUTFILE' || upper === 'DUMPFILE') &&
    identifierText(tokens[index - 1])?.toUpperCase() === 'INTO'
  if (isOutfile) throw new Error('不允许通过模型写入服务端文件')
}

/**
 * 在通用完整 SQL 路径下执行系统安全硬边界检查（放行子查询、CTE、UNION 与窗口函数）。
 * @throws 触及系统库/系统保留表、服务端文件函数、表空间导入导出或账号/服务器对象管理时抛出。
 */
export function assertGeneralDatabaseSqlAllowed(
  sql: string,
  defaultDatabase: string | null,
  engine: DatabaseEngine = 'mysql',
): void {
  if (defaultDatabase !== null && isSystemSchema(defaultDatabase, engine)) {
    throw new Error(`不允许访问系统库 ${defaultDatabase}；${SYSTEM_SCHEMA_HINT}`)
  }
  const tokens = scanSqlTokens(sql, undefined, engine)
  const head = identifierText(tokens[0])
  if (head === 'SHOW') {
    if (usesStandardSqlQuotes(engine)) {
      throw new Error('当前数据库引擎请改用 database_schema 或 SELECT 查询元数据')
    }
    assertShowWhitelist(tokens)
  }
  if (head === 'EXPLAIN') assertExplainReadOnly(tokens)
  for (let index = 0; index < tokens.length; index += 1) {
    assertTokenSafeInGeneralMode({ tokens, index, head, engine })
  }
  assertAllowedMutationTargetObject(tokens, engine)
}

function assertSplitterCharAllowed(sql: string, index: number, standard: boolean): void {
  if (!standard) return
  const ch = sql[index]!
  const next = sql[index + 1]
  if (ch === '`') {
    throw new Error('当前数据库引擎请使用双引号 "..." 引用标识符，不要使用反引号')
  }
  const prevIsWord = index > 0 && /[A-Za-z0-9_$]/u.test(sql[index - 1]!)
  const isExtendedEscape =
    !prevIsWord &&
    (((ch === 'e' || ch === 'E') && next === "'") ||
      ((ch === 'u' || ch === 'U') &&
        next === '&' &&
        (sql[index + 2] === "'" || sql[index + 2] === '"')))
  if (isExtendedEscape) {
    throw new Error('暂不支持美元定界、Unicode 或扩展转义字符串/标识符')
  }
  if (ch === '$' && /^\$[A-Za-z0-9_]*\$/u.test(sql.slice(index))) {
    throw new Error('暂不支持美元定界或扩展转义字符串，请使用标准单引号字符串')
  }
}

function splitScriptIntoStatements(sql: string, engine: DatabaseEngine): string[] {
  const statements: string[] = []
  const standard = usesStandardSqlQuotes(engine)
  let start = 0
  let quote: "'" | '"' | '`' | undefined
  let inLineComment = false
  let blockDepth = 0

  const pushIfValid = (rawSegment: string) => {
    const trimmed = rawSegment.trim()
    if (peekKeyword(trimmed, skipOpeningParens(trimmed, 0, engine), engine) !== undefined) {
      statements.push(trimmed)
    }
  }

  for (let idx = 0; idx < sql.length; idx += 1) {
    const ch = sql[idx]!
    const next = sql[idx + 1]
    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      continue
    }
    if (blockDepth > 0) {
      if (engine === 'postgresql' && ch === '/' && next === '*') {
        blockDepth += 1
        idx += 1
      } else if (ch === '*' && next === '/') {
        blockDepth -= 1
        idx += 1
      }
      continue
    }
    if (quote) {
      if (!standard && ch === '\\' && quote !== '`') {
        idx += 1
      } else if (ch === quote) {
        if (next === quote) idx += 1
        else quote = undefined
      }
      continue
    }
    assertSplitterCharAllowed(sql, idx, standard)
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
    } else if ((!standard && ch === '#') || (ch === '-' && next === '-')) {
      inLineComment = true
      if (next === '-') idx += 1
    } else if (ch === '/' && next === '*') {
      if (!standard && sql[idx + 2] === '!') throw new Error('SQL 不支持可执行注释（/*!）')
      blockDepth = 1
      idx += 1
    } else if (ch === ';') {
      pushIfValid(sql.slice(start, idx))
      start = idx + 1
    }
  }
  if (quote) throw new Error('SQL 引号或标识符未闭合')
  if (blockDepth > 0) throw new Error('SQL 块注释未闭合')
  pushIfValid(sql.slice(start))
  if (statements.length === 0) throw new Error('请输入至少一条有效 SQL 语句')
  return statements
}

/**
 * 将单条 SQL、分号脚本或 SQL 数组统一拆解并分类为同质批次（全只读或全变更）。
 * 禁止同批混用读取和变更语句以保持事务语义清晰。
 * @throws 输入为空、超过 `maxStatements` 上限、存在不支持语句或读写混用时抛出。
 */
export function classifyDatabaseSqlBatch(
  input: string | readonly string[],
  maxStatements = 20,
  engine: DatabaseEngine = 'mysql',
): ClassifiedDatabaseSqlBatch {
  const inputs = typeof input === 'string' ? [input] : input
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error('请提供至少一条 SQL 语句')
  }
  const segments = inputs.flatMap(item => {
    if (typeof item !== 'string') throw new Error('SQL 列表中每一项都必须是字符串')
    return splitScriptIntoStatements(item, engine)
  })
  if (segments.length > maxStatements) {
    throw new Error(`单次最多执行 ${maxStatements} 条 SQL 语句`)
  }
  const classified = segments.map(item => classifyDatabaseSql(item, engine))
  const mode = classified[0]!.mode
  if (classified.some(item => item.mode !== mode)) {
    throw new Error('单次调用不能混合读取和变更 SQL，请拆分后分别执行')
  }
  return { mode, statements: classified }
}
