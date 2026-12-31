/**
 * SQLite 隔离工作子进程入口：通过 stdin 接收单次 JSON 任务，使用 `node:sqlite` 执行有界只读查询或
 * `BEGIN IMMEDIATE` 原子写事务，并将 JSON 信封写回 stdout；进程级隔离使外部可凭 `SIGKILL` 立即中断长查询。
 * 运行在独立 Node / `ELECTRON_RUN_AS_NODE` 子进程；每次任务结束即关闭数据库句柄并退出。
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type {
  DatabaseBatchMutationResult,
  DatabaseMutationResultItem,
  DatabaseResult,
} from '../../types.d.ts'
import {
  createRowAccumulator,
  encodeCell,
  type DatabaseBatchMutationExecutionItem,
} from './shared.ts'

interface SqliteReadTask {
  readonly mode: 'read'
  readonly filePath: string
  readonly sql: string
  readonly values: unknown[]
  readonly limit: number
  readonly cellBytes: number
  readonly resultBytes: number
}

interface SqliteReadBatchTask {
  readonly mode: 'readBatch'
  readonly filePath: string
  readonly queries: readonly string[]
  readonly limitPerQuery: number
  readonly cellBytes: number
  readonly resultBytes: number
}

interface SqliteExecuteBatchTask {
  readonly mode: 'executeBatch'
  readonly filePath: string
  readonly statements: readonly DatabaseBatchMutationExecutionItem[]
}

type SqliteWorkerTask = SqliteReadTask | SqliteReadBatchTask | SqliteExecuteBatchTask

function openSqliteHandle(filePath: string, readOnly: boolean): DatabaseSync {
  return new DatabaseSync(filePath, {
    readOnly,
    allowExtension: false,
    timeout: 5_000,
    readBigInts: true,
    returnArrays: true,
    enableDoubleQuotedStringLiterals: false,
  })
}

function normalizeSqlParams(values: readonly unknown[]): SQLInputValue[] {
  return values.map((value): SQLInputValue => {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'bigint' ||
      value instanceof Uint8Array
    ) {
      return value
    }
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    }
    if (typeof value === 'boolean') return value ? 1 : 0
    return String(value)
  })
}

function executeSingleRead(
  db: DatabaseSync,
  input: {
    sql: string
    values: readonly unknown[]
    limit: number
    byteBudget: number
    cellBytes: number
  },
): DatabaseResult {
  const startedAt = performance.now()
  const statement = db.prepare(input.sql)
  statement.setReadBigInts(true)
  statement.setReturnArrays(true)
  const accumulator = createRowAccumulator({
    limit: input.limit,
    byteBudget: input.byteBudget,
    cellBytes: input.cellBytes,
  })
  accumulator.setColumns(
    statement.columns().map(column => ({
      name: column.name,
      type: column.type ?? '',
    })),
  )
  for (const rawRow of statement.iterate(...normalizeSqlParams(input.values))) {
    if (!Array.isArray(rawRow)) throw new Error('SQLite 没有返回数组格式读取结果')
    if (!accumulator.pushRow(rawRow.map(encodeCell))) break
  }
  return accumulator.snapshot(startedAt)
}

function handleReadTask(task: SqliteReadTask): DatabaseResult {
  const db = openSqliteHandle(task.filePath, true)
  try {
    db.exec('PRAGMA query_only = ON;')
    return executeSingleRead(db, {
      sql: task.sql,
      values: task.values,
      limit: task.limit,
      byteBudget: task.resultBytes,
      cellBytes: task.cellBytes,
    })
  } finally {
    if (db.isOpen) db.close()
  }
}

function handleReadBatchTask(task: SqliteReadBatchTask): DatabaseResult[] {
  const db = openSqliteHandle(task.filePath, true)
  try {
    db.exec('PRAGMA query_only = ON;')
    const results: DatabaseResult[] = []
    let remainingBudget = task.resultBytes
    for (const sql of task.queries) {
      const result = executeSingleRead(db, {
        sql,
        values: [],
        limit: task.limitPerQuery,
        byteBudget: Math.max(4096, remainingBudget),
        cellBytes: task.cellBytes,
      })
      results.push(result)
      remainingBudget = Math.max(0, remainingBudget - result.bytes)
    }
    return results
  } finally {
    if (db.isOpen) db.close()
  }
}

function extractInsertId(
  item: DatabaseBatchMutationExecutionItem,
  affectedRows: number,
  lastInsertRowid: number | bigint | undefined,
): string | null {
  const hasInsertId =
    item.operation === 'insert' &&
    affectedRows > 0 &&
    lastInsertRowid !== undefined &&
    lastInsertRowid !== 0n &&
    lastInsertRowid !== 0
  return hasInsertId ? String(lastInsertRowid) : null
}

function handleExecuteBatchTask(task: SqliteExecuteBatchTask): DatabaseBatchMutationResult {
  const startedAt = performance.now()
  const hasDdl = task.statements.some(item => item.operation === 'ddl')
  const db = openSqliteHandle(task.filePath, false)
  const results: DatabaseMutationResultItem[] = []
  let totalAffectedRows = 0
  try {
    db.exec('BEGIN IMMEDIATE;')
    for (const [index, item] of task.statements.entries()) {
      const outcome = db.prepare(item.sql).run()
      const affectedRows = Number(outcome.changes ?? 0)
      totalAffectedRows += affectedRows
      results.push({
        index,
        ...item,
        affectedRows,
        changedRows: item.operation === 'update' ? affectedRows : 0,
        insertId: extractInsertId(item, affectedRows, outcome.lastInsertRowid),
      })
    }
    db.exec('COMMIT;')
    return {
      results,
      totalAffectedRows,
      rolledBack: false,
      hasDdl,
      elapsedMs: Math.round(performance.now() - startedAt),
    }
  } catch (error) {
    let rolledBack = true
    try {
      if (db.isTransaction) db.exec('ROLLBACK;')
    } catch {
      rolledBack = false
    }
    const detail = error instanceof Error ? error.message : 'SQLite 变更失败'
    const failedIndex = results.length + 1
    throw new Error(
      rolledBack
        ? `第 ${failedIndex} 条语句执行失败，已自动回滚整个批次：${detail}`
        : `第 ${failedIndex} 条语句执行失败，且无法确认回滚：${detail}`,
      { cause: error },
    )
  } finally {
    if (db.isOpen) db.close()
  }
}

function dispatchWorkerTask(task: SqliteWorkerTask): unknown {
  if (task.mode === 'read') return handleReadTask(task)
  if (task.mode === 'readBatch') return handleReadBatchTask(task)
  return handleExecuteBatchTask(task)
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function writeEnvelope(payload: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`, error => {
      if (error) reject(error)
      else resolve()
    })
  })
}

async function main(): Promise<void> {
  try {
    const raw = await readAllStdin()
    if (!raw.trim()) throw new Error('SQLite 子进程未收到执行任务参数')
    const task = JSON.parse(raw) as SqliteWorkerTask
    await writeEnvelope({ ok: true, value: dispatchWorkerTask(task) })
  } catch (error) {
    await writeEnvelope({
      ok: false,
      message: error instanceof Error ? error.message : 'SQLite 执行失败',
    })
  }
}

void main()
