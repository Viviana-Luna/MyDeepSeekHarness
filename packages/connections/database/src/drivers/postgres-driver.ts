/**
 * PostgreSQL 驱动实现：复用直连或 SSH 隧道流与 8 MiB 入站限制，强制严格 TLS 身份核验、
 * 精确文本/十六进制类型反序列化、单 Schema `search_path` 隔离、`pg_cancel_backend` 取消及全事务回滚。
 * 运行在后台 Runtime；每次操作独享连接并在 `finally` 中关闭。
 */
import type { Duplex } from 'node:stream'
import { checkServerIdentity, type PeerCertificate } from 'node:tls'
import pg, { type Client as PgClient, type FieldDef, type TypeOverridesLike } from 'pg'
import type {
  DatabaseBatchMutationResult,
  DatabaseMutationResultItem,
  DatabaseProfile,
  DatabaseResult,
} from '../../types.d.ts'
import { quoteIdentifier, validateIdentifierName } from '../dialect.ts'
import {
  createRowAccumulator,
  DATABASE_LIMITS,
  wrapLimitedWireStream,
  type DatabaseBatchMutationExecutionItem,
  type DatabaseReadTransportOptions,
  type DatabaseSocket,
  type OpenSocket,
} from './shared.ts'

const PG_OID_LABELS: Readonly<Record<number, string>> = {
  16: 'BOOL',
  17: 'BYTEA',
  19: 'NAME',
  20: 'INT8',
  21: 'INT2',
  23: 'INT4',
  25: 'TEXT',
  26: 'OID',
  114: 'JSON',
  700: 'FLOAT4',
  701: 'FLOAT8',
  1042: 'CHAR',
  1043: 'VARCHAR',
  1082: 'DATE',
  1083: 'TIME',
  1114: 'TIMESTAMP',
  1184: 'TIMESTAMPTZ',
  1186: 'INTERVAL',
  1700: 'NUMERIC',
  2950: 'UUID',
  3802: 'JSONB',
  1007: 'INT4[]',
  1009: 'TEXT[]',
  1016: 'INT8[]',
}

const PG_TEXT_TYPE_PARSERS: TypeOverridesLike = {
  getTypeParser(oid: number, format?: string) {
    if (format === 'binary') {
      return (value: unknown) => {
        if (value === null || value === undefined) return null
        if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
          return `0x${Buffer.from(value).toString('hex')}`
        }
        return String(value)
      }
    }
    return (value: unknown) => {
      if (value === null || value === undefined) return null
      const text = String(value)
      if (oid === 17 && text.startsWith('\\x')) return `0x${text.slice(2)}`
      return text
    }
  },
}

interface PgSocketShim extends Duplex {
  setNoDelay(noDelay?: boolean): void
  setKeepAlive(enable?: boolean, initialDelay?: number): void
  ref(): void
  unref(): void
  connect(): void
}

interface OpenPgSession {
  client: PgClient
  close(): Promise<void>
  destroyTransport(): void
}

interface PgCancelController {
  attach(running: boolean): void
  markDone(uncertain?: boolean): void
  stop(): Promise<void>
}

function buildPgStreamBridge(owned: DatabaseSocket): {
  stream: Duplex
  destroyAll(): Promise<void>
} {
  const limited = wrapLimitedWireStream(owned)
  const shim = limited.stream as PgSocketShim
  const underlying = owned.stream as Duplex & { connecting?: boolean }
  let earlyError: unknown
  const captureEarlyError = (error: unknown) => {
    earlyError = error
  }
  shim.on('error', captureEarlyError)
  shim.setNoDelay = () => {}
  shim.setKeepAlive = () => {}
  shim.ref = () => {}
  shim.unref = () => {}
  shim.connect = () => {
    if (earlyError) {
      const captured = earlyError
      earlyError = undefined
      process.nextTick(() => {
        shim.removeListener('error', captureEarlyError)
        shim.destroy(captured as Error)
      })
      return
    }
    if (underlying.connecting) {
      underlying.once('connect', () => {
        shim.removeListener('error', captureEarlyError)
        if (!shim.destroyed) shim.emit('connect')
      })
      return
    }
    process.nextTick(() => {
      shim.removeListener('error', captureEarlyError)
      if (!shim.destroyed) shim.emit('connect')
    })
  }
  return { stream: shim, destroyAll: limited.destroyAll }
}

