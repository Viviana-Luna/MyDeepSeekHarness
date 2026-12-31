/**
 * AI 辅助 Git 分批提交共享契约与超时常量。
 *
 * 在主进程操作校验、后台 Git AI 服务与 renderer 审阅流程间共用，严格限制数据面，
 * 不传递任何凭据、原始可执行命令或未授权补丁文本；本模块不持有运行时资源。
 */

/** 单次受管 Git 子进程命令的超时上限（毫秒）。 */
export const GIT_AI_COMMAND_TIMEOUT_MS = 90_000

/** 整次 AI 分批提交后台执行阶段的总超时上限（毫秒）。 */
export const GIT_AI_EXECUTION_TIMEOUT_MS = 10 * 60_000

/** IPC 响应等待超时：在执行上限之外预留更新引用、校验状态与释放锁所需的缓冲时间（毫秒）。 */
export const GIT_AI_REPLY_TIMEOUT_MS =
  GIT_AI_EXECUTION_TIMEOUT_MS + 3 * GIT_AI_COMMAND_TIMEOUT_MS + 30_000

/** 用户显式确认纳入 AI 分析的仓库变更类别。 */
export interface GitAiScope {
  staged: boolean
  working: boolean
  untracked: boolean
}

/** 单个计划提交批次：仅引用后台快照内的变更条目标识与建议提交信息。 */
export interface GitAiPlanBatch {
  message: string
  itemIds: string[]
}

/** 完整的 AI 分批提交方案，包含计划提交批次与显式延后条目列表。 */
export interface GitAiPlan {
  batches: GitAiPlanBatch[]
  deferred: string[]
}

/** 后台快照中不可再自动拆分的单个文件变更版本描述。 */
export interface GitAiItem {
  id: string
  relativePath: string
  mode: 'staged' | 'working'
  requiresWholeFile: boolean
}

/** 被安全策略或体积限制拦截、未参与 AI 分析的变更说明。 */
export interface GitAiExcludedChange {
  relativePath: string
  mode: 'staged' | 'working'
  reason: string
}

/** 返回给 renderer 审阅的 AI 分析结果，具体差异快照仅保存在后台进程。 */
export interface GitAiAnalysis {
  id: string
  plan: GitAiPlan
  items: GitAiItem[]
  excluded: GitAiExcludedChange[]
}

/** 执行一批或多批 AI 提交后的结果回报；某批失败不会回滚此前已生成的提交。 */
export interface GitAiExecution {
  completed: Array<{ message: string; commitHash: string; itemIds: string[] }>
  error: string | null
  stale: boolean
}

/** 经受限项目通道发送的 AI 提交操作载荷，具体允许字段由各操作白名单逐一校验。 */
export interface GitAiPayload {
  id?: string
  scope?: GitAiScope
  provider?: string
  model?: string
  plan?: GitAiPlan
  wholeFileIds?: string[]
  itemId?: string
  confirmed?: boolean
}

/** 复用既有项目通道的 AI 提交允许操作白名单，不另建独立业务协议。 */
export const GIT_AI_OPERATIONS = [
  'gitAiAnalyze',
  'gitAiCancel',
  'gitAiDiff',
  'gitAiValidate',
  'gitAiExecute',
  'gitAiRelease',
] as const
