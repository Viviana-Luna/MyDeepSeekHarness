/**
 * 模型数据库执行编排子模块：封装面向 Agent 的结构读取、批量只读查询与租约化批量变更，
 * 负责排队、目标版本与 SSH 指纹复核、PostgreSQL 物理库边界校验及 SQLite PRAGMA 行展开。
 * 运行在后台 Runtime，本身不持有状态，完全通过宿主提供的受管执行回调运行。
 */
import type { ConnectionLease } from '@mydsh/connection-access'
import type { ConnectionIdentity } from '@mydsh/connection-access/types'
import { SshConnections } from '@mydsh/ssh'
import type {
  DatabaseBatchMutationResult,
  DatabaseProfile,
  DatabaseResult,
  DatabaseStatementTarget,
  DatabaseStructureRequest,
} from '../types.d.ts'
import {
  assertLeaseMatchesTarget,
  assertTargetMatchesExpected,
  type ResolvedAgentDatabaseTarget,
} from './agent-elevation-store.ts'
import {
  assertOperationPermitted,
  assertTargetsPermitted,
  type DatabasePermissionElevation,
} from './agent-policy.ts'
import { databaseStructureQuery, filterStructureRows } from './agent-structure.ts'
import {
  expandSqliteIndexes,
  fallbackPostgresDatabaseListResult,
  isPostgresInsufficientPrivilegeError,
  type DatabaseOperationRunner,
} from './connection-runner.ts'
import { connectionDatabaseForRun, isSupportedConnectionPlatform } from './dialect.ts'
import {
  DATABASE_RECORD_PREFIX,
  parseSqliteColumnRow,
  toPublicDatabaseProfile,
  type StoredDatabaseRecord,
} from './profile-store.ts'
import { assertPostgresTableRuleCatalogBoundary } from './tools-format.ts'
import {
  executeDatabaseBatch,
  readDatabase,
  readDatabaseBatch,
  type OpenSocket,
} from './transport.ts'
import type { AdmittedMutationStatement } from './write-query.ts'

/** 校验已存储记录是否开放给模型调用，并附带可信 SSH 节点身份摘要。 */
export async function resolveAgentTargetFromRecord(
  stored: StoredDatabaseRecord,
  sshService: SshConnections,
): Promise<ResolvedAgentDatabaseTarget> {
  const profile = toPublicDatabaseProfile(stored)
  if (profile.disabled) throw new Error('PERMISSION_DENIED：数据库连接已禁用')
  if (!profile.credentialConfigured) {
    throw new Error('PERMISSION_DENIED：数据库连接尚未配置凭据')
  }
  if (!profile.agentAccess.enabled) {
    throw new Error('PERMISSION_DENIED：该数据库连接尚未开放给模型调用，请在「数据库」模式开启')
  }
  const connection: ConnectionIdentity = {
    kind: 'database',
    id: profile.id,
    revision: profile.revision,
  }
  const dependencies: ConnectionIdentity[] = []
  if (profile.sshConnectionId !== null) {
    const ssh = await SshConnections.trustedIdentity(sshService, profile.sshConnectionId)
    dependencies.push({
      kind: 'ssh',
      id: ssh.id,
      revision: ssh.revision,
      fingerprint: ssh.fingerprint,
    })
  }
  return { profile, connection, dependencies }
}

/** 扫描全部凭据记录并收集可用、凭据完整且已开启模型访问的连接目标。 */
export async function collectAgentDatabaseCatalog(input: {
  lifetimeSignal: AbortSignal
  listRecords: () => Promise<readonly { key: string }[]>
  readStored: (id: string) => Promise<StoredDatabaseRecord>
  buildTarget: (stored: StoredDatabaseRecord) => Promise<ResolvedAgentDatabaseTarget>
}): Promise<ResolvedAgentDatabaseTarget[]> {
  if (!isSupportedConnectionPlatform()) return []
  input.lifetimeSignal.throwIfAborted()
  const records = await input.listRecords()
  const targets: ResolvedAgentDatabaseTarget[] = []
  for (const record of records) {
    input.lifetimeSignal.throwIfAborted()
    try {
      // oxlint-disable-next-line no-await-in-loop -- 逐条核验凭据与 SSH 指纹并跳过暂不可用连接。
      const stored = await input.readStored(record.key.slice(DATABASE_RECORD_PREFIX.length))
      // oxlint-disable-next-line no-await-in-loop -- 与上一步配对构建单个可用目标。
      targets.push(await input.buildTarget(stored))
    } catch {
      // 跳过禁用、未配置凭据、未开启模型访问或 SSH 不可用的连接，不影响其余连接发现。
    }
  }
  return targets
}

