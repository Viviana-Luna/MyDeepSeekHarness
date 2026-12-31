/**
 * 工作区标签视觉顺序与关闭邻近选择：统一顶栏渲染与关闭回退所使用的从左到右展示序列，
 * 保证任意标签类型混排及拖动重排后，关闭当前标签都严格遵循「优先跳向左邻，首位则跳向右邻」。
 * 运行在 renderer；纯函数模块，不依赖 React 或 DOM 状态。
 */
import type { ProjectSummary } from '../../domain/project.ts'
import type { WorkSplitGroup, WorkTab } from './WorkspaceTabsProvider.tsx'
import { resolveWorkTabGroups, type WorkTabGroup } from './work-tab-groups.ts'

/** 顶栏中的单个展示单元：普通标签为单成员，已分屏的双标签按左右配对组合为一个相邻单元。 */
export interface VisualTabUnit {
  readonly id: string
  readonly tabs: readonly WorkTab[]
  readonly paired: boolean
}

/** 当前工作区标签分组的完整视觉排布结果。 */
export interface VisualGroupTabLayout {
  readonly ordered: readonly WorkTab[]
  readonly activeGroup: WorkTabGroup | undefined
  readonly groupTabs: readonly WorkTab[]
  readonly tabUnits: readonly VisualTabUnit[]
  readonly visualTabs: readonly WorkTab[]
}

/** 按顶栏记忆的混排顺序对工作标签排序；尚未记录的新标签按原序追加在末尾。 */
export function orderWorkTabs(
  tabs: readonly WorkTab[],
  order: readonly string[],
): readonly WorkTab[] {
  if (order.length === 0 || tabs.length <= 1) return tabs
  return tabs.toSorted((left, right) => {
    const leftIndex = order.indexOf(left.id)
    const rightIndex = order.indexOf(right.id)
    return (leftIndex < 0 ? order.length : leftIndex) - (rightIndex < 0 ? order.length : rightIndex)
  })
}

/** 将同一分组内的标签按分屏配对折叠为相邻展示单元，保证左右分屏成员在视觉上紧邻。 */
export function buildVisualTabUnits(
  groupTabs: readonly WorkTab[],
  splitGroups: readonly WorkSplitGroup[],
): readonly VisualTabUnit[] {
  const visited = new Set<string>()
  return groupTabs.flatMap(tab => {
    if (visited.has(tab.id)) return []
    const split = splitGroups.find(group => group.tabs.includes(tab.id))
    const members = split?.tabs
      .map(id => groupTabs.find(item => item.id === id))
      .filter((item): item is WorkTab => item !== undefined) ?? [tab]
    const paired = members.length === 2
    for (const member of members) visited.add(member.id)
    return [
      {
        id: paired ? JSON.stringify(members.map(member => member.id).toSorted()) : tab.id,
        tabs: members,
        paired,
      },
    ]
  })
}

/** 计算当前可见分组从左到右的完整视觉排布，供顶栏渲染与关闭后邻近切换共用。 */
export function resolveVisualGroupTabs(options: {
  readonly tabs: readonly WorkTab[]
  readonly order: readonly string[]
  readonly projects: readonly Pick<ProjectSummary, 'id' | 'name'>[]
  readonly selectedProjectId: string | undefined
  readonly splitGroups: readonly WorkSplitGroup[]
}): VisualGroupTabLayout {
  const ordered = orderWorkTabs(options.tabs, options.order)
  const { activeGroup, groupTabs } = resolveWorkTabGroups(
    ordered,
    options.projects,
    options.selectedProjectId,
  )
  const tabUnits = buildVisualTabUnits(groupTabs, options.splitGroups)
  const visualTabs = tabUnits.flatMap(unit => unit.tabs)
  return { ordered, activeGroup, groupTabs, tabUnits, visualTabs }
}

/**
 * 按同域从左到右列表解析关闭单项后的默认邻近项：
 * 优先返回左侧紧邻的上一项；若关闭的是第一项则返回右侧下一项；关闭后无剩余项时返回 `undefined`。
 */
export function resolveAdjacentItemAfterClose<T>(
  itemsBefore: readonly T[],
  closedIndex: number,
): T | undefined {
  if (closedIndex < 0 || closedIndex >= itemsBefore.length || itemsBefore.length <= 1) {
    return undefined
  }
  return closedIndex > 0 ? itemsBefore[closedIndex - 1] : itemsBefore[1]
}

/**
 * 按关闭前的顶栏从左到右视觉顺序解析下一个应激活的标签标识：
 * 先从被关闭位置向左查找最近的存活标签；若左侧无存活标签（含关闭首位），再向右查找最近的存活标签。
 */
export function resolveAdjacentTabAfterClose(
  visualTabIdsBefore: readonly string[],
  closedTabId: string,
  remainingTabIds: ReadonlySet<string> | ReadonlyMap<string, unknown>,
): string | undefined {
  const closedIndex = visualTabIdsBefore.indexOf(closedTabId)
  if (closedIndex < 0) return undefined
  for (let index = closedIndex - 1; index >= 0; index -= 1) {
    const candidate = visualTabIdsBefore[index]!
    if (remainingTabIds.has(candidate)) return candidate
  }
  for (let index = closedIndex + 1; index < visualTabIdsBefore.length; index += 1) {
    const candidate = visualTabIdsBefore[index]!
    if (remainingTabIds.has(candidate)) return candidate
  }
  return undefined
}
