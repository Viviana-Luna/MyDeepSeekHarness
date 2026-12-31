/**
 * MySQL 与 MariaDB 驱动实现：负责建立带严格 TLS 证书身份核验和 8 MiB 入站限制的会话连接，
 * 执行有界只读事务查询、基于同账号控制连接 `KILL QUERY` 的可靠取消以及批量 DML/DDL 变更。
 * 运行在后台 Runtime；每次操作独享连接与可选控制连接，在 `finally` 中彻底关闭。
 */
import { isIP } from 'node:net'
import { Duplex } from 'node:stream'
import { checkServerIdentity, TLSSocket } from 'node:tls'
import mysql from 'mysql2'
import type { Connection, FieldPacket, Query } from 'mysql2'
import type {
  DatabaseBatchMutationResult,
  DatabaseMutationResultItem,
  DatabaseProfile,
  DatabaseResult,
} from '../../types.d.ts'
import {
  createRowAccumulator,
  DATABASE_LIMITS,
  encodeCell,
  wrapLimitedWireStream,
  type DatabaseBatchMutationExecutionItem,
  type OpenSocket,
} from './shared.ts'

/** 已完成认证的 MySQL / MariaDB 连接句柄，调用方须在结束时执行 `close()`。 */
export interface DatabaseConnection {
  connection: Connection
  close(): Promise<void>
}

interface CancelController {
  attach(query: Query): void
  stop(): Promise<void>
}

interface MysqlOkPacket {
  affectedRows?: number
  changedRows?: number
  insertId?: number | string | bigint
}

const EXACT_TEXT_TYPES = new Set([
  'DECIMAL',
  'NEWDECIMAL',
  'TINY',
  'SHORT',
  'LONG',
  'LONGLONG',
  'INT24',
  'FLOAT',
  'DOUBLE',
  'YEAR',
  'DATE',
  'NEWDATE',
  'DATETIME',
  'DATETIME2',
  'TIMESTAMP',
  'TIMESTAMP2',
  'TIME',
  'TIME2',
])

const BINARY_BUFFER_TYPES = new Set(['GEOMETRY', 'VECTOR', 'BIT'])

const MYSQL_TYPE_NAMES = new Map<number, string>(
  Object.entries(mysql.Types)
    .filter(([, code]) => typeof code === 'number')
    .map(([name, code]) => [Number(code), name]),
)

function attachStrictTlsCheck(connection: Connection, expectedIdentity: string): void {
  // mysql2 默认跳过 IP 目标的证书 SAN 校验；在 TLS 握手收尾强制执行主机/IP 身份核对。
  const tlsTarget = connection as Connection & {
    stream: Duplex
    startTLS(onSecure: (error?: Error) => void): void
  }
  const originalStartTls = tlsTarget.startTLS.bind(tlsTarget)
  tlsTarget.startTLS = onSecure => {
    originalStartTls(error => {
      if (error) {
        onSecure(error)
        return
      }
      if (!(tlsTarget.stream instanceof TLSSocket)) {
        onSecure(new Error('数据库没有建立可校验的 TLS 连接'))
        return
      }
      onSecure(checkServerIdentity(expectedIdentity, tlsTarget.stream.getPeerCertificate(true)))
    })
  }
}

function buildMysqlConnection(
  profile: DatabaseProfile,
  password: string,
  stream: Duplex,
): Connection {
  const useTls = profile.tlsEnabled !== false
  const identity = profile.tlsServerName || profile.host
  const connection = mysql.createConnection({
    host: identity,
    port: profile.port,
    stream,
    user: profile.username,
    password,
    ...(profile.database ? { database: profile.database } : {}),
    ...(useTls
      ? {
          ssl: {
            ...(profile.tlsCa ? { ca: profile.tlsCa } : {}),
            rejectUnauthorized: true,
            verifyIdentity: !isIP(identity),
            minVersion: 'TLSv1.2' as const,
          },
        }
      : {}),
    connectTimeout: 10_000,
    multipleStatements: false,
    flags: ['-LOCAL_FILES'],
    rowsAsArray: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    dateStrings: true,
    jsonStrings: true,
    typeCast(field, next) {
      if (EXACT_TEXT_TYPES.has(field.type)) return field.string()
      if (field.type === 'JSON') return field.string('utf8')
      if (BINARY_BUFFER_TYPES.has(field.type)) return field.buffer()
      return next()
    },
  })
  if (useTls) attachStrictTlsCheck(connection, identity)
  connection.on('error', () => {})
  return connection
}

/**
 * 打开并认证受 8 MiB 入站流量限制与严格 TLS 保护的 MySQL / MariaDB 连接。
 * @throws 握手、认证、TLS 身份校验失败或取消信号触发时抛出，并确保底层套接字已关闭。
 */
