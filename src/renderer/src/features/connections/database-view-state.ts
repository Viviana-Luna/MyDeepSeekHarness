/**
 * 数据库工作区视图状态与文案纯函数：运行在 renderer，定义单连接缓存结构、
 * 保存请求构造器、树节点归属判定与底栏/空态文案格式化工具。无 React 依赖、无副作用。
 */
import type {
  DatabaseAgentAccess,
  DatabaseColumn,
  DatabaseEngine,
  DatabaseProfile,
  DatabaseResult,
  DatabaseTable,
  SaveDatabaseProfile,
} from '../../../../../packages/connections/database/types.d.ts'
import { formatAgentAccessSummary, createDefaultAgentAccess } from './DatabaseAgentAccessTab.tsx'
import { engineMeta } from './database-engine-meta.ts'
import { databaseNodeKey } from './DatabaseNavigator.tsx'

/** 表数据预览分页的每页固定行数。 */
export const DATABASE_PREVIEW_PAGE_SIZE = 100

/** 数据库工作区主内容区支持的四种视图模式。 */
export type DatabaseViewMode = 'tables' | 'preview' | 'columns' | 'sql'

/** 单个数据库连接在工作区内缓存的浏览与查询状态。 */
export interface DatabaseViewState {
  sql: string
  catalogs: string[] | null
  catalog: string | null
  catalogSchemas: Record<string, string[]>
  failedCatalogs: Record<string, string>
  schemas: string[] | null
  schema: string | null
  tables: Record<string, DatabaseTable[]>
  table: string | null
  columns: DatabaseColumn[]
  page: number
  preview: DatabaseResult | null
  query: DatabaseResult | null
  mode: DatabaseViewMode
  error: string | null
  connectionError: string | null
  notice: string | null
  noticeTone: 'info' | 'success'
}

/** 正在执行的单条数据库异步操作标识与文案。 */
export interface DatabaseOperationState {
  readonly id: string
  readonly label: string
}

/** 为指定连接构造初始空视图状态；PostgreSQL 将配置默认库放在 catalog 字段。 */
export function createInitialDatabaseView(
  profile?: Pick<DatabaseProfile, 'engine' | 'database'> | null,
): DatabaseViewState {
  const isPostgres = profile?.engine === 'postgresql'
  return {
    sql: '',
    catalogs: null,
    catalog: isPostgres ? (profile?.database ?? null) : null,
    catalogSchemas: {},
    failedCatalogs: {},
    schemas: null,
    schema: isPostgres ? null : (profile?.database ?? null),
    tables: {},
    table: null,
    columns: [],
    page: 0,
    preview: null,
    query: null,
    mode: 'tables',
    error: null,
    connectionError: null,
    notice: null,
    noticeTone: 'info',
  }
}

/** 剥离 Electron 远端 IPC 调用前缀，返回适合向用户展示的错误消息。 */
export function stripDatabaseRemoteError(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/u, '')
}

/** 判断树节点展开键是否属于指定数据库连接，用于断开连接时仅收起该连接子树。 */
export function isNodeKeyOwnedByConnection(key: string, connectionId: string): boolean {
  if (key === databaseNodeKey(connectionId)) return true
  try {
    const parsed: unknown = JSON.parse(key)
    if (!Array.isArray(parsed)) return false
    return parsed[0] === 'catalog' ? parsed[1] === connectionId : parsed[0] === connectionId
  } catch {
    return false
  }
}

/** 生成新建或编辑数据库连接弹窗的初始表单字段值。 */
export function createDatabaseFormInitialValues(
  target: DatabaseProfile | 'new',
  selectedProjectId: string | null,
): Partial<SaveDatabaseProfile> {
  if (target !== 'new') {
    return {
      ...target,
      filePath: target.filePath ?? '',
      tlsEnabled: target.tlsEnabled !== false,
    }
  }
  return {
    engine: 'mysql',
    name: '',
    host: '',
    port: 3306,
    username: '',
    database: null,
    filePath: '',
    tlsEnabled: false,
    tlsServerName: '',
    tlsCa: '',
    sshConnectionId: null,
    environment: '',
    projectId: selectedProjectId,
    disabled: false,
  }
}

