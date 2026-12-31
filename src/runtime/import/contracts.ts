/**
 * DSH 一次性数据导入的公开接口契约与内部数据结构定义。
 * 供主进程导入协调器、导入扫描器、事务恢复器与外部单测共用，不包含运行时状态或外部资源。
 */

/** 注入随运行核心发布的会话格式目录，使导入器复用同一套 Session 严格校验逻辑。 */
export interface SessionImportCatalog {
  readonly currentVersion: number
  createRestore(
    header: unknown,
    options: { recovery: 'strict'; validation: 'current' },
  ): {
    readonly header: { readonly id: string; readonly cwd?: string; readonly parentSession?: string }
    decodeRow(row: unknown): void
    finish(): unknown
  }
}

/** 预览或提交 DSH 数据导入所需的目录路径、格式目录与可选取消信号。 */
export interface DshImportOptions {
  sourceHome: string
  mydshHome: string
  sessionFormat: SessionImportCatalog
  supportedSettingsNamespaces?: readonly string[]
  signal?: AbortSignal
}

/** 扫描或提交阶段发现的兼容性警告或阻断性错误条目。 */
export interface DshImportIssue {
  severity: 'warning' | 'error'
  code: string
  path: string
  message: string
}

/** 预览报告中单条已通过校验的 DSH 会话元数据（不含消息正文）。 */
export interface DshImportSession {
  id: string
  parentSession?: string
  cwd?: string
  generation: number
  sourcePath: string
  digest: string
}

/** 只读扫描来源目录后返回的导入预览摘要；不含事件正文、设置值或凭据明文。 */
export interface DshImportPreview {
  sourceHome: string
  fingerprint: string
  sessions: DshImportSession[]
  projects: Array<{ id: string; title: string; path: string; sessions: number }>
  settingsNamespaces: string[]
  credentialNames: string[]
  attachmentCount: number
  issues: DshImportIssue[]
}

/** 数据导入提交完成后的统计结果与映射表。 */
export interface DshImportResult {
  importedSessions: number
  skippedSessions: number
  sessionMapping: Record<string, string>
  projectMapping: Record<string, string>
  issues: DshImportIssue[]
}

/** DSH v2 工作区注册表中的单个项目记录结构。 */
export interface WorkspaceRecord {
  path: string
  title: string
  sessionIds: string[]
  createdAt: string
  updatedAt: string
}

/** DSH v2 `storages/workspace.json` 的受控文档结构。 */
export interface WorkspaceDocument {
  unit: { name: 'workspace'; version: 2 }
  global: { initialized: boolean; workspaceIds: string[]; archivedSessionIds: string[] }
  tables: { workspaces: Record<string, WorkspaceRecord> }
}

/** 扫描阶段收集的内部来源快照，供预览输出与原子提交复核共用。 */
export interface ImportSnapshot {
  preview: DshImportPreview
  files: Map<string, string>
  sessions: Map<string, { info: DshImportSession }>
  attachments: Set<string>
  workspace?: WorkspaceDocument
  settings: Record<string, unknown>
}

/** 持久化在 `data/.mydsh-imports.json` 中的幂等导入账本结构。 */
export interface ImportLedger {
  version: 1
  sources: Record<
    string,
    {
      sourceHome: string
      importedAt: string
      sessions: Record<string, { digest: string; targetId: string }>
      projects: Record<string, string>
    }
  >
}

/** 解析 `.credentials.yaml` 后得到的键名到凭据内容的映射（仅允许在主进程内存中短暂驻留）。 */
export type CredentialEntryMap = Map<string, string | Record<string, unknown>>

/** 单个会话日志或附件允许读取与解压的最大字节数（256 MiB）。 */
export const MAX_LOG_BYTES = 256 * 1024 * 1024

/** 默认允许从来源 `settings.yaml` 导入的配置命名空间白名单。 */
export const DEFAULT_SETTINGS_NAMESPACES: readonly string[] = [
  'llm-deepseek',
  'llm-pi-ai',
  'agent-presets',
  'permission-presets',
  'compaction',
  'skills',
  'goal',
  'subagent',
]