export async function openMysqlDatabase(
  profile: DatabaseProfile,
  password: string,
  socket: OpenSocket,
  signal: AbortSignal,
): Promise<DatabaseConnection> {
  signal.throwIfAborted()
  const ownedSocket = await socket(signal)
  const limited = wrapLimitedWireStream(ownedSocket)
  const connection = buildMysqlConnection(profile, password, limited.stream)
  let closing: Promise<void> | undefined
  const close = () =>
    (closing ??= (async () => {
      connection.destroy()
      await limited.destroyAll()
    })())

  try {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        void close()
        reject(signal.reason)
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      connection.connect(error => {
        signal.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve()
      })
    })
    signal.throwIfAborted()
    return { connection, close }
  } catch (error) {
    await close()
    throw error
  }
}

function waitForQueryOrTimeout(
  queryDone: Promise<void> | undefined,
  timeoutSignal: AbortSignal,
): Promise<void> {
  return Promise.race([
    queryDone ?? Promise.resolve(),
    new Promise<never>((_resolve, reject) => {
      const fail = () => reject(new Error('查询结束未确认'))
      if (timeoutSignal.aborted) fail()
      else timeoutSignal.addEventListener('abort', fail, { once: true })
    }),
  ])
}

async function verifyThreadStopped(control: Connection, threadId: number): Promise<void> {
  const [rows] = await control.promise().execute({
    sql: 'SELECT ID FROM information_schema.PROCESSLIST WHERE ID = ? AND COMMAND = ?',
    values: [threadId, 'Query'],
    typeCast: (_field, next) => next(),
    timeout: DATABASE_LIMITS.cancelMs,
  })
  if (!Array.isArray(rows) || rows.length > 0) {
    throw new Error('远端语句仍在执行')
  }
}

function createMysqlCancelController(
  profile: DatabaseProfile,
  password: string,
  socket: OpenSocket,
  connection: Connection,
): CancelController {
  let activeQuery: Query | undefined
  let completed = false
  let uncertain = false
  let attempted = false
  let queryDone: Promise<void> | undefined

  const attach = (query: Query): void => {
    activeQuery = query
    completed = false
    uncertain = false
    attempted = false
    queryDone = new Promise<void>(resolve => {
      query.once('end', () => {
        completed = true
        resolve()
      })
      query.once('error', (error: { errno?: number }) => {
        uncertain = !Number.isInteger(error.errno)
        completed = true
        resolve()
      })
    })
  }

  const stop = async (): Promise<void> => {
    if (attempted || !activeQuery || (completed && !uncertain)) return
    attempted = true
    let control: DatabaseConnection | undefined
    try {
      const cancelSignal = AbortSignal.timeout(DATABASE_LIMITS.cancelMs)
      // 控制连接不绑定默认库，避免失效默认库阻碍 KILL QUERY 发送。
      control = await openMysqlDatabase(
        { ...profile, database: null },
        password,
        socket,
        cancelSignal,
      )
      const threadId = connection.threadId
      if (!Number.isSafeInteger(threadId)) throw new Error('数据库线程身份不可用')
      await control.connection
        .promise()
        .query({ sql: `KILL QUERY ${threadId}`, timeout: DATABASE_LIMITS.cancelMs })
      await waitForQueryOrTimeout(queryDone, cancelSignal)
      // 本地流中断不等于远端语句已终止，借 PROCESSLIST 复核目标线程不再处于 Query 状态。
      if (uncertain) {
        await verifyThreadStopped(control.connection, threadId)
        uncertain = false
      }
    } catch {
      if (!completed || uncertain) {
        throw new Error('已关闭本地数据库连接，但未确认取消完成，远端执行状态未知')
      }
    } finally {
      await control?.close()
    }
  }

  return { attach, stop }
}

/**
 * 为 MySQL / MariaDB 会话应用只读超时上限；遇到未知系统变量（errno 1193）时自动切换至另一方言变量。
 */
export async function applyMysqlReadTimeout(
  connection: Connection,
  profile: DatabaseProfile,
): Promise<void> {
  const seconds = Math.max(1, DATABASE_LIMITS.timeoutMs / 1000)
  const mariadbSql = `SET SESSION max_statement_time = ${seconds}`
  const mysqlSql = `SET SESSION max_execution_time = ${DATABASE_LIMITS.timeoutMs}`
  const [primarySql, fallbackSql] =
    profile.engine === 'mariadb' ? [mariadbSql, mysqlSql] : [mysqlSql, mariadbSql]
  try {
    await connection.promise().query({ sql: primarySql, timeout: 5000 })
  } catch (error) {
    if ((error as { errno?: number })?.errno !== 1193) throw error
    try {
      await connection.promise().query({ sql: fallbackSql, timeout: 5000 })
    } catch (fallbackError) {
      if ((fallbackError as { errno?: number })?.errno !== 1193) throw fallbackError
    }
  }
}

