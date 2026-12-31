/**
 * 只读 SELECT 安全子集语法解析器：面向桌面单表查询与带表级权限的模型查询，
 * 校验表达式白名单函数、JOIN 关联条件并提取涉及的业务库表集合。
 * 运行在后台 Runtime，纯语法分析模块，无外部资源或状态。
 */
import type { DatabaseEngine, DatabaseStatementTarget } from '../types.d.ts'
import { isSystemSchema, isSystemTable, quoteIdentifier } from './dialect.ts'
import { splitSqlStatements, unquoteIdentifier, type SqlToken } from './sql-tokens.ts'

export { quoteIdentifier }

/** 经过安全子集校验的只读 SELECT 语句及其涉及的业务表目标。 */
export interface AdmittedReadQuery {
  readonly sql: string
  readonly targets: readonly DatabaseStatementTarget[]
}

const SAFE_FUNCTIONS = new Set([
  'COUNT',
  'SUM',
  'MIN',
  'MAX',
  'AVG',
  'ABS',
  'ROUND',
  'FLOOR',
  'CEIL',
  'CEILING',
  'LOWER',
  'UPPER',
  'LENGTH',
  'CHAR_LENGTH',
  'COALESCE',
  'IFNULL',
  'NULLIF',
  'IF',
  'CONCAT',
  'CONCAT_WS',
  'SUBSTRING',
  'SUBSTR',
  'TRIM',
  'LTRIM',
  'RTRIM',
  'REPLACE',
  'LEFT',
  'RIGHT',
  'DATE',
  'YEAR',
  'MONTH',
  'DAY',
  'HOUR',
  'MINUTE',
  'SECOND',
  'NOW',
  'CURDATE',
  'CURRENT_TIMESTAMP',
  'UNIX_TIMESTAMP',
  'FROM_UNIXTIME',
  'DATE_FORMAT',
  'DATEDIFF',
  'TIMESTAMPDIFF',
  'GREATEST',
  'LEAST',
  'HEX',
  'JSON_EXTRACT',
  'JSON_UNQUOTE',
  'JSON_LENGTH',
  'JSON_CONTAINS',
  'JSON_OBJECT',
  'JSON_ARRAY',
  'JSON_TYPE',
  'JSON_TYPEOF',
  'JSON_VALID',
  'JSON_ARRAY_LENGTH',
  'JSON_BUILD_OBJECT',
  'JSON_BUILD_ARRAY',
  'JSON_GROUP_ARRAY',
  'JSON_GROUP_OBJECT',
  'JSONB_TYPEOF',
  'JSONB_ARRAY_LENGTH',
  'JSONB_EXTRACT_PATH',
  'JSONB_EXTRACT_PATH_TEXT',
  'JSONB_BUILD_OBJECT',
  'JSONB_BUILD_ARRAY',
  'DATE_TRUNC',
  'DATE_PART',
  'TO_CHAR',
  'AGE',
  'STRING_AGG',
  'ARRAY_AGG',
  'SPLIT_PART',
  'BTRIM',
  'POSITION',
  'STRPOS',
  'FORMAT',
  'STRFTIME',
  'DATETIME',
  'TIME',
  'JULIANDAY',
  'UNIXEPOCH',
  'PRINTF',
  'GROUP_CONCAT',
  'TOTAL',
  'TYPEOF',
  'IIF',
  'INSTR',
  'UNICODE',
  'CHAR',
  'TRUNC',
  'POWER',
  'SQRT',
])

const SCHEMA_TOOL_HINT =
  '需要探活连接或读取结构时，请改用 database_schema：先执行 action="schemas" 列出数据库，再用 action="tables" 和 schema 读取表清单'

