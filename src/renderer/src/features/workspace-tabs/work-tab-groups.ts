/**
 * 工作区标签分组与顶栏显隐规则：供工作台外壳与顶部标签栏共用，确保分组归属与显隐条件完全一致。
 * 运行在 renderer；纯数据计算模块，不依赖 React 或 DOM 状态。
 */
import type { ProjectSummary } from '../../domain/project.ts'
import type { WorkTab } from './WorkspaceTabsProvider.tsx'

/** 单个项目、Work 空间或历史回退分组的工作标签集合。 */
export interface WorkTabGroup {
  readonly id: string
  readonly name: string
  readonly tabs: readonly WorkTab[]
}

/** 当前工作区的标签分组与可见标签计算结果。 */
export interface ResolvedWorkTabGroups {
  readonly groups: readonly WorkTabGroup[]
  readonly activeGroup: WorkTabGroup | undefined
  readonly groupTabs: readonly WorkTab[]
  readonly sshTabs: readonly WorkTab[]
}

/**
 * 按项目与 Work 空间归属整理工作标签，并计算当前可见分组及其包含的标签（含窗口级 SSH 标签）。
 * @param tabs 已按展示顺序排列的工作标签列表。
 * @param projects 当前工作区摘要列表（可包含 Work 空间与代码项目）。
 * @param selectedProjectId 当前选中的项目或 Work 空间标识。
 */
export function resolveWorkTabGroups(
  tabs: readonly WorkTab[],
  projects: readonly Pick<ProjectSummary, 'id' | 'name'>[],
  selectedProjectId: string | undefined,
): ResolvedWorkTabGroups {
  const groups: WorkTabGroup[] = projects.flatMap(owner => {
    const owned = tabs.filter(tab => tab.projectId === owner.id && tab.kind !== 'ssh')
    if (owned.length === 0 && owner.id !== selectedProjectId) return []
    return [{ id: owner.id, name: owner.name, tabs: owned }]
  })
  const knownIds = new Set(projects.map(owner => owner.id))
  const remaining = tabs.filter(
    tab => tab.kind !== 'ssh' && (tab.projectId === 'unassigned' || !knownIds.has(tab.projectId)),
  )
  if (remaining.length > 0) {
    groups.push({ id: 'unassigned', name: '历史会话', tabs: remaining })
  }
  const activeGroup =
    groups.find(group => group.tabs.some(tab => tab.active)) ??
    groups.find(group => group.id === selectedProjectId) ??
    groups[0]
  // SSH 属于窗口，项目切换和整组关闭都不转移或关闭它的终端。
  const sshTabs = tabs.filter(tab => tab.kind === 'ssh')
  const groupTabs = tabs.filter(tab => tab.kind === 'ssh' || tab.projectId === activeGroup?.id)
  return { groups, activeGroup, groupTabs, sshTabs }
}

const CHAT_VIEW_IDS = new Set(['conversation', 'acp', 'trajectory'])

/**
 * 判断顶部工作标签栏是否需要展开：
 * - 无标签时收起顶栏；存在多个标签时始终展开；
 * - 仅有 1 个标签时：
 *   - 聊天（`session`）或 `acp` 标签仅在聊天类视图（`conversation` / `acp` / `trajectory`）本身自动收起，
 *     切到变更、文件、GitHub、SSH、数据库、插件等其他模式时保持显示，方便一键跳回聊天；
 *   - 文件或 Git 差异单标签仅在各自对应视图（`files` / `changes`）自动收起，切到其他模式时同样显示；
 *   - 终端、浏览器、SSH、命令观察等视图单标签始终展开，便于切换与关闭返回欢迎页。
 */
export function shouldShowSessionTabs(
  _navigationCollapsed: boolean,
  activeGroupTabsOrCount: number | readonly Pick<WorkTab, 'kind'>[],
  activeView?: string,
): boolean {
  if (typeof activeGroupTabsOrCount === 'number') {
    return activeGroupTabsOrCount > 1
  }
  if (activeGroupTabsOrCount.length === 0) return false
  if (activeGroupTabsOrCount.length === 1) {
    const kind = activeGroupTabsOrCount[0]?.kind
    if (kind === 'session' || kind === 'acp') {
      return activeView !== undefined && !CHAT_VIEW_IDS.has(activeView)
    }
    if (kind === 'file') {
      return activeView !== undefined && activeView !== 'files'
    }
    if (kind === 'diff') {
      return activeView !== undefined && activeView !== 'changes'
    }
    return true
  }
  return true
}