function dispatchMysqlRead(connection: Connection, sql: string, values: unknown[]): Query {
  if (values.length === 0) return connection.query({ sql, rowsAsArray: true })
  return connection.execute({
    sql,
    values,
    rowsAsArray: true,
    typeCast: (field, next) => (BINARY_BUFFER_TYPES.has(field.type) ? field.buffer() : next()),
  })
}

async function streamMysqlReadQuery(
  connection: Connection,
  controller: CancelController,
  input: {
    sql: string
    values: unknown[]
    limit: number
    byteBudget: number
    signal: AbortSignal
  },
): Promise<DatabaseResult> {
  const startedAt = performance.now()
  const accumulator = createRowAccumulator({ limit: input.limit, byteBudget: input.byteBudget })
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      input.signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }
    const onAbort = () => finish(input.signal.reason ?? new Error('数据库查询已取消'))
    if (input.signal.aborted) {
      onAbort()
      return
    }
    input.signal.addEventListener('abort', onAbort, { once: true })
    const query = dispatchMysqlRead(connection, input.sql, input.values)
    controller.attach(query)
    query.on('fields', (fields: FieldPacket[]) => {
      if (settled) return
      try {
        accumulator.setColumns(
          fields.map(field => ({
            name: field.name,
            type: MYSQL_TYPE_NAMES.get(field.columnType ?? field.type ?? 0) ?? 'UNKNOWN',
          })),
        )
      } catch (error) {
        finish(error)
      }
    })
    query.on('result', (raw: unknown[]) => {
      if (settled) return
      try {
        if (!Array.isArray(raw)) throw new Error('数据库没有返回读取结果')
        if (!accumulator.pushRow(raw.map(encodeCell))) finish()
      } catch (error) {
        finish(error)
      }
    })
    query.once('error', finish)
    query.once('end', () => finish())
  })
  await controller.stop()
  input.signal.throwIfAborted()
  return accumulator.snapshot(startedAt)
}

/** 在 MySQL / MariaDB `READ ONLY` 事务中执行单条有界只读查询。 */
export async function readMysqlDatabase(input: {
  profile: DatabaseProfile
  password: string
  socket: OpenSocket
  sql: string
  values: unknown[]
  limit: number
  signal: AbortSignal
}): Promise<DatabaseResult> {
  const { profile, password, socket, sql, values, limit, signal } = input
  const primary = await openMysqlDatabase(profile, password, socket, signal)
  const controller = createMysqlCancelController(profile, password, socket, primary.connection)
  try {
    signal.throwIfAborted()
    await applyMysqlReadTimeout(primary.connection, profile)
    await primary.connection.promise().query({ sql: 'START TRANSACTION READ ONLY', timeout: 5000 })
    signal.throwIfAborted()
    return await streamMysqlReadQuery(primary.connection, controller, {
      sql,
      values,
      limit,
      byteBudget: DATABASE_LIMITS.resultBytes,
      signal,
    })
  } catch (error) {
    await controller.stop()
    throw error
  } finally {
    await primary.close()
  }
}

/** 在单一 MySQL / MariaDB `READ ONLY` 事务内顺序执行多条查询并共享 2 MiB 总结果预算。 */
export async function readMysqlDatabaseBatch(input: {
  profile: DatabaseProfile
  password: string
  socket: OpenSocket
  queries: readonly string[]
  limitPerQuery: number
  signal: AbortSignal
}): Promise<DatabaseResult[]> {
  const { profile, password, socket, queries, limitPerQuery, signal } = input
  const primary = await openMysqlDatabase(profile, password, socket, signal)
  const controller = createMysqlCancelController(profile, password, socket, primary.connection)
  try {
    signal.throwIfAborted()
    await applyMysqlReadTimeout(primary.connection, profile)
    await primary.connection.promise().query({ sql: 'START TRANSACTION READ ONLY', timeout: 5000 })
    const results: DatabaseResult[] = []
    let remainingBudget: number = DATABASE_LIMITS.resultBytes
    for (const sql of queries) {
      signal.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- 同一只读事务连接上必须按语句顺序执行并递减预算。
      const result = await streamMysqlReadQuery(primary.connection, controller, {
        sql,
        values: [],
        limit: limitPerQuery,
        byteBudget: Math.max(4096, remainingBudget),
        signal,
      })
      results.push(result)
      remainingBudget = Math.max(0, remainingBudget - result.bytes)
    }
    return results
  } catch (error) {
    await controller.stop()
    throw error
  } finally {
    await primary.close()
  }
}

