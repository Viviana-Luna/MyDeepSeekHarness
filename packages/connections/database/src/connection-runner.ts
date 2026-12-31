/**
 * 数据库连接执行调度器：维护单连接独占槽、最多 8 并发上限、Agent FIFO 串行排队、
 * 凭据信封按需解密与错误口令脱敏、超时/租约取消联动以及 SQLite 索引详情展开。
 * 运行在后台 Runtime；拥有运行中操作的 `AbortController`，退出或编辑时由 `closeConnection`/`closeOwned` 释放。
 */
import type { ConnectionAccess, ConnectionLease } from '@mydsh/connection-access'
import type { DatabaseProfile, DatabaseResult } from '../types.d.ts'
import { connectionDatabaseForRun, quoteIdentifier, validateIdentifierName } from './dialect.ts'
import {
  databaseCredentialKey,
  toPublicDatabaseProfile,
  type StoredDatabaseRecord,
} from './profile-store.ts'
import { DATABASE_LIMITS, readDatabaseBatch, type OpenSocket } from './transport.ts'

/** 正在执行的单个数据库操作句柄，用于状态查询与主动取消。 */
export interface ActiveDatabaseOperation {
  readonly controller: AbortController
  readonly done: Promise<unknown>
  readonly lease: ConnectionLease | undefined
}

/** `DatabaseOperationRunner.run` 的执行输入参数。 */
export interface RunDatabaseOperationInput<T> {
  readonly id: string
  readonly database: string | null
  readonly catalog?: string | null
  readonly omitDefaultDatabase?: boolean
  readonly signal: AbortSignal
  readonly lifetimeSignal: AbortSignal
  readonly lease: ConnectionLease | undefined
  readonly assertLease?: (lease: ConnectionLease) => void
  readonly readStored: (id: string) => Promise<StoredDatabaseRecord>
  readonly openSecret: (id: string, envelope: unknown, signal: AbortSignal) => Promise<string>
  readonly createSocket: (profile: DatabaseProfile) => OpenSocket
  readonly beforeExecute?: (stored: StoredDatabaseRecord) => Promise<void>
  readonly execute: (context: {
    profile: DatabaseProfile
    password: string
    socket: OpenSocket
    signal: AbortSignal
    selectedSchema: string | null
  }) => Promise<T>
}

const MAX_CONCURRENT_OPERATIONS = 8

function redactPasswordError(error: unknown, password: string | undefined): Error {
  let message = '数据库操作失败'
  if (error instanceof Error) {
    message = error.name === 'TimeoutError' ? '数据库操作超过 20 秒，已停止执行' : error.message
  }
  return new Error(password ? message.replaceAll(password, '[已隐藏]') : message)
}

/** 维护每个连接独占执行状态与 Agent 串行队列的操作运行器。 */
export class DatabaseOperationRunner {
  private readonly operations = new Map<string, ActiveDatabaseOperation>()
  private readonly agentQueues = new Map<string, Promise<void>>()

  /** 返回当前处于运行中的全部数据库连接 ID 列表。 */
  busyIds(): string[] {
    return [...this.operations.keys()]
  }

  /** 查询指定连接当前活跃操作句柄（若空闲则返回 `undefined`）。 */
  getActive(id: string): ActiveDatabaseOperation | undefined {
    return this.operations.get(id)
  }

  /** 将同连接上的 Agent 调用排入 FIFO 队列，并等待桌面手动操作结束后再执行。 */
  enqueueAgent<T>(input: {
    id: string
    signal: AbortSignal
    lifetimeSignal: AbortSignal
    work: () => Promise<T>
  }): Promise<T> {
    const { id, signal, lifetimeSignal, work } = input
    databaseCredentialKey(id)
    const prior = this.agentQueues.get(id) ?? Promise.resolve()
    const run = prior.then(async () => {
      signal.throwIfAborted()
      lifetimeSignal.throwIfAborted()
      const active = this.operations.get(id)
      if (active) await active.done.catch(() => {})
      signal.throwIfAborted()
      lifetimeSignal.throwIfAborted()
      return work()
    })
    const settled = run.then(
      () => undefined,
      () => undefined,
    )
    const tracked = settled.then(() => {
      if (this.agentQueues.get(id) === tracked) this.agentQueues.delete(id)
    })
    this.agentQueues.set(id, tracked)
    return run
  }

  /**
   * 在独占连接槽与统一取消/超时信号保护下执行单次数据库交互，结束后复核配置版本未漂移。
   */
  run<T>(input: RunDatabaseOperationInput<T>): Promise<T> {
    const { id, database, catalog, lease, assertLease } = input
    if (lease) assertLease?.(lease)
    databaseCredentialKey(id)
    if (database !== null) validateIdentifierName(database)
    if (catalog !== undefined && catalog !== null) validateIdentifierName(catalog)
    if (this.operations.has(id)) throw new Error('该数据库正在执行操作，请等待或取消')
    if (this.operations.size >= MAX_CONCURRENT_OPERATIONS) {
      throw new Error('同时运行的数据库操作已达到 8 个上限')
    }
    const controller = new AbortController()
    const combined = AbortSignal.any([
      input.signal,
      controller.signal,
      input.lifetimeSignal,
      ...(lease ? [lease.signal] : []),
      AbortSignal.timeout(DATABASE_LIMITS.timeoutMs),
    ])
    const done = this.executeWithCleanup(input, controller, combined)
    this.operations.set(id, { controller, done, lease })
    return done
  }

