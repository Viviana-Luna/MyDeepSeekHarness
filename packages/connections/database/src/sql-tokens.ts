/**
 * SQL 词法扫描与多语句切分模块：依据不同数据库引擎的引号、注释及转义方言解析 SQL，
 * 拒绝未闭合结构、危险扩展字面量与可执行注释。
 * 运行在后台 Runtime，纯函数实现，无外部状态或资源占用。
 */
import type { DatabaseEngine } from '../types.d.ts'
import { quoteIdentifier, validateIdentifierName } from './dialect.ts'

export { quoteIdentifier }

/** 单个 SQL 词法单元及其在原始 SQL 中的起止偏移。 */
export interface SqlToken {
  readonly text: string
  readonly raw: string
  readonly kind: 'word' | 'quoted' | 'string' | 'number' | 'symbol'
  readonly start: number
  readonly end: number
}

/** 按顶层分号拆出的单条 SQL 原文及其对应词法序列。 */
export interface SqlStatementSlice {
  readonly raw: string
  readonly tokens: readonly SqlToken[]
}

/** 通用 SQL 安全扫描产出的词法单元（保留标识符语义并清空字符串字面量正文）。 */
export interface ScannedSqlToken {
  readonly text: string
  readonly raw: string
  readonly kind: 'word' | 'quoted' | 'string' | 'number' | 'symbol'
  readonly start: number
  readonly end: number
}

const MAX_SQL_TOKENS = 16_384
const MAX_BATCH_STATEMENTS = 50
const MAX_TOTAL_SQL_BYTES = 256 * 1024