async function runMysqlMutationStatement(
  connection: Connection,
  controller: CancelController,
  sql: string,
  signal: AbortSignal,
): Promise<{ affectedRows: number; changedRows: number; insertId: string | null }> {
  let affectedRows = 0
  let changedRows = 0
  let insertId: string | null = null
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }
    const onAbort = () => finish(signal.reason ?? new Error('数据库变更已取消'))
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const query = connection.query({ sql })
    controller.attach(query)
    query.on('result', (packet: unknown) => {
      if (settled || Array.isArray(packet) || typeof packet !== 'object' || packet === null) return
      const ok = packet as MysqlOkPacket
      affectedRows = Number(ok.affectedRows ?? 0)
      changedRows = Number(ok.changedRows ?? 0)
      if (ok.insertId !== undefined && ok.insertId !== 0 && String(ok.insertId) !== '0') {
        insertId = String(ok.insertId)
      }
    })
    query.once('error', finish)
    query.once('end', () => finish())
  })
  await controller.stop()
  signal.throwIfAborted()
  return { affectedRows, changedRows, insertId }
}

async function rollbackMysqlSafely(connection: Connection): Promise<boolean> {
  try {
    await connection.promise().query({ sql: 'ROLLBACK', timeout: 5000 })
    return true
  } catch {
    return false
  }
}

function formatMysqlBatchFailure(input: {
  hasDdl: boolean
  completedCount: number
  rolledBack: boolean
  detail: string
}): Error {
  const failedIndex = input.completedCount + 1
  if (!input.hasDdl) {
    return new Error(
      input.rolledBack
        ? `第 ${failedIndex} 条语句执行失败，已自动回滚整个批次：${input.detail}`
        : `第 ${failedIndex} 条语句执行失败，且连接异常未能确认回滚：${input.detail}`,
    )
  }
  const message =
    input.completedCount > 0
      ? `第 ${failedIndex} 条语句执行失败；此前 ${input.completedCount} 条语句可能已因 DDL 隐式提交而生效：${input.detail}`
      : `第 ${failedIndex} 条语句执行失败：${input.detail}`
  return new Error(message)
}

/** 顺序执行 MySQL / MariaDB 批量写与 DDL 语句；纯 DML 启用单事务自动回滚，含 DDL 时给出隐式提交提示。 */
export async function executeMysqlDatabaseBatch(input: {
  profile: DatabaseProfile
  password: string
  socket: OpenSocket
  statements: readonly DatabaseBatchMutationExecutionItem[]
  signal: AbortSignal
}): Promise<DatabaseBatchMutationResult> {
  const { profile, password, socket, statements, signal } = input
  const startedAt = performance.now()
  const hasDdl = statements.some(item => item.operation === 'ddl')
  const primary = await openMysqlDatabase(profile, password, socket, signal)
  const controller = createMysqlCancelController(profile, password, socket, primary.connection)
  const results: DatabaseMutationResultItem[] = []
  let totalAffectedRows = 0
  try {
    signal.throwIfAborted()
    const lockWaitSeconds = Math.ceil(DATABASE_LIMITS.timeoutMs / 1000)
    await primary.connection
      .promise()
      .query({ sql: `SET SESSION lock_wait_timeout = ${lockWaitSeconds}`, timeout: 5000 })
    if (!hasDdl) {
      await primary.connection.promise().query({ sql: 'START TRANSACTION', timeout: 5000 })
    }
    for (const [index, item] of statements.entries()) {
      signal.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- 批量变更在同一事务与锁上下文中严格串行执行。
      const outcome = await runMysqlMutationStatement(
        primary.connection,
        controller,
        item.sql,
        signal,
      )
      totalAffectedRows += outcome.affectedRows
      results.push({ index, ...item, ...outcome })
    }
    if (!hasDdl) {
      await primary.connection.promise().query({ sql: 'COMMIT', timeout: 5000 })
    }
    const label = profile.engine === 'mariadb' ? 'MariaDB' : 'MySQL'
    return {
      results,
      totalAffectedRows,
      rolledBack: false,
      hasDdl,
      elapsedMs: Math.round(performance.now() - startedAt),
      ...(hasDdl
        ? {
            warning: `本批次包含 DDL 结构变更；${label} 会对 DDL 隐式提交，已完成语句无法作为整体事务回滚。`,
          }
        : {}),
    }
  } catch (error) {
    await controller.stop()
    const detail = error instanceof Error ? error.message : '数据库变更失败'
    const rolledBack = hasDdl ? false : await rollbackMysqlSafely(primary.connection)
    throw formatMysqlBatchFailure({ hasDdl, completedCount: results.length, rolledBack, detail })
  } finally {
    await primary.close()
  }
}
