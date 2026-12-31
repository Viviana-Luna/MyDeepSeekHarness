/**
 * 数据库工作区与模型工具的公开类型契约：被后台服务、主进程校验器、渲染层界面与单测共用。
 * 所有持久化状态与公开档案均不含明文密码或密文信封；密码仅作为写入请求的可选字段传入。
 */

/** 支持接入与治理的关系型数据库引擎标识。 */
export type DatabaseEngine = 'mysql' | 'mariadb' | 'postgresql' | 'sqlite'

/** 单个库表支持的五类模型权限动作键。 */
export type DatabasePermissionKey = 'select' | 'insert' | 'update' | 'delete' | 'ddl'

/** 数据库连接的模型访问档位；表级规则仅可在该档位上限内进一步收窄。 */
export type DatabaseAgentAccessMode = 'readonly' | 'readwrite' | 'full'

/** 变更与结构调整工具允许执行的操作分类。 */
export type DatabaseMutationOperation = 'insert' | 'update' | 'delete' | 'ddl'

/** 针对单个对象或默认档位的五项细粒度权限布尔开关。 */
export interface DatabasePermissionFlags {
  select: boolean
  insert: boolean
  update: boolean
  delete: boolean
  ddl: boolean
}

/** 针对指定库或表的权限覆盖规则；`table` 为 `*` 时表示匹配该库下的全部业务表。 */
export interface DatabaseTablePermission extends DatabasePermissionFlags {
  schema: string
  table: string
}

/** 随连接档案保存的模型访问策略，由用户在桌面「数据库」模式配置。 */
export interface DatabaseAgentAccess {
  enabled: boolean
  mode: DatabaseAgentAccessMode
  tableRules: DatabaseTablePermission[]
}

/** 面向桌面与后台消费的公开数据库连接档案，不包含密码明文或密文信封。 */
export interface DatabaseProfile {
  id: string
  revision: number
  engine: DatabaseEngine
  name: string
  host: string
  port: number
  username: string
  database: string | null
  filePath: string | null
  tlsEnabled: boolean
  tlsServerName: string
  tlsCa: string
  sshConnectionId: string | null
  environment: string
  projectId: string | null
  disabled: boolean
  credentialConfigured: boolean
  agentAccess: DatabaseAgentAccess
}

/** 新建或更新数据库连接时的输入请求；缺省引擎与本地路径默认按旧版 MySQL 兼容处理。 */
export interface SaveDatabaseProfile extends Omit<
  DatabaseProfile,
  'id' | 'revision' | 'engine' | 'filePath' | 'credentialConfigured' | 'agentAccess'
> {
  id: string | null
  revision: number | null
  engine?: DatabaseEngine
  filePath?: string | null
  password?: string
  agentAccess?: DatabaseAgentAccess
}

/** 后台向桌面工作区返回的连接目录与运行态摘要。 */
export interface DatabaseStatus {
  supported: boolean
  connections: DatabaseProfile[]
  busyIds: string[]
}

/** 对象树中展示的表、视图或物化视图条目。 */
export interface DatabaseTable {
  name: string
  kind: 'table' | 'view' | 'materialized_view'
}

/** 数据表或视图的单个字段结构元数据。 */
export interface DatabaseColumn {
  name: string
  type: string
  nullable: boolean
  key: string
}

/** 单次有界只读查询返回的表格结果，保留精确文本表达与截断标记。 */
export interface DatabaseResult {
  columns: { name: string; type: string }[]
  /** 数值与时间保持数据库原始文本；二进制编码为 `0x` 十六进制，SQL NULL 保持 `null`。 */
  rows: (string | null)[][]
  rowCount: number
  bytes: number
  truncated: boolean
  elapsedMs: number
}

/** 连接连通性探测返回的服务端版本摘要。 */
export interface DatabaseTestResult {
  serverVersion: string
}

/** 模型只读结构发现请求参数；仅允许固定动作枚举，不接受任意 SQL。 */
export interface DatabaseStructureRequest {
  action: 'databases' | 'schemas' | 'tables' | 'columns' | 'indexes'
  database?: string
  schema?: string
  table?: string
  offset: number
  limit: number
}

/** 从单条 SQL 语句中提取出的权限核验目标。 */
export interface DatabaseStatementTarget {
  schema: string
  table: string
  operation: DatabasePermissionKey
}

/** 批量变更中单条已执行语句的影响摘要。 */
export interface DatabaseMutationResultItem {
  index: number
  operation: DatabaseMutationOperation
  schema: string
  table: string
  sql: string
  affectedRows: number
  changedRows: number
  insertId: string | null
}

/** 批量变更执行完毕后返回给模型的整体汇总结果。 */
export interface DatabaseBatchMutationResult {
  results: DatabaseMutationResultItem[]
  totalAffectedRows: number
  rolledBack: boolean
  hasDdl: boolean
  elapsedMs: number
  warning?: string
}
