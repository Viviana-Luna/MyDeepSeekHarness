/**
 * 多引擎数据库前端元数据模块：运行在 renderer，维护受支持关系型数据库的名称、默认端口、
 * 表单占位提示及目标摘要格式工具。纯只读配置与格式化逻辑，无副作用。
 */
import type {
  DatabaseEngine,
  DatabaseProfile,
} from '../../../../../packages/connections/database/types.d.ts'

/** 单个受支持数据库引擎的前端展示与默认值配置。 */
export interface DatabaseEngineOption {
  readonly engine: DatabaseEngine
  readonly label: string
  readonly shortLabel: string
  readonly defaultPort: number
  readonly isLocalFile: boolean
  readonly hostPlaceholder: string
  readonly databaseLabel: string
  readonly databasePlaceholder: string
  readonly summaryHint: string
}

const ENGINE_METADATA: Record<DatabaseEngine, DatabaseEngineOption> = {
  mysql: {
    engine: 'mysql',
    label: 'MySQL',
    shortLabel: 'MySQL',
    defaultPort: 3306,
    isLocalFile: false,
    hostPlaceholder: '主机名或 IP 地址',
    databaseLabel: '默认数据库（可选）',
    databasePlaceholder: '例如：app_prod',
    summaryHint: '直连 / SSH',
  },
  mariadb: {
    engine: 'mariadb',
    label: 'MariaDB',
    shortLabel: 'MariaDB',
    defaultPort: 3306,
    isLocalFile: false,
    hostPlaceholder: '主机名或 IP 地址',
    databaseLabel: '默认数据库（可选）',
    databasePlaceholder: '例如：app_prod',
    summaryHint: '兼容 MySQL',
  },
  postgresql: {
    engine: 'postgresql',
    label: 'PostgreSQL',
    shortLabel: 'PostgreSQL',
    defaultPort: 5432,
    isLocalFile: false,
    hostPlaceholder: '主机名或 IP 地址',
    databaseLabel: '默认数据库（留空默认 postgres）',
    databasePlaceholder: 'postgres',
    summaryHint: '按 Schema 浏览',
  },
  sqlite: {
    engine: 'sqlite',
    label: 'SQLite',
    shortLabel: 'SQLite',
    defaultPort: 0,
    isLocalFile: true,
    hostPlaceholder: '',
    databaseLabel: '',
    databasePlaceholder: '',
    summaryHint: '本地磁盘文件',
  },
}

/** 受支持的关系型数据库选项展示顺序列表。 */
export const DATABASE_ENGINE_OPTIONS: readonly DatabaseEngineOption[] = [
  ENGINE_METADATA.mysql,
  ENGINE_METADATA.mariadb,
  ENGINE_METADATA.postgresql,
  ENGINE_METADATA.sqlite,
] as const

/** 按引擎标识获取对应前端元数据；历史档案缺省引擎时回退为 MySQL。 */
export function engineMeta(engine?: DatabaseEngine): DatabaseEngineOption {
  if (!engine) return ENGINE_METADATA.mysql
  return ENGINE_METADATA[engine] ?? ENGINE_METADATA.mysql
}

/** 从完整 SQLite 路径中提取用于界面展示的文件名，同时兼容 `/` 与 `\\` 路径分隔符。 */
export function sqliteFileName(filePath?: string | null): string {
  if (!filePath) return ''
  const segments = filePath.split(/[\\/]/u).filter(Boolean)
  return segments.at(-1) ?? filePath
}

/** 生成数据库连接的目标地址文本（远程为 `host:port`，SQLite 为本地文件名）。 */
export function formatConnectionTarget(profile: DatabaseProfile): string {
  if (profile.engine === 'sqlite') {
    return sqliteFileName(profile.filePath) || '未选择文件'
  }
  return `${profile.host}:${String(profile.port)}`
}

/** 生成连接卡片与工作区副标题使用的「引擎 · 目标」摘要文案。 */
export function formatConnectionSummary(profile: DatabaseProfile): string {
  const meta = engineMeta(profile.engine)
  return `${meta.shortLabel} · ${formatConnectionTarget(profile)}`
}

/** 生成悬浮提示与无障碍描述使用的完整目标地址信息。 */
export function formatConnectionTooltip(profile: DatabaseProfile): string {
  const meta = engineMeta(profile.engine)
  if (profile.engine === 'sqlite') {
    return `${meta.label} · ${profile.filePath || '本地数据库文件'}`
  }
  return `${meta.label} · ${profile.username}@${profile.host}:${String(profile.port)}`
}