const SPACE_RE = /^\s+/u
const NUMBER_RE = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/u
const WORD_RE = /^[A-Za-z_][A-Za-z0-9_$]*/u
const STANDARD_SYMBOL_RE = /^(?:::|\|\||<=|>=|<>|!=|[(),.*+\-/%=<>;:])/u
const MYSQL_SYMBOL_RE = /^(?:<=>|<=|>=|<>|!=|[(),.*+\-/%=<>;:])/u
const NON_STANDARD_ESCAPE_RE = /^(?:[Ee]'|[Uu]&['"]|\$[A-Za-z0-9_]*\$)/u

/** 判断引擎是否采用 ANSI 标准双引号标识符且单引号不启用反斜杠转义（PostgreSQL 与 SQLite）。 */
export function usesStandardSqlQuotes(engine: DatabaseEngine): boolean {
  return engine === 'postgresql' || engine === 'sqlite'
}

function assertSqlBufferWithinLimit(sql: string): void {
  if (typeof sql !== 'string' || Buffer.byteLength(sql, 'utf8') > MAX_TOTAL_SQL_BYTES) {
    throw new Error('SQL 内容不能为空或超过 256 KiB 限制')
  }
}

function rejectNonStandardLiteral(rest: string, engine: DatabaseEngine): void {
  if (usesStandardSqlQuotes(engine) && NON_STANDARD_ESCAPE_RE.test(rest)) {
    throw new Error('暂不支持美元定界、Unicode 或扩展转义字符串/标识符')
  }
}

function advancePastQuoted(
  sql: string,
  start: number,
  quote: string,
  allowBackslashEscape: boolean,
): number {
  let cursor = start + 1
  while (cursor < sql.length) {
    const ch = sql[cursor]
    if (allowBackslashEscape && ch === '\\') {
      if (cursor + 1 >= sql.length) throw new Error('SQL 字符串转义未闭合')
      cursor += 2
      continue
    }
    if (ch === quote) {
      if (sql[cursor + 1] === quote) {
        cursor += 2
        continue
      }
      return cursor + 1
    }
    cursor += 1
  }
  throw new Error('SQL 引号或标识符未闭合')
}

function advancePastBlockComment(sql: string, offset: number, engine: DatabaseEngine): number {
  if (!usesStandardSqlQuotes(engine) && sql.startsWith('/*!', offset)) {
    throw new Error('SQL 不支持可执行注释（/*!）')
  }
  let depth = 1
  let cursor = offset + 2
  while (cursor < sql.length && depth > 0) {
    const pair = sql.slice(cursor, cursor + 2)
    // PostgreSQL 支持嵌套块注释，必须按深度配对，防止内层提前闭合导致后续语句逃逸。
    if (engine === 'postgresql' && pair === '/*') {
      depth += 1
      cursor += 2
      continue
    }
    if (pair === '*/') {
      depth -= 1
      cursor += 2
      continue
    }
    cursor += 1
  }
  if (depth !== 0) throw new Error('SQL 块注释未闭合')
  return cursor
}

function trySkipComment(sql: string, offset: number, engine: DatabaseEngine): number | null {
  const isLineDash = sql.startsWith('--', offset)
  const isMysqlHash = !usesStandardSqlQuotes(engine) && sql[offset] === '#'
  if (isLineDash || isMysqlHash) {
    const nl = sql.indexOf('\n', offset)
    return nl < 0 ? sql.length : nl + 1
  }
  if (sql.startsWith('/*', offset)) {
    return advancePastBlockComment(sql, offset, engine)
  }
  return null
}

function readDelimitedToken(input: {
  sql: string
  offset: number
  engine: DatabaseEngine
  keepRawText: boolean
}): SqlToken {
  const { sql, offset, engine, keepRawText } = input
  const quote = sql[offset]!
  const standard = usesStandardSqlQuotes(engine)
  if (standard && quote === '`') {
    throw new Error('当前数据库引擎请使用双引号 "..." 引用标识符，不要使用反引号')
  }
  const isIdentifier = standard ? quote === '"' : quote === '`'
  const allowBackslash = !standard && quote !== '`'
  const end = advancePastQuoted(sql, offset, quote, allowBackslash)
  const raw = sql.slice(offset, end)
  const kind: SqlToken['kind'] = isIdentifier ? 'quoted' : 'string'
  if (keepRawText) return { raw, text: raw, kind, start: offset, end }
  if (!isIdentifier) return { raw, text: '', kind, start: offset, end }
  const unescaped = raw.slice(1, -1).replaceAll(`${quote}${quote}`, quote)
  return { raw, text: unescaped, kind, start: offset, end }
}

function readGeneralPlainToken(rest: string, offset: number, engine: DatabaseEngine): SqlToken {
  const word = WORD_RE.exec(rest)
  if (word) {
    const raw = word[0]
    return { raw, text: raw.toUpperCase(), kind: 'word', start: offset, end: offset + raw.length }
  }
  const num = NUMBER_RE.exec(rest)
  if (num) {
    const raw = num[0]
    return { raw, text: raw, kind: 'number', start: offset, end: offset + raw.length }
  }
  const isTwoCharOp =
    usesStandardSqlQuotes(engine) && (rest.startsWith('::') || rest.startsWith('||'))
  const raw = isTwoCharOp ? rest.slice(0, 2) : rest[0]!
  return { raw, text: raw, kind: 'symbol', start: offset, end: offset + raw.length }
}

function readStrictPlainToken(sql: string, offset: number, engine: DatabaseEngine): SqlToken {
  const rest = sql.slice(offset)
  const num = NUMBER_RE.exec(rest)
  if (num) {
    const raw = num[0]
    return { raw, text: raw, kind: 'number', start: offset, end: offset + raw.length }
  }
  const word = WORD_RE.exec(rest)
  if (word) {
    const raw = word[0]
    return { raw, text: raw.toUpperCase(), kind: 'word', start: offset, end: offset + raw.length }
  }
  const symbolRe = usesStandardSqlQuotes(engine) ? STANDARD_SYMBOL_RE : MYSQL_SYMBOL_RE
  const sym = symbolRe.exec(rest)
  if (!sym) throw new Error(`SQL 包含不支持的字符或变量（第 ${offset + 1} 字符附近）`)
  if (sym[0] === ':' && sql[offset + 1] === '=') {
    throw new Error('SQL 不支持用户变量赋值（:=）')
  }
  const raw = sym[0]
  return { raw, text: raw, kind: 'symbol', start: offset, end: offset + raw.length }
}

/**
 * 扫描完整 SQL 的词法单元以支持子查询、CTE、窗口函数与普通注释的安全边界审查。
 * 字符串字面量正文会被置空避免误判关键字；可执行注释（`/*!`）与非标准转义字符串直接拒绝。
 * @throws SQL 超长、注释/引号未闭合、包含可执行注释或超过词法数量上限时抛出。
 */
export function scanSqlTokens(
  sql: string,
  maxTokens = MAX_SQL_TOKENS,
  engine: DatabaseEngine = 'mysql',
): ScannedSqlToken[] {
  assertSqlBufferWithinLimit(sql)
  const tokens: ScannedSqlToken[] = []
  let offset = 0
  while (offset < sql.length) {
    const rest = sql.slice(offset)
    const ws = SPACE_RE.exec(rest)
    if (ws) {
      offset += ws[0].length
      continue
    }
    const afterComment = trySkipComment(sql, offset, engine)
    if (afterComment !== null) {
      offset = afterComment
      continue
    }
    rejectNonStandardLiteral(rest, engine)
    const head = rest[0]!
    const token =
      head === "'" || head === '"' || head === '`'
        ? readDelimitedToken({ sql, offset, engine, keepRawText: false })
        : readGeneralPlainToken(rest, offset, engine)
    tokens.push(token)
    offset = token.end
    if (tokens.length > maxTokens) throw new Error('SQL 过于复杂，超过词法数量限制')
  }
  return tokens
}

/**
 * 将 SQL 严格切分为词法单元列表，供单表读写与 DDL 语法子集解析器使用。
 * 遇到任何注释、用户变量赋值（`:=`）或未白名单化符号立即拒绝。
 * @throws SQL 超长、包含注释/非法字符或引号未闭合时抛出。
 */
export function tokenizeSql(
  sql: string,
  maxTokens = MAX_SQL_TOKENS,
  engine: DatabaseEngine = 'mysql',
): SqlToken[] {
  assertSqlBufferWithinLimit(sql)
  const tokens: SqlToken[] = []
  let offset = 0
  while (offset < sql.length) {
    const rest = sql.slice(offset)
    const ws = SPACE_RE.exec(rest)
    if (ws) {
      offset += ws[0].length
      continue
    }
    const hasComment =
      rest.startsWith('--') ||
      rest.startsWith('/*') ||
      (!usesStandardSqlQuotes(engine) && rest.startsWith('#'))
    if (hasComment) throw new Error('SQL 不支持注释（--、/*、#）')
    rejectNonStandardLiteral(rest, engine)
    const head = rest[0]!
    const token =
      head === "'" || head === '"' || head === '`'
        ? readDelimitedToken({ sql, offset, engine, keepRawText: true })
        : readStrictPlainToken(sql, offset, engine)
    tokens.push(token)
    offset = token.end
    if (tokens.length > maxTokens) throw new Error('SQL 过于复杂，超过词法数量限制')
  }
  return tokens
}

/**
 * 按顶层分号将 SQL 拆分为独立语句切片，保留每条语句源码以保证底层逐条发送执行。
 * @throws 无有效语句或数量超出 `maxStatements` 上限时抛出。
 */
export function splitSqlStatements(
  sql: string,
  maxStatements = MAX_BATCH_STATEMENTS,
  engine: DatabaseEngine = 'mysql',
): SqlStatementSlice[] {
  const allTokens = tokenizeSql(sql, MAX_SQL_TOKENS, engine)
  const slices: SqlStatementSlice[] = []
  let bucket: SqlToken[] = []
  const flushBucket = () => {
    if (bucket.length === 0) return
    slices.push({
      raw: sql.slice(bucket[0]!.start, bucket.at(-1)!.end),
      tokens: bucket,
    })
    bucket = []
  }
  for (const token of allTokens) {
    if (token.text === ';') flushBucket()
    else bucket.push(token)
  }
  flushBucket()
  if (slices.length === 0) throw new Error('请输入至少一条有效 SQL 语句')
  if (slices.length > maxStatements) {
    throw new Error(`单次批量最多支持 ${maxStatements} 条 SQL 语句`)
  }
  return slices
}

/** 将反引号、双引号或无引号词法标识符还原为真实名称，并校验合法性与长度。 */
export function unquoteIdentifier(token: SqlToken): string {
  let identifier = ''
  if (token.kind === 'quoted') {
    const delimiter = token.raw[0]
    if (delimiter === '`' || delimiter === '"') {
      identifier = token.raw.slice(1, -1).replaceAll(`${delimiter}${delimiter}`, delimiter)
    }
  } else if (token.kind === 'word') {
    identifier = token.raw
  }
  validateIdentifierName(identifier, '数据库、表或列名称无效')
  return identifier
}
