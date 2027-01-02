/**
 * 顶部工作标签栏：管理当前分组的多类型工作标签混排、视觉顺序、分屏组展现、
 * 连续关闭锁与焦点恢复，并装配平台窗口控制胶囊（macOS 红绿灯安全区 / Windows 三键玻璃胶囊）。
 * 运行在 renderer；底层的玻璃透镜、动效、快捷键与拖出分屏资源分别交由专用子 Hook 持有并在卸载时释放。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from 'react'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../../../hooks/useWorkspace.ts'
import { useProjectWorkspace } from '../../../../features/project-workspace/ProjectWorkspaceProvider.tsx'
import {
  useWorkspaceTabs,
  type WorkTab,
} from '../../../../features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { useTabCreateActions } from '../../../../features/workspace-tabs/useTabCreateActions.ts'
import { useWorkTabs } from '../../../../features/workspace-tabs/useWorkTabs.ts'
import {
  resolveVisualGroupTabs,
  type VisualTabUnit,
} from '../../../../features/workspace-tabs/tab-order.ts'
import type { WorkTabGroup } from '../../../../features/workspace-tabs/work-tab-groups.ts'
import { useOptionalSourceControlTabs } from '../../../../features/source-control/SourceControlProvider.tsx'
import { useOptionalAcpLiveSessionsMeta } from '../../../../features/acp/AcpProvider.tsx'
import { useOptionalSessionHandoff } from '../../../../features/session-handoff/SessionHandoffProvider.tsx'
import { useOptionalTrajectoryTabs } from '../../../../features/trajectory/TrajectoryTabsProvider.tsx'
import {
  MacTrafficLightCapsule,
  WindowControlsCapsule,
} from '../../../../features/window/WindowChromeCapsules.tsx'
import { AppAlert } from '../../../../shared/ui/AppAlert.tsx'
import { resolveContextMenuPoint, useContextMenu } from '../../../../shared/ui/AppContextMenu.tsx'
import { buildTopbarTabContextMenuItems } from './tab-context-menu.tsx'
import { TabDragPreviewPortal } from './TabDragPreviewPortal.tsx'
import { TopbarTabStrip } from './TopbarTabStrip.tsx'
import { useSessionTabGlass } from './useSessionTabGlass.ts'
import { useTabBarMotion } from './useTabBarMotion.ts'
import { useTabCloseLock } from './useTabCloseLock.ts'
import { useTabDragSplit } from './useTabDragSplit.ts'
import { useTabKeyboardFocus } from './useTabKeyboardFocus.ts'
import { useTopbarHotkeys } from './useTopbarHotkeys.ts'
import './session-tabs.css'

/** 顶部工作标签栏组件参数。 */
export interface TopbarProps {
  /** 标签栏当前是否处于可见态；单标签沉浸模式自动隐藏，仍保留常驻快捷键与平台窗口控制胶囊。 */
  readonly visible: boolean
  /** 鼠标停留在标签栏连续关闭期间通知工作区暂缓收起顶栏。 */
  readonly onHoldVisibleChange?: ((held: boolean) => void) | undefined
}

const HIDDEN_FOCUS_FALLBACK_SELECTORS = [
  '.session-search-trigger',
  '.project-selector',
  '.view-tabs button.is-active',
  '.view-tabs button',
  '#open-settings',
] as const

function isVisibleButton(candidate: HTMLButtonElement | null): boolean {
  return (
    candidate !== null &&
    (typeof candidate.checkVisibility !== 'function' || candidate.checkVisibility())
  )
}

function pickFirstVisibleButton(selectors: readonly string[]): HTMLButtonElement | null {
  for (const selector of selectors) {
    const candidate = document.querySelector<HTMLButtonElement>(selector)
    if (isVisibleButton(candidate)) return candidate
  }
  return null
}