const CLAUSE_KEYWORDS = new Set([
  'FROM',
  'WHERE',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'ASC',
  'DESC',
  'AND',
  'OR',
  'NOT',
  'IS',
  'IN',
  'LIKE',
  'ILIKE',
  'BETWEEN',
  'AS',
  'BY',
  'SELECT',
  'DISTINCT',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'CROSS',
  'OUTER',
  'ON',
  'USING',
  'UNION',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'INTO',
  'OUTFILE',
  'DUMPFILE',
  'FOR',
  'LOCK',
  'RETURNING',
  'NULL',
  'TRUE',
  'FALSE',
])

const LITERAL_KEYWORDS = new Set([
  '*',
  'NULL',
  'TRUE',
  'FALSE',
  'DEFAULT',
  'CURRENT_DATE',
  'CURRENT_TIME',
  'CURRENT_TIMESTAMP',
])

const COMMON_COMPARISONS = new Set([
  '=',
  '!=',
  '<>',
  '<',
  '>',
  '<=',
  '>=',
  'IS',
  'IN',
  'LIKE',
  'BETWEEN',
  'NOT',
])

function binaryPrecedence(operator: string | undefined, engine: DatabaseEngine): number {
  if (!operator) return 0
  if (operator === 'OR') return 1
  if (operator === 'AND') return 2
  if (COMMON_COMPARISONS.has(operator)) return 3
  if (operator === 'ILIKE' && engine === 'postgresql') return 3
  if (operator === '<=>' && engine !== 'postgresql') return 3
  if (operator === '+' || operator === '-') return 4
  if (operator === '||' && (engine === 'postgresql' || engine === 'sqlite')) return 4
  if (operator === '*' || operator === '/' || operator === '%') return 5
  return 0
}

/** 面向只读与变更语句解析器共享的顺序词法游标及优先级爬升表达式解析器。 */
export class TokenCursor {
  index = 0
  private nesting = 0

  /** 构造词法游标，并记录错误提示前缀与目标引擎方言。 */
  constructor(
    readonly tokens: readonly SqlToken[],
    private readonly errorPrefix = 'SQL 不在支持范围内',
    readonly engine: DatabaseEngine = 'mysql',
  ) {}

  /** 查看相对当前位置偏移 `offset` 处的标准化词法文本。 */
  peek(offset = 0): string | undefined {
    return this.tokens[this.index + offset]?.text
  }

  /** 返回当前位置对应的完整词法单元。 */
  current(): SqlToken | undefined {
    return this.tokens[this.index]
  }

  /** 若当前词法文本等于 `expected` 则前进一步并返回 `true`。 */
  take(expected: string): boolean {
    if (this.peek() !== expected) return false
    this.index += 1
    return true
  }

  /** 断言当前词法文本等于 `expected`，否则立即抛出语法错误。 */
  require(expected: string): void {
    if (!this.take(expected)) this.fail()
  }

  /** 在当前游标位置抛出带统一前缀与定位信息的拒绝错误。 */
  fail(reason?: string): never {
    const detail = reason ? `：${reason}` : `（第 ${this.index + 1} 项附近）`
    throw new Error(`${this.errorPrefix}${detail}`)
  }

  /** 读取一个合法标识符并解引用返回其真实名称。 */
  readIdentifier(): string {
    const token = this.current()
    const isQuoted = token?.kind === 'quoted'
    const isPlainWord = token?.kind === 'word' && !CLAUSE_KEYWORDS.has(token.text)
    if (!token || (!isQuoted && !isPlainWord)) this.fail()
    this.index += 1
    return unquoteIdentifier(token)
  }

  /** 读取可选带表/库限定符的列或通配符引用（如 `col`、`a.col`、`db.t.*`）。 */
  readQualifiedColumn(): void {
    this.readIdentifier()
    if (!this.take('.')) return
    if (this.take('*')) return
    this.readIdentifier()
    if (this.take('.') && !this.take('*')) {
      this.readIdentifier()
    }
  }

  /** 读取无符号安全整数（用于 LIMIT / OFFSET 与类型精度参数）。 */
  readInteger(): number {
    const token = this.tokens[this.index]
    this.index += 1
    const numeric = token?.kind === 'number' && /^\d+$/u.test(token.text) ? Number(token.text) : NaN
    if (!Number.isSafeInteger(numeric)) this.fail()
    return numeric
  }

