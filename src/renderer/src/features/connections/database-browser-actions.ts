/**
 * 数据库工作区导航、查询与会话控制动作工厂：运行在 renderer，将结构浏览、
 * PostgreSQL 多库切换、Schema/表读取、分页预览、SQL 执行、连接测试与取消断开拆分为独立纯工厂。
 * 所有远程调用均沿用调用方注入的 AbortSignal 生命周期，不自行持有长连接。
 */
import type { Dispatch, RefObject, SetStateAction } from 'react'
import type {
  DatabaseColumn,
  DatabaseProfile,
  DatabaseResult,
  DatabaseTable,
  DatabaseTestResult,
} from '../../../../../packages/connections/database/types.d.ts'
import {
  databaseTableCacheKey,
  loadFirstAccessiblePostgresCatalog,
  orderPostgresCatalogCandidates,
  pickDefaultSchema,
} from './database-workspace-helpers.ts'
import {
  createInitialDatabaseView,
  DATABASE_PREVIEW_PAGE_SIZE,
  formatTestConnectionNotice,
  isNodeKeyOwnedByConnection,
  stripDatabaseRemoteError,
  type DatabaseOperationState,
  type DatabaseViewState,
} from './database-view-state.ts'
import type { DatabaseHistoryEntry } from './useDatabaseHistory.ts'