function useSyncedTabOrder(
  resources: readonly WorkTab[],
  terminalTabs: ReturnType<typeof useWorkspaceTabs>,
) {
  // 混排顺序优先托管在 WorkspaceTabsProvider 中，确保顶栏渲染与关闭回退共享同一序列；
  // 脱离 Provider 的独立单测退回本地 state。
  const [localOrder, setLocalOrder] = useState<readonly string[]>([])
  const order = terminalTabs?.tabOrder ?? localOrder
  const setOrder = terminalTabs?.setTabOrder ?? setLocalOrder
  const resourceKeys = JSON.stringify(resources.map(tab => tab.id))

  useEffect(() => {
    const ids = JSON.parse(resourceKeys) as string[]
    setOrder(current => {
      const next = [
        ...current.filter(id => ids.includes(id)),
        ...ids.filter(id => !current.includes(id)),
      ]
      if (next.length === current.length && next.every((id, index) => id === current[index])) {
        return current
      }
      return next
    })
  }, [resourceKeys, setOrder])

  return { order, setOrder, resourceKeys }
}

function useTabCloseFocusRestore(options: {
  readonly stripRef: RefObject<HTMLDivElement | null>
  readonly resources: readonly WorkTab[]
  readonly resourceKeys: string
  readonly visible: boolean
  readonly closingIdRef: { current: string | null }
  readonly closingByPointerRef: { current: boolean }
}): void {
  const { stripRef, resources, resourceKeys, visible, closingIdRef, closingByPointerRef } = options
  const prevVisibleRef = useRef(visible)

  useLayoutEffect(() => {
    const strip = stripRef.current
    if (strip === null) return
    const becameHidden = prevVisibleRef.current && !visible
    prevVisibleRef.current = visible
    const closedTarget =
      closingIdRef.current !== null && !resources.some(tab => tab.id === closingIdRef.current)
    if (!closedTarget && !becameHidden) return

    const activeElement = document.activeElement
    const lostFocus =
      activeElement === null ||
      activeElement === document.body ||
      (!visible && strip.contains(activeElement))
    // 鼠标点击关闭且顶栏仍可见时不编程回焦，避免意外触发标签聚焦态；键盘关闭或顶栏收起时恢复焦点。
    const shouldRestoreFocus = becameHidden || !closingByPointerRef.current
    if (lostFocus && shouldRestoreFocus) {
      const focusTarget = visible
        ? (strip.querySelector<HTMLButtonElement>('[aria-selected="true"]') ??
          pickFirstVisibleButton(['.session-search-trigger']))
        : pickFirstVisibleButton(HIDDEN_FOCUS_FALLBACK_SELECTORS)
      focusTarget?.focus()
    }
    if (closedTarget) {
      closingIdRef.current = null
      closingByPointerRef.current = false
    }
  }, [closingByPointerRef, closingIdRef, resourceKeys, resources, stripRef, visible])
}

function resolveTabNavigationIndex(
  key: string,
  currentIndex: number,
  total: number,
): number | null {
  if (total <= 0) return null
  if (key === 'ArrowRight') return (currentIndex + 1) % total
  if (key === 'ArrowLeft') return (currentIndex + total - 1) % total
  if (key === 'Home') return 0
  if (key === 'End') return total - 1
  return null
}