  /** 解析白名单表达式，限制最大递归深度为 32 层以防栈溢出。 */
  parseExpression(minPrecedence = 0): void {
    this.nesting += 1
    if (this.nesting > 32) this.fail('表达式嵌套过深')
    this.parseAtom()
    while (this.engine === 'postgresql' && this.take('::')) {
      this.parsePgTypeCast()
    }
    this.parseOperatorTail(minPrecedence)
    this.nesting -= 1
  }

  private parsePgTypeCast(): void {
    this.readIdentifier()
    if (this.take('.')) this.readIdentifier()
    if (!this.take('(')) return
    this.readInteger()
    while (this.take(',')) this.readInteger()
    this.require(')')
  }

  private parseAtom(): void {
    if (this.take('+') || this.take('-') || this.take('NOT')) {
      this.parseExpression(7)
      return
    }
    if (this.take('(')) {
      this.parseExpression()
      this.require(')')
      return
    }
    if (this.take('CASE')) {
      this.parseCaseWhen()
      return
    }
    const head = this.peek()
    if (head && LITERAL_KEYWORDS.has(head)) {
      this.index += 1
      return
    }
    const token = this.current()
    if (token?.kind === 'string' || token?.kind === 'number') {
      this.index += 1
      return
    }
    if (this.peek(1) === '(') {
      this.parseWhitelistedCall()
      return
    }
    this.readQualifiedColumn()
  }

  private parseCaseWhen(): void {
    if (this.peek() !== 'WHEN') this.parseExpression()
    let branchCount = 0
    while (this.take('WHEN')) {
      branchCount += 1
      this.parseExpression()
      this.require('THEN')
      this.parseExpression()
    }
    if (branchCount === 0) this.fail()
    if (this.take('ELSE')) this.parseExpression()
    this.require('END')
  }

  private parseWhitelistedCall(): void {
    const token = this.current()
    const fnName = this.peek()
    if (!token || token.kind !== 'word' || !fnName || !SAFE_FUNCTIONS.has(fnName)) {
      this.fail('包含不支持的函数或子查询')
    }
    this.index += 2
    if (this.take(')')) return
    this.take('DISTINCT')
    this.parseExpression()
    while (this.take(',')) this.parseExpression()
    this.require(')')
  }

  private consumeNegatedOperator(): string {
    const next = this.peek()
    const allowed =
      this.engine === 'postgresql' ? ['IN', 'LIKE', 'ILIKE', 'BETWEEN'] : ['IN', 'LIKE', 'BETWEEN']
    if (!next || !allowed.includes(next)) this.fail()
    this.index += 1
    return next
  }

  private parseOperatorTail(minPrecedence: number): void {
    for (;;) {
      const op = this.peek()
      const prec = binaryPrecedence(op, this.engine)
      if (prec === 0 || prec <= minPrecedence) break
      this.index += 1
      const effective = op === 'NOT' ? this.consumeNegatedOperator() : op
      if (effective === 'IS') {
        this.take('NOT')
        this.require('NULL')
      } else if (effective === 'IN') {
        this.require('(')
        this.parseExpression()
        while (this.take(',')) this.parseExpression()
        this.require(')')
      } else if (effective === 'BETWEEN') {
        this.parseExpression(prec)
        this.require('AND')
        this.parseExpression(prec)
      } else {
        this.parseExpression(prec)
      }
    }
  }
}

function buildSystemSchemaError(schema: string, hint?: string): Error {
  return new Error(`不允许访问系统库 ${schema}${hint ? `；${hint}` : ''}`)
}

/**
 * 读取 `[schema.]table` 表定位并校验数据库非空且未触及系统库或系统保留表。
 * @throws 未指定默认库、SQLite 非 `main` 命名空间、系统库或系统保留表时抛出。
 */