/** 按引擎类型将表单草稿与 Agent 权限策略归一化为 `mydshDatabase/save` 请求载荷。 */
export function buildSaveDatabaseRequest(input: {
  values: SaveDatabaseProfile
  previous: DatabaseProfile | null
  engine: DatabaseEngine
  agentAccess: DatabaseAgentAccess
}): SaveDatabaseProfile {
  const { values, previous, engine, agentAccess } = input
  const base = {
    id: previous?.id ?? null,
    revision: previous?.revision ?? null,
    engine,
    name: values.name.trim(),
    environment: values.environment?.trim() ?? '',
    projectId: values.projectId ?? null,
    disabled: values.disabled ?? false,
    agentAccess,
  }
  if (engine === 'sqlite') {
    return {
      ...base,
      host: '',
      port: 0,
      username: '',
      database: null,
      filePath: (values.filePath ?? '').trim(),
      tlsEnabled: false,
      tlsServerName: '',
      tlsCa: '',
      sshConnectionId: null,
    }
  }
  return {
    ...base,
    host: (values.host ?? '').trim(),
    port: values.port,
    username: (values.username ?? '').trim(),
    database: values.database?.trim() || null,
    filePath: null,
    tlsEnabled: values.tlsEnabled === true,
    tlsServerName: values.tlsServerName?.trim() ?? '',
    tlsCa: values.tlsCa?.trim() ?? '',
    sshConnectionId: values.sshConnectionId ?? null,
    ...(values.password ? { password: values.password } : {}),
  }
}

/** 格式化连接测试成功提示，避免引擎名称在版本号前重复出现。 */
export function formatTestConnectionNotice(engine: DatabaseEngine, serverVersion: string): string {
  const label = engineMeta(engine).label
  const version = serverVersion.trim()
  if (!version) return `连接测试成功 · ${label}`
  if (version.toLowerCase().includes(label.toLowerCase())) {
    return `连接测试成功 · ${version}`
  }
  return `连接测试成功 · ${label} ${version}`
}

/** 格式化底栏左侧的对象数量、字段数或查询结果统计摘要。 */
export function formatDatabaseResultSummary(input: {
  mode: DatabaseViewMode
  tablesCount: number
  columnsCount: number
  result: DatabaseResult | null
}): string {
  if (input.mode === 'tables') return `${input.tablesCount} 个对象`
  if (input.mode === 'columns') return `${input.columnsCount} 个字段`
  const { result } = input
  if (!result) return '尚无结果'

  const base = `${result.rowCount} 行 · ${(result.bytes / 1024).toFixed(1)} KB · ${result.elapsedMs} ms`
  if (!result.truncated) return base
  if (input.mode === 'preview' && result.rowCount === DATABASE_PREVIEW_PAGE_SIZE) {
    return `${base} · 还有更多数据`
  }
  return `${base} · 已达到结果上限，请用 SQL 缩小读取范围`
}

/** 格式化底栏右侧的连接通道、TLS 状态、Agent 权限与 SQL 限流提示。 */
export function formatDatabaseConnectionNote(
  profile: DatabaseProfile,
  mode: DatabaseViewMode,
): string {
  const accessSummary = formatAgentAccessSummary(profile.agentAccess ?? createDefaultAgentAccess())
  const sqlSuffix = mode === 'sql' ? ' · 最多 500 行 / 20 秒超时' : ''
  if (profile.engine === 'sqlite') {
    return `本地 SQLite · ${accessSummary}${sqlSuffix}`
  }
  const channel = profile.sshConnectionId ? 'SSH 通道' : '直连'
  const tlsState = profile.tlsEnabled !== false ? '开启' : '关闭'
  return `${channel} · TLS ${tlsState} · ${accessSummary}${sqlSuffix}`
}

/** 返回结果表格为空时的引导文案。 */
export function resolveEmptyResultMessage(mode: DatabaseViewMode, hasOperation: boolean): string {
  if (hasOperation) return '正在读取数据…'
  if (mode === 'sql') return '输入 SQL 并运行，结果会显示在这里。'
  return '选择左侧数据表预览前 100 行。'
}

/** 返回操作状态条文案：优先展示当前连接进行中的任务，其次提示已禁用连接。 */
export function resolveOperationBannerText(
  operation: DatabaseOperationState | null,
  profile: DatabaseProfile,
): string {
  if (operation?.id === profile.id) return operation.label
  if (profile.disabled) return '连接已禁用，请在连接操作中编辑并启用。'
  return ''
}