function reorderVisualUnit(options: {
  readonly tabId: string
  readonly targetUnitIndex: number
  readonly tabUnits: readonly VisualTabUnit[]
  readonly tabs: readonly WorkTab[]
  readonly ordered: readonly WorkTab[]
  readonly openedSessionIds: readonly string[]
  readonly setOrder: (next: readonly string[]) => void
  readonly moveSessionTab: (tabId: string, index: number) => void
}): void {
  const {
    tabId,
    targetUnitIndex,
    tabUnits,
    tabs,
    ordered,
    openedSessionIds,
    setOrder,
    moveSessionTab,
  } = options
  const fromIndex = tabUnits.findIndex(unit => unit.tabs.some(tab => tab.id === tabId))
  if (
    fromIndex < 0 ||
    targetUnitIndex < 0 ||
    targetUnitIndex >= tabUnits.length ||
    fromIndex === targetUnitIndex
  ) {
    return
  }
  const nextUnits = [...tabUnits]
  const [movingUnit] = nextUnits.splice(fromIndex, 1)
  nextUnits.splice(targetUnitIndex, 0, movingUnit!)
  const groupIds = new Set(tabs.map(tab => tab.id))
  const nextGroupIds = nextUnits.flatMap(unit => unit.tabs.map(tab => tab.id))
  let cursor = 0
  const nextOrder = ordered.map(tab => (groupIds.has(tab.id) ? nextGroupIds[cursor++]! : tab.id))
  setOrder(nextOrder)

  const sessionOrder = [...openedSessionIds]
  nextOrder
    .filter(id => sessionOrder.includes(id))
    .forEach((id, targetIndex) => {
      const previousIndex = sessionOrder.indexOf(id)
      if (previousIndex === targetIndex) return
      sessionOrder.splice(previousIndex, 1)
      sessionOrder.splice(targetIndex, 0, id)
      moveSessionTab(id, targetIndex)
    })
}

function handleTabKeyboardNavigation(options: {
  readonly event: KeyboardEvent<HTMLButtonElement>
  readonly index: number
  readonly tabs: readonly WorkTab[]
  readonly tabUnits: readonly VisualTabUnit[]
  readonly stripRef: RefObject<HTMLDivElement | null>
  readonly onMoveTab: (id: string, index: number) => void
  readonly onCloseTab: (id: string, fromPointer: boolean) => void
}): void {
  const { event, index, tabs, tabUnits, stripRef, onMoveTab, onCloseTab } = options
  if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    event.preventDefault()
    const tab = tabs[index]
    if (tab !== undefined) {
      const unitIndex = tabUnits.findIndex(unit => unit.tabs.some(item => item.id === tab.id))
      onMoveTab(tab.id, unitIndex + (event.key === 'ArrowLeft' ? -1 : 1))
    }
    return
  }
  if (event.key === 'Delete') {
    event.preventDefault()
    const tab = tabs[index]
    if (tab !== undefined) onCloseTab(tab.id, false)
    return
  }
  const nextIndex = resolveTabNavigationIndex(event.key, index, tabs.length)
  if (nextIndex === null) return
  event.preventDefault()
  // 先移动焦点，由 Enter/Space 显式激活，避免方向键漫游触发未保存文件拦截弹窗。
  stripRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex]?.focus()
}