export function readQualifiedTable(
  cursor: TokenCursor,
  defaultDatabase: string | null,
  systemSchemaHint?: string,
): { schema: string; table: string } {
  const first = cursor.readIdentifier()
  if (cursor.take('.')) {
    const second = cursor.readIdentifier()
    if (isSystemSchema(first, cursor.engine)) {
      throw buildSystemSchemaError(first, systemSchemaHint)
    }
    if (cursor.engine === 'sqlite' && first !== 'main') {
      throw new Error('SQLite 本地数据库仅支持 main 命名空间')
    }
    if (isSystemTable(second, cursor.engine)) {
      throw new Error(`不允许访问系统保留表 ${second}`)
    }
    return { schema: first, table: second }
  }
  if (!defaultDatabase) {
    throw new Error('请使用 库名.表名 指定数据库，或在参数 database / 默认库中指定目标数据库')
  }
  if (isSystemSchema(defaultDatabase, cursor.engine)) {
    throw buildSystemSchemaError(defaultDatabase, systemSchemaHint)
  }
  if (isSystemTable(first, cursor.engine)) {
    throw new Error(`不允许访问系统保留表 ${first}`)
  }
  return { schema: defaultDatabase, table: first }
}

function consumeOptionalAlias(cursor: TokenCursor): void {
  if (cursor.take('AS')) {
    cursor.readIdentifier()
    return
  }
  const token = cursor.current()
  const isAliasCandidate =
    token?.kind === 'quoted' || (token?.kind === 'word' && !CLAUSE_KEYWORDS.has(token.text))
  if (isAliasCandidate) cursor.index += 1
}

function consumeJoinHeader(cursor: TokenCursor): boolean {
  if (cursor.take('JOIN')) return true
  if (cursor.take('INNER') || cursor.take('CROSS')) {
    cursor.require('JOIN')
    return true
  }
  if (cursor.take('LEFT') || cursor.take('RIGHT')) {
    cursor.take('OUTER')
    cursor.require('JOIN')
    return true
  }
  return false
}

function parseExpressionClause(
  cursor: TokenCursor,
  options: { allowAlias: boolean; allowOrder: boolean },
): void {
  do {
    cursor.parseExpression()
    if (options.allowAlias) consumeOptionalAlias(cursor)
    if (options.allowOrder && !cursor.take('ASC')) cursor.take('DESC')
  } while (cursor.take(','))
}

function parseJoinCondition(cursor: TokenCursor): void {
  if (cursor.take('ON')) {
    cursor.parseExpression()
    return
  }
  if (cursor.take('USING')) {
    cursor.require('(')
    cursor.readIdentifier()
    while (cursor.take(',')) cursor.readIdentifier()
    cursor.require(')')
    return
  }
  cursor.fail('JOIN 必须带有 ON 或 USING 条件')
}

function parseFromAndJoins(
  cursor: TokenCursor,
  defaultDatabase: string | null,
  allowJoins: boolean,
  systemSchemaHint?: string,
): DatabaseStatementTarget[] {
  const targets: DatabaseStatementTarget[] = []
  if (!cursor.take('FROM')) return targets
  const mainTable = readQualifiedTable(cursor, defaultDatabase, systemSchemaHint)
  targets.push({ ...mainTable, operation: 'select' })
  consumeOptionalAlias(cursor)
  while (consumeJoinHeader(cursor)) {
    if (!allowJoins) cursor.fail('手动单表查询编辑器暂不支持 JOIN')
    const joined = readQualifiedTable(cursor, defaultDatabase, systemSchemaHint)
    targets.push({ ...joined, operation: 'select' })
    consumeOptionalAlias(cursor)
    parseJoinCondition(cursor)
  }
  return targets
}

/**
 * 从游标当前位置解析完整 SELECT 语句并返回引用到的全部表目标（供查询与 `INSERT ... SELECT` / `CREATE VIEW` 复用）。
 */
