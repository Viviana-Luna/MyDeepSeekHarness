/**
 * MyDSH 多路径项目管理共享契约与边界校验：供主进程、后台 Runtime 与 renderer 共用，
 * 不依赖 Electron 或 UI 框架，确保跨进程项目结构与删除策略字段保持唯一真相源。
 */

/** 项目名称允许的最大字符长度。 */
export const MAX_PROJECT_NAME_LENGTH = 120

/** 单个项目允许配置的最大本地路径数量。 */
export const MAX_PROJECT_PATHS = 24

/** 项目选择器与工作区切换菜单的代码项目排序规则列表。 */
export const DESKTOP_PROJECT_SORT_MODES = ['recent', 'active', 'manual', 'name', 'created'] as const

/** 项目选择器排序规则：最近操作优先、活跃状态优先、手动排序、按名称或按创建时间。 */
export type DesktopProjectSortMode = (typeof DESKTOP_PROJECT_SORT_MODES)[number]

/** 默认项目排序规则：最近有操作的排在前面，尚未操作的排在后面。 */
export const DEFAULT_DESKTOP_PROJECT_SORT_MODE: DesktopProjectSortMode = 'recent'

/** 项目删除时对项目内会话（含活跃与已归档）的处理策略。 */
export type DesktopProjectDeleteSessionAction = 'delete-sessions' | 'move-to-work'

/** 后台持久化的受管项目记录：项目本身独立持有 `sessionIds` 会话归属，并聚合一个或多个本地目录路径。 */
export interface DesktopManagedProject {
  readonly id: string
  readonly name: string
  readonly paths: readonly string[]
  readonly sessionIds: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
}

/** 创建受管项目的输入参数。 */
export interface DesktopProjectCreateInput {
  readonly name?: string | undefined
  readonly paths: readonly string[]
}

/** 更新受管项目名称或路径列表的输入参数。 */
export interface DesktopProjectUpdateInput {
  readonly projectId: string
  readonly name?: string | undefined
  readonly paths?: readonly string[] | undefined
}

/** 删除受管项目的输入参数。 */
export interface DesktopProjectDeleteInput {
  readonly projectId: string
  readonly sessionAction: DesktopProjectDeleteSessionAction
}

/** 调整受管项目排序位置的输入参数。 */
export interface DesktopProjectReorderInput {
  readonly projectId: string
  readonly beforeProjectId: string | null
}

/** 调整受管项目内部会话显示顺序的输入参数。 */
export interface DesktopProjectReorderSessionInput {
  readonly projectId: string
  readonly sessionId: string
  readonly beforeSessionId: string | null
}

/** 删除受管项目后的结构化执行结果。 */
export interface DesktopProjectDeleteResult {
  readonly projectId: string
  readonly sessionAction: DesktopProjectDeleteSessionAction
  readonly affectedSessionIds: readonly string[]
  readonly archivedSessionIds: readonly string[]
}

/** 从操作系统拖入的文件对象中解析出的合法本机目录列表。 */
export interface DesktopDroppedDirectoriesResult {
  readonly directories: readonly string[]
  readonly skippedCount: number
}

/** 判断值是否为合法的删除会话处理策略。 */
export function isDesktopProjectDeleteSessionAction(
  value: unknown,
): value is DesktopProjectDeleteSessionAction {
  return value === 'delete-sessions' || value === 'move-to-work'
}

/** 规范化并裁剪项目名称；允许空串留给调用方按首路径回退默认名称。 */
export function normalizeManagedProjectName(raw: string): string {
  return raw.trim()
}

/** 校验非空项目名称的格式与长度约束。 */
export function assertValidManagedProjectName(name: string): string {
  const normalized = normalizeManagedProjectName(name)
  if (!normalized) throw new Error('项目名称不能为空')
  if (normalized.length > MAX_PROJECT_NAME_LENGTH) {
    throw new Error(`项目名称不能超过 ${String(MAX_PROJECT_NAME_LENGTH)} 个字符`)
  }
  return normalized
}

/** 校验并裁剪项目路径列表的基本边界（允许 0 个路径表示暂未挂载目录，且不超过上限）。 */
export function assertValidManagedProjectPathList(paths: readonly string[]): string[] {
  if (paths.length > MAX_PROJECT_PATHS) {
    throw new Error(`单个项目最多只能配置 ${String(MAX_PROJECT_PATHS)} 个路径`)
  }
  const trimmed: string[] = []
  for (const item of paths) {
    const value = item.trim()
    if (!value) throw new Error('项目路径不能为空')
    if (value.includes('\0')) throw new Error('项目路径包含非法空字符')
    if (value.length > 4_096) throw new Error('项目路径过长')
    trimmed.push(value)
  }
  return trimmed
}
