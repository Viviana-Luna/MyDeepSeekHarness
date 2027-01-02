import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { SessionScope, useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { ConversationMain } from '../../plugins/builtin/session.tsx'
import { BrowserPanel } from '../browser/BrowserPanel.tsx'
import { FileViewer } from '../files/FileViewer.tsx'
import { FileDocumentScope } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import { diffKey, useOptionalSourceControlTabs } from '../source-control/SourceControlProvider.tsx'
import { SourceControlView } from '../source-control/SourceControlView.tsx'
import { WorkbenchSplitDivider } from './WorkbenchSplitDivider.tsx'
import { useWorkspaceTabs, type WorkTab } from './WorkspaceTabsProvider.tsx'
import { resolveAdjacentTabAfterClose, resolveVisualGroupTabs } from './tab-order.ts'
import { useWorkTabs } from './useWorkTabs.ts'

const APPLE_PANEL_EASE = 'cubic-bezier(0.2, 0.9, 0.2, 1)'
const EPHEMERAL_TAB_KINDS = new Set<WorkTab['kind']>([
  'trajectory',
  'browser',
  'terminal',
  'command-watch',
  'subagent-watch',
])
const CANVAS_DIRECT_TAB_KINDS = new Set<WorkTab['kind']>(['acp', 'session', 'subagent-watch'])

interface PreviousTabNavigation {
  readonly navigation: string
  readonly rawId: string | null
  readonly rawKind: WorkTab['kind'] | null
  readonly rawProjectId: string | null
  readonly selectedProjectId: string | null
  readonly group: readonly [string, string] | null
  readonly allTabIds: ReadonlySet<string>
  readonly visualGroupTabIds: readonly string[]
  readonly ephemeralTabs: readonly Pick<WorkTab, 'id' | 'kind' | 'projectId'>[]
}

function resolveTabSpacesForPanels(
  tabs: readonly WorkTab[],
  snapshot: ReturnType<typeof useWorkspaceSnapshot>,
): readonly { readonly id: string; readonly name: string }[] {
  if (snapshot.projects !== undefined || snapshot.workProject !== undefined) {
    return snapshot.workProject
      ? [snapshot.workProject, ...(snapshot.projects ?? [])]
      : (snapshot.projects ?? [])
  }
  // 脱离完整 WorkspaceSnapshot 的最小单测仅注入 WorkTab 列表，按非 unassigned 的 projectId 推导出隔离分组。
  const seen = new Set<string>()
  const spaces: { readonly id: string; readonly name: string }[] = []
  for (const tab of tabs) {
    if (tab.kind === 'ssh' || tab.projectId === 'unassigned' || seen.has(tab.projectId)) continue
    seen.add(tab.projectId)
    spaces.push({ id: tab.projectId, name: tab.projectId })
  }
  return spaces
}

function resolveCloseFallbackTab(input: {
  readonly before: PreviousTabNavigation
  readonly tabs: readonly WorkTab[]
  readonly rawActiveTab: WorkTab | undefined
  readonly currentSelectedProjectId: string | null
  readonly activeView: string
  readonly snapshotSelectedProjectId: string | null
  readonly removedRaw: boolean
  readonly removedEphemeralForView: Pick<WorkTab, 'id' | 'kind' | 'projectId'> | undefined
}):
  | { readonly action: 'select'; readonly tab: WorkTab }
  | { readonly action: 'welcome'; readonly projectId: string | null }
  | { readonly action: 'none' } {
  const {
    before,
    tabs,
    rawActiveTab,
    currentSelectedProjectId,
    activeView,
    snapshotSelectedProjectId,
    removedRaw,
    removedEphemeralForView,
  } = input
  const closedTabId = removedRaw ? before.rawId : (removedEphemeralForView?.id ?? null)
  const closedKind = removedRaw ? before.rawKind : (removedEphemeralForView?.kind ?? null)
  const closedProjectId = removedRaw
    ? before.rawProjectId
    : (removedEphemeralForView?.projectId ?? null)
  if (closedTabId === null || closedKind === null) return { action: 'none' }

  const rawActiveId = rawActiveTab?.id ?? null
  // 切换工作区导致旧项目文件/差异标签被卸载，或点击新文件替换预览标签时，不视为关闭当前标签。
  const switchedProject =
    (before.selectedProjectId !== null &&
      currentSelectedProjectId !== null &&
      before.selectedProjectId !== currentSelectedProjectId) ||
    (rawActiveTab !== undefined &&
      before.rawProjectId !== null &&
      rawActiveTab.projectId !== before.rawProjectId &&
      rawActiveTab.kind !== 'ssh')
  const replacedByNewTab = rawActiveId !== null && !before.allTabIds.has(rawActiveId)
  if (switchedProject || replacedByNewTab) return { action: 'none' }

  const currentTabMap = new Map(tabs.map(tab => [tab.id, tab]))
  const adjacentTabId = resolveAdjacentTabAfterClose(
    before.visualGroupTabIds,
    closedTabId,
    currentTabMap,
  )
  const adjacentTab = adjacentTabId === undefined ? undefined : currentTabMap.get(adjacentTabId)
  if (adjacentTab !== undefined) {
    return rawActiveId === adjacentTab.id
      ? { action: 'none' }
      : { action: 'select', tab: adjacentTab }
  }

  if (
    EPHEMERAL_TAB_KINDS.has(closedKind) &&
    rawActiveId === null &&
    EPHEMERAL_TAB_KINDS.has(activeView as WorkTab['kind'])
  ) {
    const allProjectsUnassignedFallback =
      (closedProjectId === 'unassigned' || closedProjectId === null) &&
      snapshotSelectedProjectId === null
        ? tabs.findLast(tab => tab.kind !== 'ssh')
        : undefined
    if (allProjectsUnassignedFallback !== undefined) {
      return { action: 'select', tab: allProjectsUnassignedFallback }
    }
    return { action: 'welcome', projectId: closedProjectId }
  }
  return { action: 'none' }
}

function animateSplitPanels(input: {
  readonly panels: readonly HTMLElement[]
  readonly previous: ReadonlyMap<string, DOMRect>
  readonly next: ReadonlyMap<string, DOMRect>
}): Animation[] {
  const { panels, previous, next } = input
  const started: Animation[] = []
  // 分屏、合并或左右交换时仅做纯位移过渡：不施加 opacity < 1 以免建立 Backdrop Root 截断内部毛玻璃采样。
  for (const panel of panels) {
    if (!panel.animate) continue
    const id = panel.dataset.workPanel!
    const bounds = next.get(id)!
    const before = previous.get(id)
    if (before !== undefined) {
      const dx = Math.round((before.x - bounds.x) * 0.35)
      if (Math.abs(dx) <= 1 && Math.abs(before.width - bounds.width) <= 1) continue
      started.push(
        panel.animate(
          [
            { transform: `translate3d(${String(dx)}px, 0, 0)` },
            { transform: 'translate3d(0, 0, 0)' },
          ],
          { duration: 220, easing: APPLE_PANEL_EASE },
        ),
      )
    } else {
      const enterOffset = panel.dataset.splitPane === 'left' ? -12 : 12
      started.push(
        panel.animate(
          [
            { transform: `translate3d(${String(enterOffset)}px, 0, 0)` },
            { transform: 'translate3d(0, 0, 0)' },
          ],
          { duration: 220, easing: APPLE_PANEL_EASE },
        ),
      )
    }
  }
  return started
}

function animateSinglePanelSwitch(input: {
  readonly panel: HTMLElement
  readonly previous: ReadonlyMap<string, DOMRect>
  readonly prevOrder: readonly string[]
  readonly prevActive: { readonly id: string; readonly projectId: string } | null
  readonly activeTabMeta: { readonly id: string; readonly projectId: string } | null
}): Animation[] {
  const { panel, previous, prevOrder, prevActive, activeTabMeta } = input
  const id = panel.dataset.workPanel!
  if (!panel.animate || previous.has(id)) return []
  // 单窗格切标签/新开会话禁用 opacity < 1，防止 Chromium 建立临时 Backdrop Root 导致玻璃卡片先透明后跳回模糊。
  const sameProject =
    prevActive !== null &&
    activeTabMeta !== null &&
    prevActive.projectId === activeTabMeta.projectId
  const prevIndex = prevActive ? prevOrder.indexOf(prevActive.id) : -1
  const nextIndex = prevOrder.indexOf(id)
  if (sameProject && prevIndex >= 0 && nextIndex >= 0 && prevIndex !== nextIndex) {
    const direction = nextIndex > prevIndex ? 1 : -1
    return [
      panel.animate(
        [
          { transform: `translate3d(${String(direction * 10)}px, 0, 0)` },
          { transform: 'translate3d(0, 0, 0)' },
        ],
        { duration: 180, easing: APPLE_PANEL_EASE },
      ),
    ]
  }
  return []
}

/** 标签的 React 父节点始终不变，分屏只改变稳定宿主的网格位置。 */
export function WorkTabPanels() {
  const tabs = useWorkTabs()
  const state = useWorkspaceTabs()
  const source = useOptionalSourceControlTabs()
  const snapshot = useWorkspaceSnapshot()
  const store = useWorkspaceStore()
  const surface = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  const [surfaceWidth, setSurfaceWidth] = useState(1000)
  const surfaceWidthRef = useRef(1000)
  const splitActiveRef = useRef(false)
  const resizingSplitRef = useRef(false)
  const geometry = useRef(new Map<string, DOMRect>())
  const animations = useRef<Animation[]>([])
  const previousSplitVisibleRef = useRef(false)
  const previousTabOrderRef = useRef<readonly string[]>([])
  const previousActiveTabRef = useRef<{ readonly id: string; readonly projectId: string } | null>(
    null,
  )
  const [mounted, setMounted] = useState<ReadonlySet<string>>(new Set())
  const active = tabs.find(tab => tab.active)
  const ids = JSON.stringify(tabs.map(tab => tab.id))
  const activeId = active?.id ?? null
  const activeGroup = state?.splitGroups.find(
    group =>
      activeId !== null &&
      group.tabs.includes(activeId) &&
      group.tabs.every(id => tabs.some(tab => tab.id === id)),
  )
  const split = activeGroup?.tabs ?? null
  splitActiveRef.current = split !== null
  const rawActiveTab = tabs.find(tab => tab.rawActive ?? tab.active)
  const rawActiveId = rawActiveTab?.id ?? null
  const currentSelectedProjectId =
    store.selectedProject?.()?.id ?? snapshot.selectedProjectId ?? null
  const tabSpaces = resolveTabSpacesForPanels(tabs, snapshot)
  const { visualTabs } = resolveVisualGroupTabs({
    tabs,
    order: state?.tabOrder ?? [],
    projects: tabSpaces,
    selectedProjectId: currentSelectedProjectId ?? undefined,
    splitGroups: state?.splitGroups ?? [],
  })
  const visualGroupTabIds = visualTabs.map(tab => tab.id)
  const visualGroupKey = JSON.stringify(visualGroupTabIds)
  const navigation = `${snapshot.activeView}:${rawActiveId ?? ''}`
  const previousNavigation = useRef<PreviousTabNavigation>({
    navigation: '',
    rawId: null,
    rawKind: null,
    rawProjectId: null,
    selectedProjectId: null,
    group: null,
    allTabIds: new Set(),
    visualGroupTabIds: [],
    ephemeralTabs: [],
  })
  useLayoutEffect(() => {
    const before = previousNavigation.current
    // 未发首条消息的空白会话在发送中短暂入栏，若发送失败退回草稿态仍处于选中与打开状态，绝不误判为关闭标签并强行切走。
    const revertedBlankSession =
      before.rawKind === 'session' &&
      before.rawId !== null &&
      snapshot.selectedSessionId === before.rawId &&
      (snapshot.openedSessionIds ?? []).includes(before.rawId) &&
      snapshot.activeView === 'conversation' &&
      (snapshot.sessions ?? []).some(session => session.sessionId === before.rawId)
    const removedRaw =
      before.rawId !== null && !revertedBlankSession && !tabs.some(tab => tab.id === before.rawId)
    const survivor =
      removedRaw && before.group ? tabs.find(tab => before.group!.includes(tab.id)) : undefined
    const currentEphemeralTabs = tabs
      .filter(tab => EPHEMERAL_TAB_KINDS.has(tab.kind))
      .map(tab => ({ id: tab.id, kind: tab.kind, projectId: tab.projectId }))
    const removedEphemeralForView =
      !removedRaw &&
      before.rawId === null &&
      rawActiveId === null &&
      EPHEMERAL_TAB_KINDS.has(snapshot.activeView as WorkTab['kind'])
        ? before.ephemeralTabs.findLast(
            prev =>
              prev.kind === snapshot.activeView &&
              !currentEphemeralTabs.some(cur => cur.id === prev.id),
          )
        : undefined
    previousNavigation.current = {
      navigation,
      rawId: rawActiveId,
      rawKind: rawActiveTab?.kind ?? null,
      rawProjectId: rawActiveTab?.projectId ?? null,
      selectedProjectId: currentSelectedProjectId,
      group: split,
      allTabIds: new Set(tabs.map(tab => tab.id)),
      visualGroupTabIds,
      ephemeralTabs: currentEphemeralTabs,
    }
    for (const group of state?.splitGroups ?? []) {
      for (const id of group.tabs) if (!tabs.some(tab => tab.id === id)) state?.removeTab(id)
    }
    if (survivor) {
      survivor.navigate?.()
      state?.focus(survivor.id)
      return
    }
    // 统一按顶栏从左到右视觉顺序决定关闭后的落点：优先左邻，首位则右邻；仅在当前分组已无任何标签时才进入欢迎态。
    const fallback = resolveCloseFallbackTab({
      before,
      tabs,
      rawActiveTab,
      currentSelectedProjectId,
      activeView: snapshot.activeView,
      snapshotSelectedProjectId: snapshot.selectedProjectId ?? null,
      removedRaw,
      removedEphemeralForView,
    })
    if (fallback.action === 'select') {
      fallback.tab.select()
      state?.focus(fallback.tab.id)
      return
    }
    if (fallback.action === 'welcome') {
      store.enterNewSessionWelcome(fallback.projectId)
      state?.focus(null)
      return
    }
    if (
      before.navigation !== navigation ||
      (before.group !== null && split === null) ||
      (state?.focusedTabId === null && rawActiveId !== null)
    )
      state?.focus(rawActiveId)
  }, [navigation, ids, visualGroupKey, split, state?.focusedTabId])
  useEffect(() => {
    const element = surface.current
    if (!element) return
    let frame = 0
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      const width = entry.contentRect.width
      surfaceWidthRef.current = width
      setNarrow(width < 720)
      // 单窗格不依赖分屏最小比例，避免侧栏 420ms 动画期间每帧触发整棵工作区重渲染。
      if (!splitActiveRef.current || frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (splitActiveRef.current) setSurfaceWidth(Math.round(surfaceWidthRef.current))
      })
    })
    observer.observe(element)
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [])
  useEffect(() => {
    if (split !== null) {
      const measured = surface.current?.clientWidth || surfaceWidthRef.current
      if (measured > 0) setSurfaceWidth(Math.round(measured))
    }
  }, [split !== null])
  const focused = activeId
  const shown =
    split === null
      ? activeId === null
        ? []
        : [activeId]
      : narrow
        ? [focused ?? split[0]]
        : [...split]
  const shownKey = JSON.stringify(shown)
  useEffect(() => {
    setMounted(
      current => new Set([...current].filter(id => tabs.some(tab => tab.id === id)).concat(shown)),
    )
  }, [shownKey, ids])
  useEffect(() => {
    const host = surface.current
    if (!host) return
    const observer = new ResizeObserver(() => {
      if (!host.hasAttribute('data-drop-side') && !resizingSplitRef.current) return
      for (const panel of host.querySelectorAll<HTMLElement>(
        ':scope > [data-work-panel]:not([hidden])',
      ))
        geometry.current.set(panel.dataset.workPanel!, panel.getBoundingClientRect())
    })
    for (const panel of host.querySelectorAll<HTMLElement>(
      ':scope > [data-work-panel]:not([hidden])',
    ))
      observer.observe(panel)
    return () => {
      observer.disconnect()
    }
  }, [shownKey])
  const splitVisible = split !== null && !narrow
  const minimumRatio = Math.min(0.45, 320 / Math.max(1, surfaceWidth - 8))
  const clampRatio = (value: number) => Math.max(minimumRatio, Math.min(1 - minimumRatio, value))
  const ratio = clampRatio(activeGroup?.ratio ?? 0.5)
  const tabOrderSnapshot = visualGroupTabIds
  const activeTabMeta = active ? { id: active.id, projectId: active.projectId } : null
  useLayoutEffect(() => {
    const host = surface.current
    if (!host) return
    const panels = [
      ...host.querySelectorAll<HTMLElement>(':scope > [data-work-panel]:not([hidden])'),
    ]
    const previous = geometry.current
    const prevSplit = previousSplitVisibleRef.current
    const prevOrder = previousTabOrderRef.current
    const prevActive = previousActiveTabRef.current
    previousSplitVisibleRef.current = splitVisible
    previousTabOrderRef.current = tabOrderSnapshot
    previousActiveTabRef.current = activeTabMeta

    for (const animation of animations.current) animation.cancel()
    animations.current = []
    const next = new Map<string, DOMRect>()
    for (const panel of panels) {
      next.set(panel.dataset.workPanel!, panel.getBoundingClientRect())
    }
    const reduced =
      typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
    const splitToggled = prevSplit !== splitVisible
    const movedOrResized = panels.some(panel => {
      const id = panel.dataset.workPanel!
      const before = previous.get(id)
      const bounds = next.get(id)
      return (
        before !== undefined &&
        bounds !== undefined &&
        (Math.abs(before.width - bounds.width) > 1 || Math.abs(before.x - bounds.x) > 1)
      )
    })
    const isGeometricSplitTransition = splitToggled || movedOrResized

    if (!reduced && previous.size > 0) {
      if (isGeometricSplitTransition) {
        animations.current = animateSplitPanels({ panels, previous, next })
      } else if (panels.length === 1) {
        animations.current = animateSinglePanelSwitch({
          panel: panels[0]!,
          previous,
          prevOrder,
          prevActive,
          activeTabMeta,
        })
      }
    }

    geometry.current = next
    // 仅在真正发生分屏几何变化时设置 data-layout-moving，普通切标签不遮挡内置浏览器原生视口。
    if (isGeometricSplitTransition && animations.current.length > 0) {
      host.dataset.layoutMoving = 'true'
      const running = animations.current
      void Promise.allSettled(running.map(animation => animation.finished)).then(() => {
        if (animations.current === running) delete host.dataset.layoutMoving
      })
    } else delete host.dataset.layoutMoving
  }, [shownKey, splitVisible])
  useEffect(
    () => () => {
      for (const animation of animations.current) animation.cancel()
    },
    [],
  )
  const handleSplitResizeStateChange = useCallback((resizing: boolean) => {
    resizingSplitRef.current = resizing
    if (!resizing) {
      // 下一次分屏/合并应从调整后的可见尺寸出发。
      for (const panel of surface.current?.querySelectorAll<HTMLElement>(
        ':scope > [data-work-panel]:not([hidden])',
      ) ?? [])
        geometry.current.set(panel.dataset.workPanel!, panel.getBoundingClientRect())
    }
  }, [])
  const mergeActiveSplit = useCallback(() => {
    if (!activeGroup) return
    const targetId = activeGroup.tabs.includes(state?.focusedTabId ?? '')
      ? state!.focusedTabId!
      : (activeId ?? activeGroup.tabs[0])
    tabs.find(tab => tab.id === targetId)?.navigate?.()
    state?.merge(targetId)
  }, [activeGroup, activeId, state, tabs])
  const render = (tab: WorkTab, visible: boolean) => {
    if (tab.kind === 'session')
      return (
        <SessionScope.Provider value={tab.id}>
          <ConversationMain
            placement="main"
            visibility={visible ? 'foreground' : 'hidden'}
            selectionRevision={0}
          />
        </SessionScope.Provider>
      )
    if (tab.kind === 'browser')
      return (
        <BrowserPanel
          tabId={tab.id.slice('browser:'.length)}
          placement="main"
          visibility={visible ? 'foreground' : 'hidden'}
          selectionRevision={0}
        />
      )
    if (tab.kind === 'file')
      return (
        <FileDocumentScope path={tab.description}>
          <FileViewer />
        </FileDocumentScope>
      )
    if (tab.kind === 'diff') {
      const diff = source?.openedDiffs.find(
        item => tab.id === `diff:${tab.projectId}:${diffKey(item)}`,
      )
      return diff ? <SourceControlView document={diff} /> : null
    }
    if (tab.kind === 'ssh')
      return state?.sshGroup?.render(tab.id.slice('ssh:'.length), visible, tab.active)
    if (tab.kind === 'acp')
      return state?.acpGroup?.render(tab.id.slice('acp:'.length), visible, tab.active)
    if (tab.kind === 'command-watch')
      return state?.commandWatchGroup?.render(tab.id.slice('watch:'.length), visible)
    if (tab.kind === 'trajectory')
      return state?.trajectoryGroup?.render(tab.id.slice('trajectory:'.length), visible)
    if (tab.kind === 'subagent-watch')
      return state?.subagentWatchGroup?.render(tab.id.slice('subagent:'.length), visible)
    for (const group of state?.terminalGroups ?? []) {
      const terminal = group.tabs.find(
        item => `terminal:${group.projectAccessId}:${item.key}` === tab.id,
      )
      if (terminal) return group.render?.(terminal.key, visible)
    }
    return null
  }
  const activeTab = tabs.find(tab => tab.id === activeId)
  const isCanvasDirect =
    !splitVisible && activeTab !== undefined && CANVAS_DIRECT_TAB_KINDS.has(activeTab.kind)
  const available =
    [
      'conversation',
      'trajectory',
      'files',
      'terminal',
      'browser',
      'changes',
      'connections',
      'acp',
      'command-watch',
      'subagent-watch',
    ].includes(snapshot.activeView) && shown.length > 0
  return (
    <div
      ref={surface}
      id={available ? 'session-workspace' : undefined}
      className={available ? 'island main-island workbench-surface' : 'workbench-surface'}
      data-workbench-split={splitVisible || undefined}
      data-canvas-direct={available && isCanvasDirect ? 'true' : undefined}
      style={
        splitVisible
          ? {
              gridTemplateColumns: `minmax(0, ${ratio}fr) var(--window-gap) minmax(0, ${1 - ratio}fr)`,
            }
          : undefined
      }
      hidden={!available}
      aria-label="工作标签内容"
    >
      {tabs
        .filter(
          tab =>
            mounted.has(tab.id) ||
            shown.includes(tab.id) ||
            ['terminal', 'ssh', 'acp'].includes(tab.kind),
        )
        .map(tab => {
          const visible = available && shown.includes(tab.id)
          const splitIndex = splitVisible ? shown.indexOf(tab.id) : -1
          let splitPane: 'left' | 'right' | undefined
          if (splitIndex === 0) splitPane = 'left'
          else if (splitIndex === 1) splitPane = 'right'
          return (
            <section
              key={tab.id}
              className={`workspace-island-content work-tab-panel${split !== null && !narrow ? ' island' : ''}`}
              hidden={!visible}
              inert={!visible}
              data-work-panel={tab.id}
              data-split-pane={splitPane}
              data-focused={focused === tab.id || undefined}
              style={{ gridColumn: splitVisible ? splitIndex * 2 + 1 : 1 }}
              aria-label={tab.title}
              onPointerDownCapture={() => {
                if (!tab.active) tab.select()
                else state?.focus(tab.id)
              }}
              onFocusCapture={() => {
                if (!tab.active) tab.select()
                else state?.focus(tab.id)
              }}
            >
              {render(tab, visible)}
            </section>
          )
        })}
      {splitVisible && (
        <WorkbenchSplitDivider
          surfaceRef={surface}
          ratio={ratio}
          minimumRatio={minimumRatio}
          clampRatio={clampRatio}
          onRatioChange={next => {
            state?.setSplitRatio(next)
          }}
          onMergeSplit={mergeActiveSplit}
          onResizeStateChange={handleSplitResizeStateChange}
        />
      )}
    </div>
  )
}
