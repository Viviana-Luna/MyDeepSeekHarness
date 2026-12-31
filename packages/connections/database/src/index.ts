/**
 * 后台多引擎数据库连接所有者服务：统一管理 MySQL、MariaDB、PostgreSQL 与 SQLite 连接配置、
 * 桌面 `@Remote` 浏览与查询契约以及模型工具专用执行入口。
 * 运行在后台 Runtime；拥有运行中数据库操作的生命周期、配置写入串行队列与会话临时提权表，
 * 在编辑、关闭、删除或服务卸载时通过 `closeConnection()` / `closeOwned()` 统一回收。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRecordEntry } from '@deepseek-ai/dsh-credentials'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { SshConnections } from '@mydsh/ssh'
import type { ConnectionLease } from '@mydsh/connection-access'
import type {
  DatabaseBatchMutationResult,
  DatabaseColumn,
  DatabaseEngine,
  DatabaseProfile,
  DatabaseResult,
  DatabaseStatementTarget,
  DatabaseStatus,
  DatabaseStructureRequest,
  DatabaseTable,
  DatabaseTestResult,
  SaveDatabaseProfile,
} from '../types.d.ts'
import {
  DatabaseElevationStore,
  type ResolvedAgentDatabaseTarget,
} from './agent-elevation-store.ts'
import {
  collectAgentDatabaseCatalog,
  resolveAgentTargetFromRecord,
  runAgentMutationBatch,
  runAgentQueryBatch,
  runAgentStructureRead,
  type DatabaseAgentExecutionHost,
} from './agent-execution.ts'
import { normalizeAgentAccess, type DatabasePermissionElevation } from './agent-policy.ts'
import {
  DatabaseOperationRunner,
  fallbackPostgresDatabaseListResult,
  isPostgresInsufficientPrivilegeError,
  requireConnectionAccess,
} from './connection-runner.ts'
import {
  buildDesktopColumnsQuery,
  buildDesktopDatabasesQuery,
  buildDesktopPreviewQuery,
  buildDesktopSchemasQuery,
  buildDesktopTablesQuery,
  buildTestQuery,
  formatVersionLabel,
  isSupportedConnectionPlatform,
  normalizeEngine,
} from './dialect.ts'
import { validateSqliteFilePath } from './drivers/sqlite-path.ts'
import {
  buildStoredDatabaseRecord,
  DATABASE_MAX_CONNECTIONS,
  DATABASE_RECORD_PREFIX,
  databaseCredentialKey,
  parseSqliteColumnRow,
  parseStoredDatabaseRecord,
  tableKindFromType,
  toPublicDatabaseProfile,
  validateDatabaseProfileInput,
  type StoredDatabaseRecord,
} from './profile-store.ts'
import { admitReadQuery } from './read-query.ts'
import { DATABASE_LIMITS, directSocket, readDatabase, type OpenSocket } from './transport.ts'
import type { AdmittedMutationStatement } from './write-query.ts'

export { DATABASE_LIMITS } from './transport.ts'
export type { ResolvedAgentDatabaseTarget } from './agent-elevation-store.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mydshDatabase: DatabaseConnections
  }
}

/**
 * 数据库连接后台服务：每次查询与变更均使用独立连接句柄，桌面与模型走严格隔离的鉴权边界。
 */
export class DatabaseConnections extends TypertRemoteService {
  static inject = ['credentials', 'mydshConnectionSystem', 'mydshSsh']
  private readonly lifetime = new AbortController()
  private readonly runner = new DatabaseOperationRunner()
  private readonly elevations = new DatabaseElevationStore()
  private mutationQueue: Promise<unknown> = Promise.resolve()