/** 数据库后台远程方法调用签名。 */
export type DatabaseRemoteCall = <T>(
  method: string,
  args?: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<T>

/** 串行执行可取消数据库任务的调度器签名。 */
export type RunDatabaseTask = <T>(input: {
  id: string
  label: string
  work: (signal: AbortSignal) => Promise<T>
  commit: (value: T) => void
}) => Promise<void>

/** 导航动作工厂共享的状态读写上下文。 */
export interface BrowserActionContext {
  readonly call: DatabaseRemoteCall
  readonly runTask: RunDatabaseTask
  readonly viewsRef: RefObject<Record<string, DatabaseViewState>>
  readonly setViews: Dispatch<SetStateAction<Record<string, DatabaseViewState>>>
  readonly updateView: (id: string, patch: Partial<DatabaseViewState>) => void
  readonly chooseConnection: (id: string | null) => void
  readonly expandPath: (id: string, schema?: string | null, catalog?: string | null) => void
}

async function fetchBrowseSnapshot(
  ctx: BrowserActionContext,
  profile: DatabaseProfile,
  signal: AbortSignal,
) {
  const previous = ctx.viewsRef.current[profile.id]
  if (profile.engine === 'postgresql') {
    const catalogs = await ctx.call<string[]>('databases', { id: profile.id }, signal)
    const candidates = orderPostgresCatalogCandidates({
      catalogs,
      previous: previous?.catalog,
      configured: profile.database,
    })
    const probed = await loadFirstAccessiblePostgresCatalog({
      candidates,
      previousCatalog: previous?.catalog,
      previousSchema: previous?.schema,
      configuredDatabase: profile.database,
      fetchSchemas: catalog => ctx.call<string[]>('schemas', { id: profile.id, catalog }, signal),
      fetchTables: (catalog, schema) =>
        ctx.call<DatabaseTable[]>('tables', { id: profile.id, catalog, schema }, signal),
      messageOf: stripDatabaseRemoteError,
      signal,
    })
    return { catalogs, ...probed }
  }
  const schemas = await ctx.call<string[]>('schemas', { id: profile.id, catalog: null }, signal)
  const schema = pickDefaultSchema({
    engine: profile.engine,
    schemas,
    previous: previous?.schema,
    configured: profile.database,
  })
  const tables = schema
    ? await ctx.call<DatabaseTable[]>('tables', { id: profile.id, catalog: null, schema }, signal)
    : []
  return { catalogs: null, catalog: null, schemas, schema, tables, error: null }
}

/** 创建加载并刷新整棵数据库连接结构（物理库、Schema 与默认表）的处理器。 */
export function createBrowseHandler(ctx: BrowserActionContext) {
  return (profile: DatabaseProfile) =>
    ctx.runTask({
      id: profile.id,
      label: '正在读取结构…',
      work: signal => fetchBrowseSnapshot(ctx, profile, signal),
      commit: value => {
        ctx.setViews(current => {
          const base = current[profile.id] ?? createInitialDatabaseView(profile)
          const tableKey = value.schema ? databaseTableCacheKey(value.schema, value.catalog) : null
          return {
            ...current,
            [profile.id]: {
              ...base,
              catalogs: value.catalogs,
              catalog: value.catalog,
              // 刷新结构时替换缓存，避免已删除的库或表继续残留在侧栏对象树中。
              catalogSchemas:
                value.catalog && value.schemas ? { [value.catalog]: value.schemas } : {},
              failedCatalogs: {},
              schemas: value.schemas,
              schema: value.schema,
              tables: tableKey ? { [tableKey]: value.tables } : {},
              table: null,
              columns: [],
              preview: null,
              page: 0,
              mode: 'tables',
              error: value.error,
              connectionError: value.error,
            },
          }
        })
        ctx.expandPath(profile.id, value.schema, value.catalog)
      },
    })
}

async function fetchCatalogContents(input: {
  ctx: BrowserActionContext
  profile: DatabaseProfile
  catalog: string
  cachedSchemas: string[] | undefined
  cachedSchema: string | null
  signal: AbortSignal
}) {
  const { ctx, profile, catalog, cachedSchemas, cachedSchema, signal } = input
  let schemas: string[]
  try {
    schemas =
      cachedSchemas ?? (await ctx.call<string[]>('schemas', { id: profile.id, catalog }, signal))
  } catch (cause) {
    if (!signal.aborted) {
      const reason = stripDatabaseRemoteError(cause)
      ctx.setViews(current => {
        const base = current[profile.id] ?? createInitialDatabaseView(profile)
        return {
          ...current,
          [profile.id]: { ...base, failedCatalogs: { ...base.failedCatalogs, [catalog]: reason } },
        }
      })
    }
    throw cause
  }
  const schema =
    cachedSchema ??
    pickDefaultSchema({
      engine: profile.engine,
      schemas,
      previous: null,
      configured: profile.database,
    })
  const tableKey = schema ? databaseTableCacheKey(schema, catalog) : null
  const tables =
    schema && (!tableKey || !ctx.viewsRef.current[profile.id]?.tables[tableKey])
      ? await ctx.call<DatabaseTable[]>('tables', { id: profile.id, catalog, schema }, signal)
      : null
  return { schemas, schema, tables }
}

/** 创建切换 PostgreSQL 物理库并按需加载其 Schema 与表列表的处理器。 */
export function createSelectCatalogHandler(ctx: BrowserActionContext) {
  return (profile: DatabaseProfile, catalog: string) => {
    const existing = ctx.viewsRef.current[profile.id]
    const cachedSchemas = existing?.catalogSchemas[catalog]
    const cachedSchema = cachedSchemas
      ? pickDefaultSchema({
          engine: profile.engine,
          schemas: cachedSchemas,
          previous: null,
          configured: profile.database,
        })
      : null
    ctx.chooseConnection(profile.id)
    ctx.expandPath(profile.id, cachedSchema, catalog)
    ctx.updateView(profile.id, {
      catalog,
      schemas: cachedSchemas ?? null,
      schema: cachedSchema,
      table: null,
      columns: [],
      preview: null,
      page: 0,
      mode: 'tables',
      error: null,
      notice: null,
    })
    const missingTables =
      cachedSchema !== null && !existing?.tables[databaseTableCacheKey(cachedSchema, catalog)]
    if (cachedSchemas && !missingTables) return

    void ctx.runTask({
      id: profile.id,
      label: '正在读取结构…',
      work: signal =>
        fetchCatalogContents({ ctx, profile, catalog, cachedSchemas, cachedSchema, signal }),
      commit: value => {
        ctx.setViews(current => {
          const base = current[profile.id] ?? createInitialDatabaseView(profile)
          const tableKey = value.schema ? databaseTableCacheKey(value.schema, catalog) : null
          const nextFailed = { ...base.failedCatalogs }
          delete nextFailed[catalog]
          return {
            ...current,
            [profile.id]: {
              ...base,
              catalog,
              catalogSchemas: { ...base.catalogSchemas, [catalog]: value.schemas },
              failedCatalogs: nextFailed,
              connectionError: null,
              schemas: value.schemas,
              schema: value.schema,
              tables:
                tableKey && value.tables
                  ? { ...base.tables, [tableKey]: value.tables }
                  : base.tables,
            },
          }
        })
        ctx.expandPath(profile.id, value.schema, catalog)
      },
    })
  }
}

/** 创建选中 Schema 并按需加载表列表的处理器。 */
export function createSelectSchemaHandler(ctx: BrowserActionContext) {
  return (profile: DatabaseProfile, schema: string, catalogArg?: string) => {
    const currentView = ctx.viewsRef.current[profile.id]
    const catalog =
      profile.engine === 'postgresql' ? (catalogArg ?? currentView?.catalog ?? null) : null
    const cachedSchemas = catalog ? currentView?.catalogSchemas[catalog] : undefined
    const tableKey = databaseTableCacheKey(schema, catalog)
    ctx.chooseConnection(profile.id)
    ctx.expandPath(profile.id, schema, catalog)
    ctx.updateView(profile.id, {
      ...(catalog ? { catalog, ...(cachedSchemas ? { schemas: cachedSchemas } : {}) } : {}),
      schema,
      table: null,
      columns: [],
      preview: null,
      page: 0,
      mode: 'tables',
      error: null,
      notice: null,
    })
    if (currentView?.tables[tableKey]) return

    void ctx.runTask({
      id: profile.id,
      label: '正在读取表…',
      work: signal =>
        ctx.call<DatabaseTable[]>('tables', { id: profile.id, catalog, schema }, signal),
      commit: tables => {
        ctx.setViews(current => {
          const base = current[profile.id] ?? createInitialDatabaseView(profile)
          return {
            ...current,
            [profile.id]: { ...base, tables: { ...base.tables, [tableKey]: tables } },
          }
        })
      },
    })
  }
}

/** 创建选中表并并行读取字段结构与首页数据预览的处理器。 */
export function createSelectTableHandler(ctx: BrowserActionContext) {
  return (profile: DatabaseProfile, schema: string, table: string, catalogArg?: string) => {
    const currentView = ctx.viewsRef.current[profile.id]
    const catalog =
      profile.engine === 'postgresql' ? (catalogArg ?? currentView?.catalog ?? null) : null
    const cachedSchemas = catalog ? currentView?.catalogSchemas[catalog] : undefined
    ctx.chooseConnection(profile.id)
    ctx.expandPath(profile.id, schema, catalog)
    ctx.updateView(profile.id, {
      ...(catalog ? { catalog, ...(cachedSchemas ? { schemas: cachedSchemas } : {}) } : {}),
      schema,
      table,
      columns: [],
      preview: null,
      page: 0,
      mode: 'preview',
    })
    void ctx.runTask({
      id: profile.id,
      label: '正在读取表…',
      work: async signal => {
        const columns = await ctx.call<DatabaseColumn[]>(
          'columns',
          { id: profile.id, catalog, schema, table },
          signal,
        )
        const preview = await ctx.call<DatabaseResult>(
          'preview',
          { id: profile.id, catalog, schema, table, page: 0, pageSize: DATABASE_PREVIEW_PAGE_SIZE },
          signal,
        )
        return { columns, preview }
      },
      commit: value => ctx.updateView(profile.id, value),
    })
  }
}

/** 创建取消进行中操作与主动断开单个数据库连接的处理器。 */
export function createSessionControlHandlers(input: {
  call: DatabaseRemoteCall
  operation: DatabaseOperationState | null
  savingRef: RefObject<boolean>
  cancellingRef: RefObject<boolean>
  lifetimeRef: RefObject<AbortController | null>
  pendingRef: RefObject<AbortController | null>
  selectedRef: RefObject<string | null>
  setOperation: Dispatch<SetStateAction<DatabaseOperationState | null>>
  setCancelling: Dispatch<SetStateAction<boolean>>
  setViews: Dispatch<SetStateAction<Record<string, DatabaseViewState>>>
  setExpanded: Dispatch<SetStateAction<string[]>>
  updateView: (id: string, patch: Partial<DatabaseViewState>) => void
}) {
  const cancelOperation = async () => {
    const id = input.operation?.id
    if (!id || input.cancellingRef.current) return
    input.cancellingRef.current = true
    input.setCancelling(true)
    input.pendingRef.current?.abort()
    try {
      await input.call('close', { id })
      if (input.selectedRef.current === id) {
        input.updateView(id, { notice: '操作已取消，连接已关闭。', noticeTone: 'info' })
      }
    } catch (cause) {
      if (input.selectedRef.current === id) {
        input.updateView(id, { error: `取消未完成：${stripDatabaseRemoteError(cause)}` })
      }
    } finally {
      input.cancellingRef.current = false
      if (!input.lifetimeRef.current?.signal.aborted) input.setCancelling(false)
    }
  }

  const disconnectConnection = (profile: DatabaseProfile) => {
    if (input.savingRef.current || input.cancellingRef.current) return
    if (input.operation?.id === profile.id) {
      input.pendingRef.current?.abort()
      input.pendingRef.current = null
      input.setOperation(null)
    }
    void input.call('close', { id: profile.id }).catch(() => {})
    input.setViews(current => ({
      ...current,
      [profile.id]: {
        ...createInitialDatabaseView(profile),
        sql: current[profile.id]?.sql ?? '',
      },
    }))
    input.setExpanded(current =>
      current.filter(key => !isNodeKeyOwnedByConnection(key, profile.id)),
    )
  }

  return { cancelOperation, disconnectConnection }
}

/** 创建打开任意树对象与恢复/新建 SQL 查询草稿的入口处理器。 */
export function createObjectAndDraftHandlers(input: {
  viewsRef: RefObject<Record<string, DatabaseViewState>>
  savingRef: RefObject<boolean>
  cancellingRef: RefObject<boolean>
  chooseConnection: (id: string | null) => void
  expandPath: (id: string, schema?: string | null, catalog?: string | null) => void
  updateView: (id: string, patch: Partial<DatabaseViewState>) => void
  browse: (profile: DatabaseProfile) => Promise<void>
  selectCatalog: (profile: DatabaseProfile, catalog: string) => void
  selectSchema: (profile: DatabaseProfile, schema: string, catalogArg?: string) => void
  selectTable: (
    profile: DatabaseProfile,
    schema: string,
    table: string,
    catalogArg?: string,
  ) => void
}) {
  const openObject = (
    profile: DatabaseProfile,
    schema?: string,
    table?: string,
    catalog?: string,
  ) => {
    if (input.savingRef.current || input.cancellingRef.current) return
    if (profile.disabled) {
      input.chooseConnection(profile.id)
      return
    }
    if (schema && table) input.selectTable(profile, schema, table, catalog)
    else if (schema) input.selectSchema(profile, schema, catalog)
    else if (catalog) input.selectCatalog(profile, catalog)
    else {
      input.chooseConnection(profile.id)
      input.expandPath(profile.id)
      const existing = input.viewsRef.current[profile.id]
      const hasLoaded = profile.engine === 'postgresql' ? existing?.catalogs : existing?.schemas
      if (!hasLoaded) void input.browse(profile)
    }
  }

  const openQuery = (profile: DatabaseProfile, entry?: DatabaseHistoryEntry) => {
    if (profile.disabled || input.savingRef.current || input.cancellingRef.current) return
    input.chooseConnection(profile.id)
    input.expandPath(profile.id)
    if (!entry) {
      input.updateView(profile.id, { mode: 'sql' })
      return
    }
    const existing = input.viewsRef.current[profile.id]
    const entryCatalog =
      profile.engine === 'postgresql' && entry.catalog !== undefined ? entry.catalog : undefined
    const cachedSchemas = entryCatalog ? existing?.catalogSchemas[entryCatalog] : undefined
    const scopeChanged =
      (entryCatalog !== undefined && entryCatalog !== (existing?.catalog ?? null)) ||
      entry.schema !== (existing?.schema ?? null)
    input.updateView(profile.id, {
      mode: 'sql',
      sql: entry.sql,
      ...(entryCatalog !== undefined ? { catalog: entryCatalog } : {}),
      ...(cachedSchemas ? { schemas: cachedSchemas } : {}),
      schema: entry.schema,
      ...(scopeChanged ? { table: null, columns: [], preview: null, page: 0 } : {}),
      query: null,
    })
  }

  return { openObject, openQuery }
}

/** 创建分页预览、SQL 执行与连接测试处理器。 */
export function createQueryAndTestHandlers(input: {
  call: DatabaseRemoteCall
  runTask: RunDatabaseTask
  selectedRef: RefObject<string | null>
  savingRef: RefObject<boolean>
  cancellingRef: RefObject<boolean>
  operation: DatabaseOperationState | null
  chooseConnection: (id: string | null) => void
  updateView: (id: string, patch: Partial<DatabaseViewState>) => void
  recordHistory: (entry: {
    profile: DatabaseProfile
    catalog?: string | null
    schema: string | null
    sql: string
    result: DatabaseResult
  }) => void
}) {
  const previewPage = (chosen: DatabaseProfile, view: DatabaseViewState, page: number) => {
    if (!view.schema || !view.table) return
    const catalog = chosen.engine === 'postgresql' ? view.catalog : null
    const { schema, table } = view
    void input.runTask({
      id: chosen.id,
      label: '正在读取数据…',
      work: signal =>
        input.call<DatabaseResult>(
          'preview',
          { id: chosen.id, catalog, schema, table, page, pageSize: DATABASE_PREVIEW_PAGE_SIZE },
          signal,
        ),
      commit: preview => input.updateView(chosen.id, { preview, page }),
    })
  }

  const executeQuery = (chosen: DatabaseProfile, view: DatabaseViewState, usable: boolean) => {
    if (!view.sql.trim() || !usable) return
    const { sql, schema } = view
    const catalog = chosen.engine === 'postgresql' ? view.catalog : null
    input.updateView(chosen.id, { query: null })
    void input.runTask({
      id: chosen.id,
      label: '正在执行查询…',
      work: signal =>
        input.call<DatabaseResult>('query', { id: chosen.id, catalog, schema, sql }, signal),
      commit: result => {
        input.updateView(chosen.id, { query: result })
        input.recordHistory({ profile: chosen, catalog, schema, sql, result })
      },
    })
  }

  const testConnection = (profile: DatabaseProfile | undefined) => {
    const busy = input.operation !== null || input.savingRef.current || input.cancellingRef.current
    if (!profile || profile.disabled || busy) return
    if (input.selectedRef.current !== profile.id) input.chooseConnection(profile.id)
    void input.runTask({
      id: profile.id,
      label: '正在测试连接…',
      work: signal => input.call<DatabaseTestResult>('test', { id: profile.id }, signal),
      commit: tested => {
        input.updateView(profile.id, {
          notice: formatTestConnectionNotice(profile.engine, tested.serverVersion),
          noticeTone: 'success',
          connectionError: null,
        })
      },
    })
  }

  return { previewPage, executeQuery, testConnection }
}