  private async executeWithCleanup<T>(
    input: RunDatabaseOperationInput<T>,
    controller: AbortController,
    combined: AbortSignal,
  ): Promise<T> {
    let password: string | undefined
    try {
      const stored = await input.readStored(input.id)
      if (stored.profile.disabled) throw new Error('数据库连接已禁用')
      if (input.beforeExecute) await input.beforeExecute(stored)
      const baseProfile = toPublicDatabaseProfile(stored)
      const profile: DatabaseProfile = {
        ...baseProfile,
        database: connectionDatabaseForRun(baseProfile, input.database, {
          catalog: input.catalog ?? null,
          omitDefaultDatabase: input.omitDefaultDatabase ?? false,
        }),
      }
      password =
        baseProfile.engine === 'sqlite'
          ? ''
          : await input.openSecret(input.id, stored.secret, combined)
      if (input.lease) input.assertLease?.(input.lease)
      combined.throwIfAborted()
      const result = await input.execute({
        profile,
        password,
        socket: input.createSocket(profile),
        signal: combined,
        selectedSchema: input.database,
      })
      if ((await input.readStored(input.id)).profile.revision !== profile.revision) {
        throw new Error('数据库配置在执行期间被修改，本次结果已丢弃')
      }
      combined.throwIfAborted()
      if (input.lease) input.assertLease?.(input.lease)
      return result
    } catch (error) {
      throw redactPasswordError(error, password)
    } finally {
      if (this.operations.get(input.id)?.controller === controller) {
        this.operations.delete(input.id)
      }
    }
  }

  /** 取消指定连接的活动操作；若取消未确认服务端停止则向上传播未知状态错误。 */
  async closeConnection(id: string): Promise<void> {
    const operation = this.operations.get(id)
    if (!operation) return
    operation.controller.abort(new Error('数据库操作已取消'))
    await operation.done.catch(error => {
      if (error instanceof Error && error.message.includes('远端执行状态未知')) throw error
    })
  }

  /** 终止当前所有活动连接操作（用于服务卸载清理）。 */
  async closeOwned(): Promise<void> {
    const settled = await Promise.allSettled(
      [...this.operations.keys()].map(id => this.closeConnection(id)),
    )
    const rejected = settled.find(item => item.status === 'rejected')
    if (rejected?.status === 'rejected') throw rejected.reason
  }

  /** 仅关闭非会话授权的桌面工作区查询操作，不中断受租约保护的变更任务。 */
  async closeDesktopOperations(): Promise<void> {
    const desktopIds = [...this.operations.entries()]
      .filter(([, op]) => !op.lease)
      .map(([id]) => id)
    await Promise.all(desktopIds.map(id => this.closeConnection(id)))
  }
}

/** 展开 SQLite `PRAGMA index_list` 行为标准 `[index_name, column_name, seq, non_unique]` 元数据行。 */
export async function expandSqliteIndexes(input: {
  profile: DatabaseProfile
  password: string
  socket: OpenSocket
  listRows: (string | null)[][]
  offset: number
  limit: number
  signal: AbortSignal
}): Promise<(string | null)[][]> {
  const indexes = input.listRows
    .map(row => ({ name: row[1], unique: row[2] === '1' }))
    .filter((entry): entry is { name: string; unique: boolean } => typeof entry.name === 'string')
  if (indexes.length === 0) return []
  const queries = indexes.map(
    entry => `PRAGMA index_info(${quoteIdentifier(entry.name, 'sqlite')})`,
  )
  const infoBatches = await readDatabaseBatch(
    input.profile,
    input.password,
    input.socket,
    queries,
    DATABASE_LIMITS.rows,
    input.signal,
  )
  const expanded: (string | null)[][] = []
  for (const [idx, entry] of indexes.entries()) {
    const colRows = infoBatches[idx]?.rows ?? []
    for (const colRow of colRows) {
      const seq = Number(colRow[0] ?? 0) + 1
      expanded.push([entry.name, colRow[2] ?? '(expr)', String(seq), entry.unique ? '0' : '1'])
    }
  }
  return expanded
    .toSorted(
      (left, right) =>
        (left[0] ?? '').localeCompare(right[0] ?? '') ||
        Number(left[2] ?? 0) - Number(right[2] ?? 0),
    )
    .slice(input.offset, input.offset + input.limit + 1)
}

/** 判断异常是否为 PostgreSQL 权限不足错误码（42501），用于 `pg_database` 列表受限时的当前库兜底。 */
export function isPostgresInsufficientPrivilegeError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '42501'
  )
}

/** 构造 PostgreSQL 无权限查 `pg_database` 时仅返回当前默认库的兼容表格结果。 */
export function fallbackPostgresDatabaseListResult(
  profile: DatabaseProfile,
  offset = 0,
): DatabaseResult {
  const current = profile.database?.trim() || 'postgres'
  const rows = offset === 0 ? [[current]] : []
  return {
    columns: [{ name: 'datname', type: 'name' }],
    rows,
    rowCount: rows.length,
    bytes: 64,
    truncated: false,
    elapsedMs: 0,
  }
}

/** 从 Cordis 容器读取会话连接授权服务，不可用时给出清晰中文提示。 */
export function requireConnectionAccess(
  getService: (name: 'mydshConnectionAccess') => ConnectionAccess | undefined,
): ConnectionAccess {
  const access = getService('mydshConnectionAccess')
  if (!access) throw new Error('会话连接授权服务不可用，请等待运行核心就绪')
  return access
}