  /** 注册数据库服务并挂载 Runtime 卸载时的活动连接终止与写入队列收尾钩子。 */
  constructor(ctx: Context) {
    super(ctx, 'mydshDatabase')
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await this.runner.closeOwned()
      await this.mutationQueue.catch(() => {})
    })
  }

  private authorizeDesktop(windowToken: string): void {
    if (!isSupportedConnectionPlatform()) throw new Error('数据库连接目前仅支持 macOS 与 Windows')
    if (windowToken !== this.ctx.mydshConnectionSystem.token) {
      throw new Error('该桌面操作只允许当前窗口使用；模型请通过数据库工具调用')
    }
    this.lifetime.signal.throwIfAborted()
  }

  /**
   * 列出凭据库中的数据库连接记录；仅作为实例方法内部调用，确保使用服务自身注入的 `credentials`。
   */
  private async listConnectionRecords(): Promise<readonly CredentialRecordEntry[]> {
    const records = await this.ctx.credentials.listRecords()
    return records.filter(entry => entry.key.startsWith(DATABASE_RECORD_PREFIX))
  }

  private async readStored(id: string): Promise<StoredDatabaseRecord> {
    const record = await this.ctx.credentials.readRecord(databaseCredentialKey(id))
    return parseStoredDatabaseRecord(id, record)
  }

  private serializeMutation<T>(work: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(() => {
      this.lifetime.signal.throwIfAborted()
      return work()
    })
    this.mutationQueue = next.catch(() => {})
    return next
  }

  private createSocketFactory(profile: DatabaseProfile): OpenSocket {
    return async signal =>
      profile.sshConnectionId === null
        ? directSocket(profile.host, profile.port)
        : SshConnections.openTunnel(
            this.ctx.mydshSsh,
            this.ctx.mydshConnectionSystem.token,
            profile.sshConnectionId,
            profile.host,
            profile.port,
            signal,
          )
  }

  private async openDatabasePassword(
    connectionId: string,
    envelope: unknown,
    signal: AbortSignal,
  ): Promise<string> {
    const plaintext = await this.ctx.mydshConnectionSystem.call(
      'database.open',
      { connectionId, purpose: 'database-password', envelope },
      signal,
    )
    if (typeof plaintext !== 'string') throw new Error('系统未返回可用数据库凭据')
    return plaintext
  }

  private buildAgentTarget(stored: StoredDatabaseRecord): Promise<ResolvedAgentDatabaseTarget> {
    return resolveAgentTargetFromRecord(stored, this.ctx.mydshSsh)
  }

  private runManaged<T>(input: {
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
  }): Promise<T> {
    const assertLease = input.lease
      ? (lease: ConnectionLease) =>
          requireConnectionAccess(name => this.ctx.get(name)).assertLease(lease)
      : undefined
    return this.runner.run({
      ...input,
      lifetimeSignal: this.lifetime.signal,
      ...(assertLease ? { assertLease } : {}),
      readStored: targetId => this.readStored(targetId),
      openSecret: (targetId, envelope, secretSignal) =>
        this.openDatabasePassword(targetId, envelope, secretSignal),
      createSocket: profile => this.createSocketFactory(profile),
    })
  }

  private agentExecutionHost(): DatabaseAgentExecutionHost {
    return {
      lifetimeSignal: this.lifetime.signal,
      runner: this.runner,
      buildAgentTarget: stored => this.buildAgentTarget(stored),
      assertLease: lease => requireConnectionAccess(name => this.ctx.get(name)).assertLease(lease),
      runManaged: input => this.runManaged(input),
    }
  }

  /** 读取当前会话临时提权；连接版本、SSH 依赖或 PostgreSQL 物理库变化后不跨库复用。 */
  static agentElevation(
    owner: DatabaseConnections,
    agent: object | undefined,
    target: ResolvedAgentDatabaseTarget,
    catalog?: string | null,
  ): DatabasePermissionElevation | undefined {
    return owner.elevations.find(agent, target, catalog)
  }

  /** 为当前 Agent 实例记住本会话临时提权（PostgreSQL 按物理库隔离）；连接改版后自动失效。 */
  // oxlint-disable-next-line max-params -- 同包提权写入五参公开静态契约，保持调用方兼容。
  static grantAgentElevation(
    owner: DatabaseConnections,
    agent: object,
    target: ResolvedAgentDatabaseTarget,
    elevation: DatabasePermissionElevation,
    catalog?: string | null,
  ): void {
    owner.elevations.grant(agent, target, elevation, catalog)
  }

  /** 枚举当前全部已启用、凭据完整且开放模型访问的数据库连接及关联依赖身份。 */
  static agentCatalog(owner: DatabaseConnections): Promise<ResolvedAgentDatabaseTarget[]> {
    return collectAgentDatabaseCatalog({
      lifetimeSignal: owner.lifetime.signal,
      listRecords: () => owner.listConnectionRecords(),
      readStored: id => owner.readStored(id),
      buildTarget: stored => owner.buildAgentTarget(stored),
    })
  }

  /** 解析并核验单个可供模型调用的数据库连接与关联 SSH 节点身份。 */
  static async resolveAgentConnection(
    owner: DatabaseConnections,
    connectionId: string,
  ): Promise<ResolvedAgentDatabaseTarget> {
    if (!isSupportedConnectionPlatform()) throw new Error('数据库连接目前仅支持 macOS 与 Windows')
    owner.lifetime.signal.throwIfAborted()
    return owner.buildAgentTarget(await owner.readStored(connectionId))
  }

  /** 仅供同包模型结构工具调用：执行受权限过滤的结构查询并二次过滤返回行。 */
  static readStructure(
    owner: DatabaseConnections,
    connectionId: string,
    request: {
      structure: DatabaseStructureRequest
      signal: AbortSignal
      elevation?: DatabasePermissionElevation
      expectedTarget?: ResolvedAgentDatabaseTarget
    },
  ): Promise<DatabaseResult> {
    return runAgentStructureRead(owner.agentExecutionHost(), connectionId, request)
  }

  /** 仅供同包模型只读查询工具调用：在只读事务中批量执行已校验查询并核验表级权限。 */
  static queryForAgent(
    owner: DatabaseConnections,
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
    return runAgentQueryBatch(owner.agentExecutionHost(), request)
  }

  /** 仅供同包模型变更工具调用：凭有效会话或单次租约执行用户确认后的批量 DML/DDL。 */
  static mutateForAgent(
    owner: DatabaseConnections,
    lease: ConnectionLease,
    request: {
      database: string | null
      catalog?: string | null
      statements: readonly AdmittedMutationStatement[]
      signal: AbortSignal
      elevation?: DatabasePermissionElevation
    },
  ): Promise<DatabaseBatchMutationResult> {
    return runAgentMutationBatch(owner.agentExecutionHost(), lease, request)
  }

  /** 弹出系统文件选择对话框以选取本地 SQLite 数据库文件。 */
  @Remote
  async pickSqliteFile(windowToken: string): Promise<string | null> {
    this.authorizeDesktop(windowToken)
    const response = (await this.ctx.mydshConnectionSystem.call(
      'database.pick-sqlite',
      {},
      this.lifetime.signal,
    )) as { path?: string | null } | null
    return typeof response?.path === 'string' ? response.path : null
  }

  /** 返回当前平台支持状态、全部脱敏数据库连接档案以及正在执行查询的连接标识集合。 */
  @Remote
  async status(windowToken: string): Promise<DatabaseStatus> {
    if (!isSupportedConnectionPlatform()) return { supported: false, connections: [], busyIds: [] }
    this.authorizeDesktop(windowToken)
    const records = await this.listConnectionRecords()
    if (records.length > DATABASE_MAX_CONNECTIONS) {
      throw new Error('数据库连接超过 200 条上限')
    }
    const connections = await Promise.all(
      records.map(async record =>
        toPublicDatabaseProfile(
          await this.readStored(record.key.slice(DATABASE_RECORD_PREFIX.length)),
        ),
      ),
    )
    return { supported: true, connections, busyIds: this.runner.busyIds() }
  }

  private async prepareSaveSecret(input: {
    windowToken: string
    id: string
    engine: DatabaseEngine
    request: SaveDatabaseProfile
    previousSecret: unknown
  }): Promise<unknown> {
    const { windowToken, id, engine, request, previousSecret } = input
    if (engine === 'sqlite') return undefined
    let secret = previousSecret
    if (request.password !== undefined) {
      secret = await this.ctx.mydshConnectionSystem.call(
        'database.seal',
        { connectionId: id, purpose: 'database-password', secret: request.password },
        this.lifetime.signal,
      )
    }
    if (secret === undefined) throw new Error('请填写数据库密码；空密码需明确保存为空字符串')
    if (request.sshConnectionId !== null) {
      const ssh = (await this.ctx.mydshSsh.status(windowToken)).connections.find(
        item => item.id === request.sshConnectionId,
      )
      if (!ssh || ssh.disabled || !ssh.fingerprint) {
        throw new Error('请先在服务器连接中启用并信任所选 SSH 连接')
      }
    }
    return secret
  }

  /** 新建或更新数据库连接；加密密码随配置原子保存，保存前撤销旧会话授权并终止活动连接。 */
  @Remote
  async save(windowToken: string, request: SaveDatabaseProfile): Promise<DatabaseProfile> {
    this.authorizeDesktop(windowToken)
    const engine = validateDatabaseProfileInput(request)
    const sqlitePath =
      engine === 'sqlite'
        ? await validateSqliteFilePath(request.filePath, { writable: false })
        : null
    return this.serializeMutation(async () => {
      const previous = request.id === null ? undefined : await this.readStored(request.id)
      if (previous && previous.profile.revision !== request.revision) {
        throw new Error('数据库连接已修改，请刷新后重试')
      }
      if (previous && normalizeEngine(previous.profile.engine) !== engine) {
        throw new Error('不支持更改已有连接的数据库类型，请新建连接')
      }
      if (
        !previous &&
        (await this.status(windowToken)).connections.length >= DATABASE_MAX_CONNECTIONS
      ) {
        throw new Error('数据库连接已达到上限')
      }
      const id = previous?.profile.id ?? randomUUID()
      const secret = await this.prepareSaveSecret({
        windowToken,
        id,
        engine,
        request,
        previousSecret: previous?.secret,
      })
      this.ctx.get('mydshConnectionAccess')?.invalidate({ kind: 'database', id })
      await this.runner.closeConnection(id)
      const agentAccess =
        request.agentAccess !== undefined
          ? normalizeAgentAccess(request.agentAccess, engine)
          : normalizeAgentAccess(previous?.profile.agentAccess, engine)
      const record = buildStoredDatabaseRecord({
        id,
        revision: (previous?.profile.revision ?? 0) + 1,
        engine,
        request,
        sqlitePath,
        secret,
        agentAccess,
      })
      await this.ctx.credentials.modifyRecord(databaseCredentialKey(id), async () => {
        this.lifetime.signal.throwIfAborted()
        return { kind: 'grant', payload: record }
      })
      return toPublicDatabaseProfile(record)
    })
  }

  /** 按修订版本删除指定数据库连接，并清理会话授权与运行中查询。 */
  @Remote
  async remove(windowToken: string, id: string, revision: number): Promise<boolean> {
    this.authorizeDesktop(windowToken)
    return this.serializeMutation(async () => {
      if ((await this.readStored(id)).profile.revision !== revision) {
        throw new Error('数据库连接已修改，请刷新后重试')
      }
      this.ctx.get('mydshConnectionAccess')?.invalidate({ kind: 'database', id })
      await this.runner.closeConnection(id)
      await this.ctx.credentials.deleteRecord(databaseCredentialKey(id))
      return true
    })
  }

  private runDesktopQuery(input: {
    windowToken: string
    id: string
    catalog: string | null
    schema: string | null
    omitDefaultDatabase?: boolean
    build: (engine: DatabaseEngine) => { sql: string; values: unknown[]; rows?: number }
    signal: AbortSignal
  }): Promise<DatabaseResult> {
    this.authorizeDesktop(input.windowToken)
    return this.runManaged({
      id: input.id,
      database: input.schema,
      catalog: input.catalog,
      omitDefaultDatabase: input.omitDefaultDatabase ?? false,
      signal: input.signal,
      lease: undefined,
      execute: ({ profile, password, socket, signal, selectedSchema }) => {
        const plan = input.build(profile.engine)
        return readDatabase(
          profile,
          password,
          socket,
          plan.sql,
          plan.values,
          plan.rows ?? DATABASE_LIMITS.rows,
          signal,
          profile.engine === 'postgresql' && selectedSchema
            ? { searchSchema: selectedSchema }
            : undefined,
        )
      },
    })
  }

  private unwrapMetadataRows(result: DatabaseResult): (string | null)[][] {
    if (result.truncated) throw new Error('结构项目超过显示上限，请选择更小的数据库范围')
    return result.rows
  }

  /** 探测数据库连接可达性并返回格式化后的服务端版本号。 */
  @Remote
  async test(windowToken: string, id: string, signal: AbortSignal): Promise<DatabaseTestResult> {
    let detected: DatabaseEngine = 'mysql'
    const result = await this.runDesktopQuery({
      windowToken,
      id,
      catalog: null,
      schema: null,
      build: engine => {
        detected = engine
        return { sql: buildTestQuery(engine), values: [], rows: 1 }
      },
      signal,
    })
    return { serverVersion: formatVersionLabel(detected, result.rows[0]?.[0] ?? '') }
  }

  /** 列出桌面对象树顶层的物理数据库实例（非 Catalog 引擎返回命名空间清单）。 */
  @Remote
  async databases(windowToken: string, id: string, signal: AbortSignal): Promise<string[]> {
    this.authorizeDesktop(windowToken)
    const result = await this.runManaged({
      id,
      database: null,
      catalog: null,
      omitDefaultDatabase: true,
      signal,
      lease: undefined,
      execute: async ({ profile, password, socket, signal: combined }) => {
        const plan = buildDesktopDatabasesQuery(profile.engine)
        try {
          return await readDatabase(
            profile,
            password,
            socket,
            plan.sql,
            plan.values,
            DATABASE_LIMITS.rows,
            combined,
          )
        } catch (error) {
          if (profile.engine === 'postgresql' && isPostgresInsufficientPrivilegeError(error)) {
            return fallbackPostgresDatabaseListResult(profile)
          }
          throw error
        }
      },
    })
    return this.unwrapMetadataRows(result).map(row => row[0]!)
  }

  /** 列出指定物理库下的命名空间（Schema）清单。 */
  @Remote
  async schemas(
    windowToken: string,
    id: string,
    catalog: string | null,
    signal: AbortSignal,
  ): Promise<string[]> {
    const result = await this.runDesktopQuery({
      windowToken,
      id,
      catalog,
      schema: null,
      omitDefaultDatabase: true,
      build: engine => buildDesktopSchemasQuery(engine),
      signal,
    })
    return this.unwrapMetadataRows(result).map(row => row[0]!)
  }

  /** 列出指定命名空间下的表、视图与物化视图摘要。 */
  @Remote
  // oxlint-disable-next-line max-params -- Typert @Remote 公开端点五参固定契约。
  async tables(
    windowToken: string,
    id: string,
    catalog: string | null,
    schema: string,
    signal: AbortSignal,
  ): Promise<DatabaseTable[]> {
    const result = await this.runDesktopQuery({
      windowToken,
      id,
      catalog,
      schema,
      build: engine => buildDesktopTablesQuery(engine, schema),
      signal,
    })
    return this.unwrapMetadataRows(result).map(row => ({
      name: row[0]!,
      kind: tableKindFromType(row[1]),
    }))
  }

  /** 列出指定表、视图或物化视图的字段定义。 */
  @Remote
  // oxlint-disable-next-line max-params -- Typert @Remote 公开端点六参固定契约。
  async columns(
    windowToken: string,
    id: string,
    catalog: string | null,
    schema: string,
    table: string,
    signal: AbortSignal,
  ): Promise<DatabaseColumn[]> {
    let detected: DatabaseEngine = 'mysql'
    const result = await this.runDesktopQuery({
      windowToken,
      id,
      catalog,
      schema,
      build: engine => {
        detected = engine
        return buildDesktopColumnsQuery(engine, schema, table)
      },
      signal,
    })
    return this.unwrapMetadataRows(result).map(row =>
      detected === 'sqlite'
        ? parseSqliteColumnRow(row)
        : { name: row[0]!, type: row[1] ?? '', nullable: row[2] === 'YES', key: row[3] ?? '' },
    )
  }

  /** 按页预览指定数据表的只读内容，每页最多 200 行。 */
  @Remote
  // oxlint-disable-next-line max-params -- Typert @Remote 公开端点八参固定契约。
  async preview(
    windowToken: string,
    id: string,
    catalog: string | null,
    schema: string,
    table: string,
    page: number,
    pageSize: number,
    signal: AbortSignal,
  ): Promise<DatabaseResult> {
    const validPaging =
      Number.isSafeInteger(page) &&
      page >= 0 &&
      page <= 10_000 &&
      Number.isInteger(pageSize) &&
      pageSize >= 1 &&
      pageSize <= DATABASE_LIMITS.previewRows
    if (!validPaging) throw new Error('分页参数无效，每页最多 200 行')
    return this.runDesktopQuery({
      windowToken,
      id,
      catalog,
      schema,
      build: engine => ({
        ...buildDesktopPreviewQuery({
          engine,
          schema,
          table,
          limit: pageSize,
          offset: page * pageSize,
        }),
        rows: pageSize,
      }),
      signal,
    })
  }

  /** 在桌面工作区执行单条受安全只读子集约束的 `SELECT` 查询。 */
  @Remote
  // oxlint-disable-next-line max-params -- Typert @Remote 公开端点六参固定契约。
  async query(
    windowToken: string,
    id: string,
    catalog: string | null,
    schema: string | null,
    sql: string,
    signal: AbortSignal,
  ): Promise<DatabaseResult> {
    return this.runDesktopQuery({
      windowToken,
      id,
      catalog,
      schema,
      build: engine => ({ sql: admitReadQuery(sql, engine), values: [] }),
      signal,
    })
  }

  /** 取消指定连接正在进行的桌面查询；若当前正在执行受租约保护的变更则拒绝中断。 */
  @Remote
  async close(windowToken: string, id: string): Promise<boolean> {
    this.authorizeDesktop(windowToken)
    databaseCredentialKey(id)
    if (this.runner.getActive(id)?.lease) {
      throw new Error('当前连接正在执行受会话授权的变更操作，请先取消或等待完成')
    }
    await this.runner.closeConnection(id)
    return true
  }

  /** 取消当前所有由桌面工作区发起的只读查询操作。 */
  @Remote
  async closeAll(windowToken: string): Promise<boolean> {
    this.authorizeDesktop(windowToken)
    await this.runner.closeDesktopOperations()
    return true
  }
}

/** 数据库管理 Cordis 插件名称。 */
export const name = 'mydsh-database'

/** 数据库管理插件依赖的宿主服务列表。 */
export const inject = ['credentials', 'mydshConnectionSystem', 'mydshSsh']

/** 将数据库后台服务注册到 Cordis 容器。 */
export function apply(ctx: Context): void {
  ctx.plugin(DatabaseConnections)
}