/** 后台数据库服务提供给模型执行编排层的最小受控宿主接口。 */
export interface DatabaseAgentExecutionHost {
  readonly lifetimeSignal: AbortSignal
  readonly runner: DatabaseOperationRunner
  buildAgentTarget(stored: StoredDatabaseRecord): Promise<ResolvedAgentDatabaseTarget>
  assertLease(lease: ConnectionLease): void
  runManaged<T>(input: {
    id: string
    database: string | null
    catalog?: string | null
    omitDefaultDatabase?: boolean
    signal: AbortSignal
    lease: ConnectionLease | undefined
    beforeExecute?: (stored: StoredDatabaseRecord) => Promise<void>
    execute: (context: {
      profile: DatabaseProfile
      password: string
      socket: OpenSocket
      signal: AbortSignal
      selectedSchema: string | null
    }) => Promise<T>
  }): Promise<T>
}

async function executeStructurePlan(
  context: {
    profile: DatabaseProfile
    password: string
    socket: OpenSocket
    signal: AbortSignal
    selectedSchema: string | null
  },
  request: {
    structure: DatabaseStructureRequest
    elevation?: DatabasePermissionElevation
  },
): Promise<DatabaseResult> {
  const { profile, password, socket, signal, selectedSchema } = context
  const { structure, elevation } = request
  const plan = databaseStructureQuery(profile.agentAccess, structure, elevation, profile.engine)
  const targetSchema = plan.schema ?? selectedSchema
  const runProfile: DatabaseProfile = {
    ...profile,
    database: connectionDatabaseForRun(profile, targetSchema, {
      catalog: plan.catalog ?? null,
      omitDefaultDatabase: structure.action === 'databases' || structure.action === 'schemas',
    }),
  }
  const readOptions =
    profile.engine === 'postgresql' && targetSchema ? { searchSchema: targetSchema } : undefined
  let raw: DatabaseResult
  try {
    raw = await readDatabase(
      runProfile,
      password,
      socket,
      plan.sql,
      plan.values,
      plan.rows,
      signal,
      readOptions,
    )
  } catch (error) {
    if (
      structure.action === 'databases' &&
      profile.engine === 'postgresql' &&
      isPostgresInsufficientPrivilegeError(error)
    ) {
      raw = fallbackPostgresDatabaseListResult(profile, structure.offset)
    } else {
      throw error
    }
  }
  let rows = raw.rows
  if (plan.postFilterSqlitePragma === 'columns') {
    rows = rows
      .map(row => {
        const col = parseSqliteColumnRow(row)
        return [col.name, col.type, col.nullable ? 'YES' : 'NO', col.key]
      })
      .slice(structure.offset, structure.offset + structure.limit + 1)
  } else if (plan.postFilterSqlitePragma === 'indexes') {
    rows = await expandSqliteIndexes({
      profile,
      password,
      socket,
      listRows: rows,
      offset: structure.offset,
      limit: structure.limit,
      signal,
    })
  }
  rows = filterStructureRows(profile.agentAccess, structure, rows, {
    ...(elevation ? { elevation } : {}),
    engine: profile.engine,
  })
  return { ...raw, rows, rowCount: rows.length }
}