function showTopbarTabContextMenu(options: {
  readonly event: MouseEvent<HTMLDivElement>
  readonly tab: WorkTab
  readonly tabs: readonly WorkTab[]
  readonly activeGroup: WorkTabGroup | undefined
  readonly terminalTabs: ReturnType<typeof useWorkspaceTabs>
  readonly sessions: ReturnType<typeof useWorkspaceSnapshot>['sessions']
  readonly acpLiveSessions: ReturnType<typeof useOptionalAcpLiveSessionsMeta>
  readonly sessionHandoff: ReturnType<typeof useOptionalSessionHandoff>
  readonly trajectoryTabs: ReturnType<typeof useOptionalTrajectoryTabs>
  readonly openContextMenu: ReturnType<typeof useContextMenu>['openContextMenu']
  readonly canSplit: boolean
  readonly onSplit: (side: 'left' | 'right') => void
  readonly onMerge: () => void
  readonly onCloseTab: (id: string, fromPointer: boolean) => void
  readonly onCloseGroup: (group: { id: string; tabs: readonly WorkTab[] }) => void
}): void {
  const {
    event,
    tab,
    tabs,
    activeGroup,
    terminalTabs,
    sessions,
    acpLiveSessions,
    sessionHandoff,
    trajectoryTabs,
    openContextMenu,
    canSplit,
    onSplit,
    onMerge,
    onCloseTab,
    onCloseGroup,
  } = options
  event.preventDefault()
  event.stopPropagation()
  const point = resolveContextMenuPoint(event)
  const paired = terminalTabs?.splitGroups.some(group => group.tabs.includes(tab.id)) === true
  const onContinueInNewSession =
    sessionHandoff !== null
      ? (handoffSource: {
          readonly refId: string
          readonly kind: 'native' | 'acp'
          readonly title: string
          readonly projectId: string | null
          readonly cwd?: string | null
        }) => {
          const matchedSession =
            handoffSource.kind === 'native'
              ? sessions.find(item => item.sessionId === handoffSource.refId)
              : undefined
          sessionHandoff.openHandoff({
            ...handoffSource,
            cwd: handoffSource.cwd ?? matchedSession?.cwd ?? null,
          })
        }
      : undefined

  openContextMenu({
    x: point.x,
    y: point.y,
    label: `${tab.title} 标签操作`,
    restoreFocusTo: event.currentTarget.querySelector<HTMLElement>('.session-tab'),
    items: buildTopbarTabContextMenuItems({
      tab,
      groupTabs: tabs,
      activeGroup,
      paired,
      canSplitLeft: canSplit,
      canSplitRight: canSplit,
      acpLiveSessions,
      onOpenTrajectory:
        trajectoryTabs !== null
          ? (sessionId, projectId) => {
              trajectoryTabs.openTrajectoryTab(sessionId, { projectId })
            }
          : undefined,
      onContinueInNewSession,
      onSplit,
      onMerge,
      onClose: () => onCloseTab(tab.id, true),
      onCloseOthers: targets => {
        for (const target of targets) onCloseTab(target.id, true)
      },
      onCloseRight: targets => {
        for (const target of targets) onCloseTab(target.id, true)
      },
      onCloseGroup,
    }),
  })
}

function closeTopbarTabGroup(options: {
  readonly group: { id: string; tabs: readonly WorkTab[] }
  readonly projectId: string | undefined
  readonly workspace: ReturnType<typeof useProjectWorkspace>
  readonly source: ReturnType<typeof useOptionalSourceControlTabs>
}): void {
  const { group, projectId, workspace, source } = options
  const sessions = group.tabs.filter(tab => tab.kind === 'session').map(tab => tab.id)
  const closeOthers = () => {
    for (const tab of group.tabs) {
      if (!['session', 'file', 'diff'].includes(tab.kind)) tab.close()
    }
    if (group.id === projectId) source?.closeDiffs()
  }
  if (group.id === projectId) {
    workspace.closeProjectTabs(sessions, closeOthers)
    return
  }
  closeOthers()
  for (const id of sessions) workspace.closeSessionTab(id)
}

function useTopbarVisualTabs(options: {
  readonly snapshot: ReturnType<typeof useWorkspaceSnapshot>
  readonly store: ReturnType<typeof useWorkspaceStore>
  readonly terminalTabs: ReturnType<typeof useWorkspaceTabs>
}) {
  const { snapshot, store, terminalTabs } = options
  const project = store.selectedProject()
  const tabSpaces = snapshot.workProject
    ? [snapshot.workProject, ...(snapshot.projects ?? [])]
    : (snapshot.projects ?? [])
  const resources = useWorkTabs()
  const { order, setOrder, resourceKeys } = useSyncedTabOrder(resources, terminalTabs)
  const {
    ordered,
    activeGroup,
    tabUnits,
    visualTabs: tabs,
  } = resolveVisualGroupTabs({
    tabs: resources,
    order,
    projects: tabSpaces,
    selectedProjectId: project?.id,
    splitGroups: terminalTabs?.splitGroups ?? [],
  })
  const tabLayout = JSON.stringify([
    activeGroup?.id,
    tabUnits.map(unit => unit.tabs.map(tab => [tab.id, tab.title, tab.preview, tab.running])),
  ])
  const selectedId = tabs.find(tab => tab.active)?.id ?? null
  const moveTab = (id: string, index: number) => {
    reorderVisualUnit({
      tabId: id,
      targetUnitIndex: index,
      tabUnits,
      tabs,
      ordered,
      openedSessionIds: snapshot.openedSessionIds,
      setOrder,
      moveSessionTab: store.moveSessionTab,
    })
  }
  return {
    project,
    resources,
    resourceKeys,
    activeGroup,
    tabUnits,
    tabs,
    tabLayout,
    selectedId,
    moveTab,
  }
}