function buildPgClient(profile: DatabaseProfile, password: string, stream: Duplex): PgClient {
  const useTls = profile.tlsEnabled !== false
  const identity = profile.tlsServerName || profile.host
  const client = new pg.Client({
    host: identity,
    port: profile.port,
    user: profile.username,
    password,
    database: profile.database?.trim() || 'postgres',
    stream,
    ssl: useTls
      ? {
          ...(profile.tlsCa ? { ca: profile.tlsCa } : {}),
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2' as const,
          checkServerIdentity: (_host: string, cert: PeerCertificate) =>
            checkServerIdentity(identity, cert),
        }
      : false,
    connectionTimeoutMillis: 10_000,
    types: PG_TEXT_TYPE_PARSERS,
  })
  client.on('error', () => {})
  return client
}

async function openPgSession(
  profile: DatabaseProfile,
  password: string,
  socket: OpenSocket,
  signal: AbortSignal,
): Promise<OpenPgSession> {
  signal.throwIfAborted()
  const owned = await socket(signal)
  const bridge = buildPgStreamBridge(owned)
  const client = buildPgClient(profile, password, bridge.stream)
  let closing: Promise<void> | undefined

  const destroyTransport = () => {
    const activeStream = (client as unknown as { connection?: { stream?: Duplex } }).connection
      ?.stream
    if (activeStream && activeStream !== bridge.stream) activeStream.destroy()
    bridge.stream.destroy()
  }

  const close = () =>
    (closing ??= (async () => {
      try {
        await Promise.race([
          client.end().catch(() => {}),
          new Promise<void>(resolve => setTimeout(resolve, 400)),
        ])
      } finally {
        await bridge.destroyAll()
      }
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
      client
        .connect()
        .then(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        })
        .catch(error => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        })
    })
    signal.throwIfAborted()
    return { client, close, destroyTransport }
  } catch (error) {
    await close()
    throw error
  }
}

async function waitForPgBackendIdle(
  control: PgClient,
  pid: number,
  cancelSignal: AbortSignal,
): Promise<void> {
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- 轮询服务端取消确认状态直到离开 active 或超时。
    const status = await control.query({
      text: 'SELECT state FROM pg_stat_activity WHERE pid = $1',
      values: [pid],
      rowMode: 'array',
    })
    if (status.rows[0]?.[0] !== 'active') return
    if (cancelSignal.aborted) throw new Error('远端语句仍在执行')
    // oxlint-disable-next-line no-await-in-loop -- 按固定 50ms 间隔退避轮询 pg_stat_activity。
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

function createPgCancelController(
  profile: DatabaseProfile,
  password: string,
  socket: OpenSocket,
  primary: OpenPgSession,
): PgCancelController {
  let running = false
  let completed = true
  let uncertain = false
  let attempted = false

  return {
    attach(isRunning) {
      running = isRunning
      completed = !isRunning
      uncertain = false
      attempted = false
    },
    markDone(wasUncertain = false) {
      completed = true
      if (wasUncertain) uncertain = true
    },
    async stop() {
      if (attempted || !running || (completed && !uncertain)) return
      attempted = true
      primary.destroyTransport()
      const pid = primary.client.processID
      if (!Number.isSafeInteger(pid)) {
        throw new Error('已关闭本地数据库连接，但未取得服务端进程号，远端执行状态未知')
      }
      let control: OpenPgSession | undefined
      try {
        const cancelSignal = AbortSignal.timeout(DATABASE_LIMITS.cancelMs)
        control = await openPgSession(profile, password, socket, cancelSignal)
        await control.client.query({
          text: 'SELECT pg_cancel_backend($1)',
          values: [pid],
          rowMode: 'array',
        })
        await waitForPgBackendIdle(control.client, pid!, cancelSignal)
        uncertain = false
      } catch {
        if (!completed || uncertain) {
          throw new Error('已关闭本地数据库连接，但未确认取消完成，远端执行状态未知')
        }
      } finally {
        await control?.close()
      }
    },
  }
}

function describePgField(field: FieldDef): { name: string; type: string } {
  return {
    name: field.name,
    type: PG_OID_LABELS[field.dataTypeID] ?? `OID_${field.dataTypeID}`,
  }
}

function isPgServerStatementError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const shaped = error as { code?: unknown; severity?: unknown }
  return (
    typeof shaped.code === 'string' &&
    typeof shaped.severity === 'string' &&
    shaped.severity !== 'FATAL' &&
    shaped.severity !== 'PANIC'
  )
}

