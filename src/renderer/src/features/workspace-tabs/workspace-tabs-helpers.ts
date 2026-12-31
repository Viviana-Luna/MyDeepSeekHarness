/**
 * 工作区标签状态纯变换辅助模块：封装分屏组增删替换、内置浏览器标签配额与邻近回退、
 * 终端组发布/移除及 Electron IPC 错误文案清洗逻辑。
 * 运行在 renderer；纯函数集合，不依赖 React 或 DOM 状态。
 */
import { resolveAdjacentItemAfterClose } from './tab-order.ts'
import type { BrowserTab, TerminalTabGroup, WorkSplitGroup } from './WorkspaceTabsProvider.tsx'

/** 单窗口允许同时打开的最大内置浏览器标签页数量。 */
export const MAX_WORKSPACE_BROWSER_TABS = 12

const REMOTE_ERROR_PREFIX = /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/u

/** 清理 Electron IPC 包装前缀，提取面向用户的中文或可读错误信息。 */
export function normalizeBrowserBridgeError(cause: unknown, fallbackMessage: string): string {
  if (!(cause instanceof Error)) return fallbackMessage
  return cause.message.replace(REMOTE_ERROR_PREFIX, '')
}

/** 在指定分屏组集合中尝试追加一组左右双标签分屏；若成员相同或已占用则拒绝。 */
export function appendSplitGroup(
  groups: readonly WorkSplitGroup[],
  tabId: string,
  partnerId: string,
  side: 'left' | 'right',
): readonly WorkSplitGroup[] | null {
  // 双标签分屏组满员后不可隐式拆改或替换已有成员。
  const occupied =
    tabId === partnerId ||
    groups.some(group => group.tabs.includes(tabId) || group.tabs.includes(partnerId))
  if (occupied) return null
  const pair: readonly [string, string] = side === 'left' ? [tabId, partnerId] : [partnerId, tabId]
  return [...groups, { tabs: pair, ratio: 0.5 }]
}

/** 将分屏组成员交换到目标侧；若未处于分屏或已在目标侧则返回 `null`。 */
export function swapSplitGroupMember(
  groups: readonly WorkSplitGroup[],
  tabId: string,
  targetSide: 'left' | 'right',
): readonly WorkSplitGroup[] | null {
  const targetSlot = targetSide === 'left' ? 0 : 1
  const matched = groups.find(group => group.tabs.includes(tabId))
  if (matched === undefined || matched.tabs[targetSlot] === tabId) return null
  return groups.map(group =>
    group === matched ? { ...group, tabs: [group.tabs[1], group.tabs[0]] } : group,
  )
}

/** 原位替换分屏组中的指定标签成员；若目标已被其他分屏占用则移除旧成员所在组并返回失败。 */
export function replaceSplitGroupMember(
  groups: readonly WorkSplitGroup[],
  fromId: string,
  toId: string,
): { readonly replaced: boolean; readonly nextGroups: readonly WorkSplitGroup[] } {
  if (fromId === toId || !groups.some(group => group.tabs.includes(fromId))) {
    return { replaced: false, nextGroups: groups }
  }
  const occupiedElsewhere = groups.some(
    group => !group.tabs.includes(fromId) && group.tabs.includes(toId),
  )
  if (occupiedElsewhere) {
    return {
      replaced: false,
      nextGroups: groups.filter(group => !group.tabs.includes(fromId)),
    }
  }
  const nextGroups = groups.flatMap(group => {
    if (!group.tabs.includes(fromId)) return [group]
    const partnerId = group.tabs[0] === fromId ? group.tabs[1] : group.tabs[0]
    if (partnerId === toId) return []
    const nextPair: readonly [string, string] =
      group.tabs[0] === fromId ? [toId, group.tabs[1]] : [group.tabs[0], toId]
    return [{ ...group, tabs: nextPair }]
  })
  return { replaced: true, nextGroups }
}

/** 按同项目列表移除指定浏览器标签，并计算删除后的同项目邻近活动标签。 */
export function removeBrowserTabEntry(
  tabs: readonly BrowserTab[],
  closingId: string,
): {
  readonly found: boolean
  readonly remaining: readonly BrowserTab[]
  readonly nextActiveId: string | null
} {
  const closing = tabs.find(tab => tab.id === closingId)
  if (closing === undefined) {
    return { found: false, remaining: tabs, nextActiveId: null }
  }
  const sameProject = tabs.filter(tab => tab.projectId === closing.projectId)
  const closingIndex = sameProject.findIndex(tab => tab.id === closingId)
  const adjacent = resolveAdjacentItemAfterClose(sameProject, closingIndex)
  return {
    found: true,
    remaining: tabs.filter(tab => tab.id !== closingId),
    nextActiveId: adjacent?.id ?? null,
  }
}

/** 确保指定标识的浏览器标签存在，必要时更新标题或将未归属标签并入目标项目。 */
export function upsertBrowserTabEntry(options: {
  readonly tabs: readonly BrowserTab[]
  readonly splitGroups: readonly WorkSplitGroup[]
  readonly id: string
  readonly projectId: string
  readonly title?: string | undefined
  readonly reassignProject: boolean
}): { readonly accepted: boolean; readonly nextTabs: readonly BrowserTab[] } {
  const { tabs, splitGroups, id, projectId, title, reassignProject } = options
  const existing = tabs.find(tab => tab.id === id)
  if (existing !== undefined) {
    const nextTitle = title || existing.title
    const isSplitMember = splitGroups.some(group => group.tabs.includes(`browser:${id}`))
    const shouldReassign =
      reassignProject &&
      existing.projectId === 'unassigned' &&
      projectId !== 'unassigned' &&
      !isSplitMember
    const nextProjectId = shouldReassign ? projectId : existing.projectId
    if (nextTitle === existing.title && nextProjectId === existing.projectId) {
      return { accepted: true, nextTabs: tabs }
    }
    return {
      accepted: true,
      nextTabs: tabs.map(tab =>
        tab.id === id ? { ...tab, title: nextTitle, projectId: nextProjectId } : tab,
      ),
    }
  }
  if (tabs.length >= MAX_WORKSPACE_BROWSER_TABS) {
    return { accepted: false, nextTabs: tabs }
  }
  return {
    accepted: true,
    nextTabs: [...tabs, { id, projectId, title: title || '新网页' }],
  }
}

/** 解析终端组更新或移除后应当保持激活的项目访问标识。 */
export function resolveNextActiveTerminalProject(
  currentProjectAccessId: string | null,
  changedProjectAccessId: string,
  nextGroups: readonly TerminalTabGroup[],
  hasTabsInChangedGroup: boolean,
): string | null {
  if (hasTabsInChangedGroup) {
    return currentProjectAccessId ?? changedProjectAccessId
  }
  if (currentProjectAccessId !== changedProjectAccessId) {
    return currentProjectAccessId
  }
  return nextGroups.findLast(group => group.tabs.length > 0)?.projectAccessId ?? null
}