function useTopbarCloseActions(options: {
  readonly visible: boolean
  readonly selectedId: string | null
  readonly resources: readonly WorkTab[]
  readonly resourceKeys: string
  readonly glass: ReturnType<typeof useSessionTabGlass>
  readonly closeLock: ReturnType<typeof useTabCloseLock>
  readonly terminalTabs: ReturnType<typeof useWorkspaceTabs>
}) {
  const { visible, selectedId, resources, resourceKeys, glass, closeLock, terminalTabs } = options
  const closingIdRef = useRef<string | null>(null)
  const closingByPointerRef = useRef(false)
  useTabCloseFocusRestore({
    stripRef: glass.stripRef,
    resources,
    resourceKeys,
    visible,
    closingIdRef,
    closingByPointerRef,
  })

  const closeTab = (id: string, fromPointerButton = false) => {
    const tab = resources.find(item => item.id === id)
    if (!tab || tab.closeDisabled) return
    if (fromPointerButton && visible) {
      closeLock.lockForClose(glass.stripRef.current, glass.rootRef.current, glass.overflow)
    }
    closingIdRef.current = id
    closingByPointerRef.current = fromPointerButton
    tab.close()
  }

  const mergeSplit = (id = selectedId) => {
    if (id === null) return
    const group = terminalTabs?.splitGroups.find(item => item.tabs.includes(id))
    if (!group) return
    const focused = group.tabs.includes(terminalTabs?.focusedTabId ?? '')
      ? terminalTabs?.focusedTabId
      : id
    resources.find(tab => tab.id === focused)?.navigate?.()
    terminalTabs?.merge(id)
  }

  return { closeTab, mergeSplit }
}