export function parseSelectFromCursor(
  cursor: TokenCursor,
  defaultDatabase: string | null,
  options: {
    allowJoins: boolean
    requireTable: boolean
    missingTableHint?: string
    systemSchemaHint?: string
  },
): DatabaseStatementTarget[] {
  cursor.require('SELECT')
  cursor.take('DISTINCT')
  parseExpressionClause(cursor, { allowAlias: true, allowOrder: false })
  const targets = parseFromAndJoins(
    cursor,
    defaultDatabase,
    options.allowJoins,
    options.systemSchemaHint,
  )
  if (options.requireTable && targets.length === 0) {
    cursor.fail(options.missingTableHint ?? '模型查询必须明确指定 FROM 目标表')
  }
  if (cursor.take('WHERE')) cursor.parseExpression()
  if (cursor.take('GROUP')) {
    cursor.require('BY')
    parseExpressionClause(cursor, { allowAlias: false, allowOrder: false })
  }
  if (cursor.take('HAVING')) cursor.parseExpression()
  if (cursor.take('ORDER')) {
    cursor.require('BY')
    parseExpressionClause(cursor, { allowAlias: false, allowOrder: true })
  }
  if (cursor.take('LIMIT')) {
    cursor.readInteger()
    if (cursor.take(',') || cursor.take('OFFSET')) cursor.readInteger()
  }
  return targets
}

/**
 * 校验桌面工作区手动输入的单表只读 SELECT 语句并返回清洗后的原文。
 * @throws 语句为空、超 64 KiB、包含多语句或超出只读语法子集时抛出。
 */
export function admitReadQuery(sql: string, engine: DatabaseEngine = 'mysql'): string {
  if (typeof sql !== 'string' || !sql.trim() || Buffer.byteLength(sql) > 65_536) {
    throw new Error('请输入不超过 64 KiB 的 SELECT')
  }
  const statements = splitSqlStatements(sql, 20, engine)
  if (statements.length !== 1) {
    throw new Error('SQL 不在当前只读子集内；只允许执行单条 SELECT 查询')
  }
  const first = statements[0]!
  const cursor = new TokenCursor(
    first.tokens,
    'SQL 不在当前只读子集内；支持单表 SELECT、WHERE、GROUP BY、HAVING、ORDER BY 和 LIMIT',
    engine,
  )
  // 手动工作区允许无前缀单表查询，由所选或默认命名空间解析，故以占位名通过语法校验。
  parseSelectFromCursor(cursor, '__manual__', { allowJoins: false, requireTable: false })
  if (cursor.index !== first.tokens.length) cursor.fail()
  return first.raw
}

/**
 * 批量校验模型提交的受限表级 SELECT 语句（最多 20 条），并提取每条语句访问的业务库表列表。
 * @throws 语句列表为空、超过 20 条、触及系统库/系统保留表或包含非只读语法时抛出。
 */
export function admitReadQueries(
  input: string | readonly string[],
  defaultDatabase: string | null,
  engine: DatabaseEngine = 'mysql',
): AdmittedReadQuery[] {
  const inputs = typeof input === 'string' ? [input] : input
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error('请提供至少一条 SELECT 查询语句')
  }
  const slices = inputs.flatMap(item => splitSqlStatements(item, 20, engine))
  if (slices.length > 20) throw new Error('单次查询最多包含 20 条 SELECT 语句')
  return slices.map(slice => {
    const cursor = new TokenCursor(
      slice.tokens,
      '查询 SQL 不在只读支持范围内（支持单条或多条 SELECT、JOIN、WHERE、GROUP BY、HAVING、ORDER BY、LIMIT，暂不支持子查询与 UNION）',
      engine,
    )
    const targets = parseSelectFromCursor(cursor, defaultDatabase, {
      allowJoins: true,
      requireTable: true,
      missingTableHint: `模型查询必须明确指定 FROM 业务表；${SCHEMA_TOOL_HINT}`,
      systemSchemaHint: SCHEMA_TOOL_HINT,
    })
    if (cursor.index !== slice.tokens.length) cursor.fail()
    return { sql: slice.raw, targets }
  })
}
