/**
 * 模型数据变更（DML）与结构变更（DDL）准入入口：拆分最多 50 条写语句，
 * 解析 `INSERT` / `UPDATE` / `DELETE` 并委派 DDL 子模块提取表目标与风险提示。
 * 运行在后台 Runtime，纯语法分析模块无外部资源占用。
 */
import type {
  DatabaseEngine,
  DatabaseMutationOperation,
  DatabaseStatementTarget,
} from '../types.d.ts'
import { parseSelectFromCursor, readQualifiedTable, TokenCursor } from './read-query.ts'
import { splitSqlStatements, type SqlStatementSlice } from './sql-tokens.ts'
import { assertSafeDdlTokens, parseDdlMutation } from './write-ddl.ts'

/** 经过语法与安全子集准入校验的单条写或 DDL 语句描述。 */
export interface AdmittedMutationStatement {
  readonly sql: string
  readonly operation: DatabaseMutationOperation
  readonly schema: string
  readonly table: string
  readonly targets: readonly DatabaseStatementTarget[]
  readonly summary: string
  readonly risks: readonly string[]
}

const MAX_MUTATION_BATCH = 50
const SQLITE_CONFLICT_POLICIES = new Set(['ABORT', 'FAIL', 'IGNORE', 'REPLACE', 'ROLLBACK'])
const DDL_HEADS = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME'])
const DELETE_CLAUSE_STOPS = new Set(['WHERE', 'ORDER', 'LIMIT', 'RETURNING'])

function parseAssignmentList(cursor: TokenCursor): void {
  do {
    cursor.readQualifiedColumn()
    cursor.require('=')
    cursor.parseExpression()
  } while (cursor.take(','))
}

function parseOrderByAndLimit(cursor: TokenCursor): void {
  if (cursor.take('ORDER')) {
    cursor.require('BY')
    do {
      cursor.parseExpression()
      if (!cursor.take('ASC')) cursor.take('DESC')
    } while (cursor.take(','))
  }
  if (cursor.take('LIMIT')) cursor.readInteger()
}

function parseReturningClause(cursor: TokenCursor): void {
  if (cursor.engine !== 'postgresql' && cursor.engine !== 'sqlite') return
  if (!cursor.take('RETURNING')) return
  do {
    cursor.parseExpression()
    if (cursor.take('AS')) cursor.readIdentifier()
  } while (cursor.take(','))
}

function parseInsertUpsertTail(cursor: TokenCursor): void {
  if (!cursor.take('ON')) return
  const supportsOnConflict = cursor.engine === 'postgresql' || cursor.engine === 'sqlite'
  if (supportsOnConflict && cursor.take('CONFLICT')) {
    if (cursor.take('(')) {
      cursor.readIdentifier()
      while (cursor.take(',')) cursor.readIdentifier()
      cursor.require(')')
    }
    cursor.require('DO')
    if (cursor.take('NOTHING')) return
    cursor.require('UPDATE')
    cursor.require('SET')
    parseAssignmentList(cursor)
    if (cursor.take('WHERE')) cursor.parseExpression()
    return
  }
  cursor.require('DUPLICATE')
  cursor.require('KEY')
  cursor.require('UPDATE')
  parseAssignmentList(cursor)
}

function parseInsertPayload(
  cursor: TokenCursor,
  defaultDatabase: string | null,
  targets: DatabaseStatementTarget[],
): void {
  if (cursor.take('(')) {
    cursor.readIdentifier()
    while (cursor.take(',')) cursor.readIdentifier()
    cursor.require(')')
  }
  if (cursor.take('VALUES') || cursor.take('VALUE')) {
    do {
      cursor.require('(')
      cursor.parseExpression()
      while (cursor.take(',')) cursor.parseExpression()
      cursor.require(')')
    } while (cursor.take(','))
    return
  }
  if (cursor.peek() === 'SELECT') {
    targets.push(
      ...parseSelectFromCursor(cursor, defaultDatabase, { allowJoins: true, requireTable: true }),
    )
    return
  }
  cursor.fail('INSERT 仅支持 VALUES、SET 或 SELECT 写入')
}

function parseInsert(
  cursor: TokenCursor,
  raw: string,
  defaultDatabase: string | null,
): AdmittedMutationStatement {
  cursor.require('INSERT')
  if (cursor.engine === 'sqlite' && cursor.take('OR')) {
    const policy = cursor.peek()
    if (!policy || !SQLITE_CONFLICT_POLICIES.has(policy)) {
      cursor.fail('INSERT OR 冲突策略无效')
    }
    cursor.index += 1
  } else {
    cursor.take('IGNORE')
  }
  cursor.take('INTO')
  const target = readQualifiedTable(cursor, defaultDatabase)
  const targets: DatabaseStatementTarget[] = [{ ...target, operation: 'insert' }]
  const isMysqlFamily = cursor.engine === 'mysql' || cursor.engine === 'mariadb'
  if (isMysqlFamily && cursor.take('SET')) {
    parseAssignmentList(cursor)
    if (cursor.index !== cursor.tokens.length) cursor.fail('INSERT SET 包含不支持的后续子句')
    return {
      sql: raw,
      operation: 'insert',
      ...target,
      targets,
      summary: `INSERT ${target.schema}.${target.table}`,
      risks: [],
    }
  }
  parseInsertPayload(cursor, defaultDatabase, targets)
  parseInsertUpsertTail(cursor)
  parseReturningClause(cursor)
  if (cursor.index !== cursor.tokens.length) cursor.fail('INSERT 语句存在未识别的结尾内容')
  return {
    sql: raw,
    operation: 'insert',
    ...target,
    targets,
    summary: `INSERT ${target.schema}.${target.table}`,
    risks: [],
  }
}