async function beginPgTransaction(
  client: PgClient,
  mode: 'readonly' | 'readwrite',
  options?: DatabaseReadTransportOptions,
): Promise<void> {
  await client.query(mode === 'readonly' ? 'BEGIN TRANSACTION READ ONLY' : 'BEGIN')
  await client.query(`SET LOCAL statement_timeout = ${DATABASE_LIMITS.timeoutMs}`)
  await client.query(`SET LOCAL lock_timeout = ${DATABASE_LIMITS.timeoutMs}`)
  if (options?.searchSchema) {
    validateIdentifierName(options.searchSchema)
    // 严格限定单 Schema 搜索路径，防止无前缀表名静默落入 public 绕过表级策略。
    await client.query(
      `SET LOCAL search_path TO ${quoteIdentifier(options.searchSchema, 'postgresql')}`,
    )
  }
}

async function streamPgReadQuery(
  primary: OpenPgSession,
  controller: PgCancelController,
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
  let overLimitError: Error | undefined
  let truncated = false

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      input.signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }
    const onAbort = () => {
      controller.markDone(true)
      primary.destroyTransport()
      finish(input.signal.reason ?? new Error('数据库查询已取消'))
    }
    if (input.signal.aborted) {
      onAbort()
      return
    }
    input.signal.addEventListener('abort', onAbort, { once: true })
    const query = new pg.Query({
      text: input.sql,
      ...(input.values.length > 0 ? { values: [...input.values] } : {}),
      rowMode: 'array',
      types: PG_TEXT_TYPE_PARSERS,
    })
    controller.attach(true)
    query.on('row', (rawRow: unknown[], result: { fields: FieldDef[] }) => {
      if (settled || overLimitError || truncated) return
      try {
        if (!accumulator.hasColumns()) {
          accumulator.setColumns(result.fields.map(describePgField))
        }
        const row = rawRow.map(cell => (cell === null || cell === undefined ? null : String(cell)))
        if (!accumulator.pushRow(row)) truncated = true
      } catch (error) {
        overLimitError = error instanceof Error ? error : new Error('读取 PostgreSQL 数据失败')
      }
    })
    query.once('error', (error: unknown) => {
      const cleanlyFinished =
        !overLimitError && !input.signal.aborted && isPgServerStatementError(error)
      controller.markDone(!cleanlyFinished)
      finish(overLimitError ?? error)
    })
    query.once('end', (result: { fields: FieldDef[] }) => {
      if (!accumulator.hasColumns() && Array.isArray(result?.fields)) {
        try {
          accumulator.setColumns(result.fields.map(describePgField))
        } catch (error) {
          overLimitError ??=
            error instanceof Error ? error : new Error('查询列数或列名超过显示上限')
        }
      }
      controller.markDone(false)
      finish(overLimitError)
    })
    primary.client.query(query)
  })
  await controller.stop()
  input.signal.throwIfAborted()
  return accumulator.snapshot(startedAt)
}