/** 排队并执行模型侧结构发现读取，包含目标版本复核、SQL 端权限过滤与内存二次过滤。 */
export function runAgentStructureRead(
  host: DatabaseAgentExecutionHost,
  connectionId: string,
  request: {
    structure: DatabaseStructureRequest
    signal: AbortSignal
    elevation?: DatabasePermissionElevation
    expectedTarget?: ResolvedAgentDatabaseTarget
  },
): Promise<DatabaseResult> {
  const omitDefault =
    request.structure.action === 'databases' || request.structure.action === 'schemas'
  return host.runner.enqueueAgent({
    id: connectionId,
    signal: request.signal,
    lifetimeSignal: host.lifetimeSignal,
    work: () =>
      host.runManaged({
        id: connectionId,
        database: request.structure.schema ?? null,
        catalog: request.structure.database ?? null,
        omitDefaultDatabase: omitDefault,
        signal: request.signal,
        lease: undefined,
        beforeExecute: async stored => {
          const target = await host.buildAgentTarget(stored)
          if (request.expectedTarget) assertTargetMatchesExpected(request.expectedTarget, target)
          assertPostgresTableRuleCatalogBoundary(target.profile, request.structure.database)
          databaseStructureQuery(
            target.profile.agentAccess,
            request.structure,
            request.elevation,
            target.profile.engine,
          )
        },
        execute: context => executeStructurePlan(context, request),
      }),
  })
}

/** 排队并在只读事务中执行模型批量只读查询，执行前再次校验连接版本与表级权限。 */
export function runAgentQueryBatch(
  host: DatabaseAgentExecutionHost,
  request: {
    connectionId: string
    database: string | null
    catalog?: string | null
    queries: readonly { sql: string; targets: readonly DatabaseStatementTarget[] }[]
    limitPerQuery: number
    signal: AbortSignal
    elevation?: DatabasePermissionElevation
    expectedTarget?: ResolvedAgentDatabaseTarget
  },
): Promise<DatabaseResult[]> {
  const allTargets = request.queries.flatMap(item => item.targets)
  return host.runner.enqueueAgent({
    id: request.connectionId,
    signal: request.signal,
    lifetimeSignal: host.lifetimeSignal,
    work: () =>
      host.runManaged({
        id: request.connectionId,
        database: request.database,
        catalog: request.catalog ?? null,
        signal: request.signal,
        lease: undefined,
        beforeExecute: async stored => {
          const target = await host.buildAgentTarget(stored)
          if (request.expectedTarget) assertTargetMatchesExpected(request.expectedTarget, target)
          assertPostgresTableRuleCatalogBoundary(target.profile, request.catalog)
          assertTargetsPermitted(
            target.profile.agentAccess,
            allTargets,
            request.elevation,
            target.profile.engine,
          )
        },
        execute: ({ profile, password, socket, signal, selectedSchema }) =>
          readDatabaseBatch(
            profile,
            password,
            socket,
            request.queries.map(item => item.sql),
            request.limitPerQuery,
            signal,
            profile.engine === 'postgresql' && selectedSchema
              ? { searchSchema: selectedSchema }
              : undefined,
          ),
      }),
  })
}

/** 排队并凭有效租约执行用户确认后的模型批量 DML/DDL 变更。 */
export function runAgentMutationBatch(
  host: DatabaseAgentExecutionHost,
  lease: ConnectionLease,
  request: {
    database: string | null
    catalog?: string | null
    statements: readonly AdmittedMutationStatement[]
    signal: AbortSignal
    elevation?: DatabasePermissionElevation
  },
): Promise<DatabaseBatchMutationResult> {
  const connectionId = lease.view.connection.id
  const allTargets = request.statements.flatMap(item => item.targets)
  return host.runner.enqueueAgent({
    id: connectionId,
    signal: request.signal,
    lifetimeSignal: host.lifetimeSignal,
    work: () =>
      host.runManaged({
        id: connectionId,
        database: request.database,
        catalog: request.catalog ?? null,
        signal: request.signal,
        lease,
        beforeExecute: async stored => {
          const target = await host.buildAgentTarget(stored)
          host.assertLease(lease)
          assertLeaseMatchesTarget(lease, target)
          assertPostgresTableRuleCatalogBoundary(target.profile, request.catalog)
          assertTargetsPermitted(
            target.profile.agentAccess,
            allTargets,
            request.elevation,
            target.profile.engine,
          )
          for (const stmt of request.statements) {
            assertOperationPermitted(target.profile.agentAccess, stmt.operation, request.elevation)
          }
        },
        execute: ({ profile, password, socket, signal, selectedSchema }) =>
          executeDatabaseBatch(
            profile,
            password,
            socket,
            request.statements,
            signal,
            profile.engine === 'postgresql' && selectedSchema
              ? { searchSchema: selectedSchema }
              : undefined,
          ),
      }),
  })
}