function parseUpdate(
  cursor: TokenCursor,
  raw: string,
  defaultDatabase: string | null,
): AdmittedMutationStatement {
  cursor.require('UPDATE')
  cursor.take('IGNORE')
  const target = readQualifiedTable(cursor, defaultDatabase)
  if (cursor.take('AS')) cursor.readIdentifier()
  else if (cursor.peek() !== 'SET') cursor.readIdentifier()
  cursor.require('SET')
  parseAssignmentList(cursor)
  const hasWhere = cursor.take('WHERE')
  if (hasWhere) cursor.parseExpression()
  parseOrderByAndLimit(cursor)
  parseReturningClause(cursor)
  if (cursor.index !== cursor.tokens.length) cursor.fail('UPDATE 仅支持单表更新')
  return {
    sql: raw,
    operation: 'update',
    ...target,
    targets: [{ ...target, operation: 'update' }],
    summary: `UPDATE ${target.schema}.${target.table}`,
    risks: hasWhere ? [] : ['无 WHERE 条件（将更新整张表）'],
  }
}

function parseDelete(
  cursor: TokenCursor,
  raw: string,
  defaultDatabase: string | null,
): AdmittedMutationStatement {
  cursor.require('DELETE')
  cursor.require('FROM')
  const target = readQualifiedTable(cursor, defaultDatabase)
  const next = cursor.peek()
  if (cursor.take('AS')) cursor.readIdentifier()
  else if (next !== undefined && !DELETE_CLAUSE_STOPS.has(next)) cursor.readIdentifier()
  const hasWhere = cursor.take('WHERE')
  if (hasWhere) cursor.parseExpression()
  parseOrderByAndLimit(cursor)
  parseReturningClause(cursor)
  if (cursor.index !== cursor.tokens.length) cursor.fail('DELETE 仅支持单表删除')
  return {
    sql: raw,
    operation: 'delete',
    ...target,
    targets: [{ ...target, operation: 'delete' }],
    summary: `DELETE ${target.schema}.${target.table}`,
    risks: hasWhere ? [] : ['无 WHERE 条件（将删除整张表所有数据）'],
  }
}

function parseSingleMutation(
  slice: SqlStatementSlice,
  defaultDatabase: string | null,
  engine: DatabaseEngine,
): AdmittedMutationStatement {
  const cursor = new TokenCursor(
    slice.tokens,
    '仅支持单条或多条 INSERT、UPDATE、DELETE 与表/库/索引/视图 DDL',
    engine,
  )
  const head = cursor.peek()
  if (head === 'INSERT') return parseInsert(cursor, slice.raw, defaultDatabase)
  if (head === 'UPDATE') return parseUpdate(cursor, slice.raw, defaultDatabase)
  if (head === 'DELETE') return parseDelete(cursor, slice.raw, defaultDatabase)
  if (head && DDL_HEADS.has(head)) {
    assertSafeDdlTokens(slice.tokens, engine)
    return parseDdlMutation(cursor, slice.raw, defaultDatabase)
  }
  throw new Error(
    `不支持的变更语句类型 ${head ?? ''}，仅支持 INSERT、UPDATE、DELETE 与表/库/索引/视图 DDL`,
  )
}

/**
 * 批量解析并准入模型提交的写操作与 DDL 语句（支持分号脚本 `sql` 或显式 `statements` 数组，最多 50 条）。
 * @throws 语句为空、超出 50 条限制、语法越界或引用系统库/系统保留表时抛出。
 */
export function admitMutateStatements(
  input: { sql?: string; statements?: readonly string[] },
  defaultDatabase: string | null,
  engine: DatabaseEngine = 'mysql',
): AdmittedMutationStatement[] {
  const rawInputs: string[] = []
  if (typeof input.sql === 'string' && input.sql.trim()) rawInputs.push(input.sql)
  if (Array.isArray(input.statements)) {
    for (const item of input.statements) {
      if (typeof item !== 'string') throw new Error('statements 列表中每一项必须是 SQL 字符串')
      if (item.trim()) rawInputs.push(item)
    }
  }
  if (rawInputs.length === 0) throw new Error('请通过 sql 或 statements 提供至少一条变更语句')
  const slices = rawInputs.flatMap(item => splitSqlStatements(item, MAX_MUTATION_BATCH, engine))
  if (slices.length > MAX_MUTATION_BATCH) {
    throw new Error('单次批量最多支持 50 条变更语句')
  }
  return slices.map(slice => parseSingleMutation(slice, defaultDatabase, engine))
}