/** 在 PostgreSQL `READ ONLY` 事务中执行单条有界只读查询。 */
export async function readPostgresDatabase(input: {
  profile: DatabaseProfile
  password: string
  socket: OpenSocket
  sql: string
  values: unknown[]
  limit: number
  signal: AbortSignal
  options?: DatabaseReadTransportOptions
}): Promise<DatabaseResult> {
  const { profile, password, socket, sql, values, limit, signal, options } = input
  const primary = await openPgSession(profile, password, socket, signal)
  const controller = createPgCancelController(profile, password, socket, primary)
  try {
    signal.throwIfAborted()
    await beginPgTransaction(primary.client, 'readonly', options)
    return await streamPgReadQuery(primary, controller, {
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

/** 在单一 PostgreSQL `READ ONLY` 事务中顺序执行多条查询并共享 2 MiB 总结果预算。 */
export async function readPostgresDatabaseBatch(input: {
  profile: DatabaseProfile
  password: string
  socket: OpenSocket
  queries: readonly string[]
  limitPerQuery: number
  signal: AbortSignal
  options?: DatabaseReadTransportOptions
}): Promise<DatabaseResult[]> {
  const { profile, password, socket, queries, limitPerQuery, signal, options } = input
  const primary = await openPgSession(profile, password, socket, signal)
  const controller = createPgCancelController(profile, password, socket, primary)
  try {
    signal.throwIfAborted()
    await beginPgTransaction(primary.client, 'readonly', options)
    const results: DatabaseResult[] = []
    let remainingBudget: number = DATABASE_LIMITS.resultBytes
    for (const sql of queries) {
      signal.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- 同一只读事务中严格顺序执行并递减结果预算。
      const result = await streamPgReadQuery(primary, controller, {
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

async function runPgMutationStatement(
  primary: OpenPgSession,
  controller: PgCancelController,
  sql: string,
  signal: AbortSignal,
): Promise<{ affectedRows: number }> {
  let affectedRows = 0
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }
    const onAbort = () => {
      controller.markDone(true)
      primary.destroyTransport()
      finish(signal.reason ?? new Error('数据库变更已取消'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const query = new pg.Query({ text: sql, rowMode: 'array', types: PG_TEXT_TYPE_PARSERS })
    controller.attach(true)
    query.once('error', error => {
      const cleanlyFinished = !signal.aborted && isPgServerStatementError(error)
      controller.markDone(!cleanlyFinished)
      finish(error)
    })
    query.once('end', result => {
      affectedRows = Number(result?.rowCount ?? 0)
      controller.markDone(false)
      finish()
    })
    primary.client.query(query)
  })
  await controller.stop()
  signal.throwIfAborted()
  return { affectedRows }
}

async function rollbackPgSafely(client: PgClient, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false
  try {
    await client.query('ROLLBACK')
    return true
  } catch {
    return false
  }
}

/** 在 PostgreSQL 单一事务中顺序执行批量 DML 与 DDL；任一语句失败均自动整体回滚。 */
export async function executePostgresDatabaseBatch(input: {
  profile: DatabaseProfile
  password: string
  socket: OpenSocket
  statements: readonly DatabaseBatchMutationExecutionItem[]
  signal: AbortSignal
  options?: DatabaseReadTransportOptions
}): Promise<DatabaseBatchMutationResult> {
  const { profile, password, socket, statements, signal, options } = input
  const startedAt = performance.now()
  const hasDdl = statements.some(item => item.operation === 'ddl')
  const primary = await openPgSession(profile, password, socket, signal)
  const controller = createPgCancelController(profile, password, socket, primary)
  const results: DatabaseMutationResultItem[] = []
  let totalAffectedRows = 0
  try {
    signal.throwIfAborted()
    await beginPgTransaction(primary.client, 'readwrite', options)
    for (const [index, item] of statements.entries()) {
      signal.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- 同一事务内必须按批次顺序执行每条语句。
      const { affectedRows } = await runPgMutationStatement(primary, controller, item.sql, signal)
      totalAffectedRows += affectedRows
      results.push({
        index,
        ...item,
        affectedRows,
        changedRows: item.operation === 'update' ? affectedRows : 0,
        insertId: null,
      })
    }
    await primary.client.query('COMMIT')
    return {
      results,
      totalAffectedRows,
      rolledBack: false,
      hasDdl,
      elapsedMs: Math.round(performance.now() - startedAt),
    }
  } catch (error) {
    await controller.stop()
    const detail = error instanceof Error ? error.message : '数据库变更失败'
    const failedIndex = results.length + 1
    const rolledBack = await rollbackPgSafely(primary.client, signal)
    throw new Error(
      rolledBack
        ? `第 ${failedIndex} 条语句执行失败，已自动回滚整个批次：${detail}`
        : `第 ${failedIndex} 条语句执行失败，且连接异常未能确认回滚：${detail}`,
      { cause: error },
    )
  } finally {
    await primary.close()
  }
}