/** 顶部工作标签导航：多标签或非对话工作标签时展示通栏标签条，单标签沉浸态自动收起并保留常驻快捷键。 */
export function Topbar({ visible, onHoldVisibleChange }: TopbarProps) {
  const snapshot = useWorkspaceSnapshot()
  const store = useWorkspaceStore()
  const workspace = useProjectWorkspace()
  const terminalTabs = useWorkspaceTabs()
  const { createTab } = useTabCreateActions()
  const source = useOptionalSourceControlTabs()
  const acpLiveSessions = useOptionalAcpLiveSessionsMeta()
  const sessionHandoff = useOptionalSessionHandoff()
  const trajectoryTabs = useOptionalTrajectoryTabs()
  const { openContextMenu, contextMenuNode } = useContextMenu()

  const visual = useTopbarVisualTabs({ snapshot, store, terminalTabs })
  const dragSplit = useTabDragSplit({
    tabs: visual.tabs,
    resources: visual.resources,
    selectedId: visual.selectedId,
    sessionDrafts: snapshot.sessionDrafts,
    terminalTabs,
  })
  const frameRef = useRef<HTMLDivElement>(null)
  const ghostLayerRef = useRef<HTMLDivElement>(null)
  useTabKeyboardFocus(frameRef, visible)
  const closeLock = useTabCloseLock({
    frameRef,
    visible,
    groupKey: visual.activeGroup?.id ?? null,
    tabCount: visual.tabs.length,
    onHoldVisibleChange,
  })

  // 必须在 useTabBarMotion 之前调用，确保动效读取到更新后的 --session-tab-width 几何。
  const glass = useSessionTabGlass(
    visible,
    visual.selectedId,
    visual.tabLayout,
    visual.moveTab,
    dragSplit.handleTabDrag,
    closeLock,
  )
  useTabBarMotion({
    visible,
    groupKey: visual.activeGroup?.id ?? null,
    tabLayout: visual.tabLayout,
    closeLocked: closeLock.locked,
    rootRef: glass.rootRef,
    ghostLayerRef,
  })

  const { closeTab, mergeSplit } = useTopbarCloseActions({
    visible,
    selectedId: visual.selectedId,
    resources: visual.resources,
    resourceKeys: visual.resourceKeys,
    glass,
    closeLock,
    terminalTabs,
  })

  useTopbarHotkeys({
    selectedId: visual.selectedId,
    tabs: visual.tabs,
    activeView: snapshot.activeView,
    resources: visual.resources,
    shortcuts: snapshot.settings?.shortcuts,
    closeTab: id => closeTab(id, false),
    createTab,
    saveFile: workspace.saveFile,
  })

  return (
    <>
      <header className="session-chrome" aria-label="项目导航" data-tabs-visible={visible}>
        <MacTrafficLightCapsule navigationCollapsed={snapshot.navigationCollapsed} />
        <div className="session-tabs-slot" data-window-drag-strip="true">
          <TopbarTabStrip
            visible={visible}
            tabs={visual.tabs}
            tabUnits={visual.tabUnits}
            resources={visual.resources}
            activeGroup={visual.activeGroup}
            splitGroups={terminalTabs?.splitGroups ?? []}
            selectedId={visual.selectedId}
            newSessionProjectId={snapshot.newSessionProjectId}
            frameRef={frameRef}
            ghostLayerRef={ghostLayerRef}
            glass={glass}
            closeLocked={closeLock.locked}
            onFramePointerEnter={closeLock.handleFramePointerEnter}
            onFramePointerLeave={closeLock.handleFramePointerLeave}
            onContextMenu={(event, tab) => {
              showTopbarTabContextMenu({
                event,
                tab,
                tabs: visual.tabs,
                activeGroup: visual.activeGroup,
                terminalTabs,
                sessions: snapshot.sessions,
                acpLiveSessions,
                sessionHandoff,
                trajectoryTabs,
                openContextMenu,
                canSplit: dragSplit.splitPartner(tab.id) !== undefined,
                onSplit: side => dragSplit.splitTab(tab.id, side),
                onMerge: () => mergeSplit(tab.id),
                onCloseTab: closeTab,
                onCloseGroup: group =>
                  closeTopbarTabGroup({ group, projectId: visual.project?.id, workspace, source }),
              })
            }}
            onSplit={(tabId, side) => {
              dragSplit.splitTab(tabId, side)
            }}
            onNavigateKeyDown={(event, index) => {
              handleTabKeyboardNavigation({
                event,
                index,
                tabs: visual.tabs,
                tabUnits: visual.tabUnits,
                stripRef: glass.stripRef,
                onMoveTab: visual.moveTab,
                onCloseTab: closeTab,
              })
            }}
            onClose={closeTab}
          />
        </div>
        <WindowControlsCapsule />
      </header>
      {contextMenuNode}
      <TabDragPreviewPortal
        dragPreview={dragSplit.dragPreview}
        dropZone={dragSplit.dropZone}
        dropInvalid={dragSplit.dropInvalid}
        displayedSplit={dragSplit.displayedSplit}
        previewCardRef={dragSplit.previewCardRef}
        previewContentRef={dragSplit.previewContentRef}
        hasPreviewSnapshot={dragSplit.hasPreviewSnapshot}
      />
      {terminalTabs?.error && (
        <AppAlert tone="error" title="标签操作未完成" floating onClose={terminalTabs.clearError}>
          {terminalTabs.error}
        </AppAlert>
      )}
    </>
  )
}
