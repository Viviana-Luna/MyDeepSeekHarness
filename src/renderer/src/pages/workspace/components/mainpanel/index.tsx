import { useEffect, useLayoutEffect, useRef } from 'react'
import { useWorkspaceStore } from '../../../../hooks/useWorkspace.ts'
import { shallowEqual, useWorkspaceSelector } from '../../../../hooks/useWorkspaceSelector.ts'
import { useCompactInformation } from '../../../../hooks/useCompactInformation.ts'
import {
  contributionKey,
  PluginBoundary,
  useIslands,
  useModes,
} from '../../../../plugins/react.tsx'
import type {
  IslandContribution,
  IslandPlacement,
  IslandVisibility,
} from '../../../../plugins/registry.ts'
import { useWorkTabs } from '../../../../features/workspace-tabs/useWorkTabs.ts'
import { WorkTabPanels } from '../../../../features/workspace-tabs/WorkTabPanels.tsx'
import { RightIslandTabs } from '../rightpanel/index.tsx'

function scopeKey(
  island: IslandContribution,
  sessionId: string | null,
  projectId: string | null,
): string {
  if (island.scope === 'session') return sessionId ?? 'no-session'
  if (island.scope === 'project') return projectId ?? 'no-project'
  return 'window'
}

function useRightIslandTabTransition(
  activeRightId: string | undefined,
  rightIslandOrder: readonly string[],
): void {
  const previousRightIdRef = useRef<string | undefined>(activeRightId)
  const orderRef = useRef<readonly string[]>(rightIslandOrder)
  orderRef.current = rightIslandOrder
  useLayoutEffect(() => {
    const previousId = previousRightIdRef.current
    previousRightIdRef.current = activeRightId
    if (previousId === undefined || activeRightId === undefined || previousId === activeRightId) {
      return
    }
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (motion.matches) return
    const content = document.querySelector<HTMLElement>(
      '.info-island:not([hidden]) > .workspace-island-content',
    )
    if (content === null || typeof content.animate !== 'function') return
    const order = orderRef.current
    const prevIndex = order.indexOf(previousId)
    const nextIndex = order.indexOf(activeRightId)
    let offset = 0
    if (prevIndex >= 0 && nextIndex >= 0 && prevIndex !== nextIndex) {
      offset = nextIndex > prevIndex ? 6 : -6
    }
    // 仅施加纯位移过渡，避免在包裹对话等毛玻璃视图的 .workspace-island-content 上触发 Backdrop Root。
    const animation = content.animate(
      [
        { transform: `translate3d(${String(offset)}px, 0, 0)` },
        { transform: 'translate3d(0, 0, 0)' },
      ],
      { duration: 170, easing: 'cubic-bezier(0.2, 0.9, 0.2, 1)' },
    )
    const onMotionChange = () => {
      if (motion.matches) animation.cancel()
    }
    motion.addEventListener('change', onMotionChange)
    return () => {
      animation.cancel()
      motion.removeEventListener('change', onMotionChange)
    }
  }, [activeRightId])
}

/**
 * 主区和右侧共用这一棵稳定实例树。位置变化只改外壳的网格位置与呈现属性，
 * 不把文件编辑器、对话或终端搬到另一个 React 父节点。
 */
export function MainPanel() {
  const workTabs = useWorkTabs()
  const hasActiveTab = workTabs.some(tab => tab.active)
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSelector(
    state => ({
      activeView: state.activeView,
      informationCollapsed: state.informationCollapsed,
      activeRightIslandId: state.activeRightIslandId,
      rightIslandsInitialized: state.rightIslandsInitialized,
      selectedSessionId: state.selectedSessionId,
      selectedProjectId: state.selectedProjectId,
      rightIslandSelectionRequest: state.rightIslandSelectionRequest,
    }),
    shallowEqual,
  )
  const compact = useCompactInformation()
  const modes = useModes()
  const islands = useIslands()
  const mode = modes.find(item => item.id === snapshot.activeView)
  const islandById = new Map(islands.map(island => [island.id, island]))
  const mainCandidate = islandById.get(mode?.mainIslandId ?? '')
  const mainIsland = mainCandidate?.placements.includes('main') ? mainCandidate : undefined
  const rightIslands = islands.filter(
    island =>
      island.placements.includes('right') &&
      !island.contextual &&
      !['conversation', 'terminal', 'browser'].includes(island.id),
  )
  const defaultRightCandidate = islandById.get(mode?.defaultRightIslandId ?? '')
  const defaultRight =
    defaultRightCandidate?.placements.includes('right') && !defaultRightCandidate.contextual
      ? defaultRightCandidate
      : undefined
  const requestedRightCandidate = islandById.get(snapshot.activeRightIslandId ?? '')
  const requestedRight =
    requestedRightCandidate &&
    (rightIslands.includes(requestedRightCandidate) || requestedRightCandidate.contextual)
      ? requestedRightCandidate
      : undefined
  const activeRight =
    (requestedRight?.id === mainIsland?.id ? undefined : requestedRight) ??
    (defaultRight?.id === mainIsland?.id ? undefined : defaultRight) ??
    rightIslands.find(island => island.id !== mainIsland?.id)

  const firstRightIslandId = rightIslands[0]?.id
  const rightIslandOrder = rightIslands.map(island => island.id)
  useRightIslandTabTransition(activeRight?.id, rightIslandOrder)
  useEffect(() => {
    if (!snapshot.rightIslandsInitialized) {
      store.initializeRightIsland(defaultRight?.id ?? firstRightIslandId ?? null)
    }
  }, [defaultRight?.id, firstRightIslandId, snapshot.rightIslandsInitialized, store])

  const instantiated = islands.filter(
    island =>
      island.id === mainIsland?.id ||
      island.id === activeRight?.id ||
      island.preserveWhenHidden === true,
  )

  return (
    <>
      <WorkTabPanels />
      {instantiated
        .filter(
          island =>
            island.id !== 'browser' &&
            !(
              hasActiveTab &&
              ['conversation', 'trajectory', 'files', 'changes', 'browser'].includes(island.id)
            ),
        )
        .map(island => {
          const resourceHost = [
            'conversation',
            'trajectory',
            'files',
            'changes',
            'browser',
          ].includes(island.id)
          const showsSshTab =
            island.id === 'connections' && snapshot.activeView === 'connections' && hasActiveTab
          const showsAcpTab = island.id === 'acp' && snapshot.activeView === 'acp' && hasActiveTab
          // 只读命令观察标签完全由 WorkTabPanels 宿主呈现，避免激活 terminal 浮岛时顺带自动拉起空交互终端 PTY。
          const showsCommandWatchTab =
            island.id === 'terminal' && snapshot.activeView === 'command-watch'
          const main =
            island.id === mainIsland?.id &&
            !(hasActiveTab && resourceHost) &&
            !showsSshTab &&
            !showsAcpTab &&
            !showsCommandWatchTab
          const right = !main && island.id === activeRight?.id
          const placement: IslandPlacement = main
            ? 'main'
            : island.placements.includes('right')
              ? 'right'
              : 'main'
          const visibility: IslandVisibility = main || (right && !compact) ? 'foreground' : 'hidden'
          const View = island.component
          const parked = !main && !right
          const isCanvasDirect =
            main &&
            (island.id === 'conversation' || island.id === 'acp') &&
            snapshot.activeView !== 'trajectory'
          const islandScope = scopeKey(
            island,
            snapshot.selectedSessionId,
            snapshot.selectedProjectId,
          )
          return (
            // 外层浮岛仅按贡献键挂载，避免切会话时销毁重建 backdrop-filter 玻璃表面与右栏标签头。
            <section
              key={String(contributionKey(island))}
              id={main ? 'session-workspace' : right ? 'session-inspector' : undefined}
              role={right && !island.contextual ? 'tabpanel' : undefined}
              className={`island workspace-island${main ? ' main-island' : right ? ` info-island${island.className ? ` ${island.className}` : ''}` : ' workspace-island--parked'}`}
              data-canvas-direct={isCanvasDirect ? 'true' : undefined}
              aria-label={
                main
                  ? (island.ariaLabel ?? island.label)
                  : right
                    ? (activeRight?.ariaLabel ?? activeRight?.label)
                    : undefined
              }
              hidden={parked || (right && compact) || (hasActiveTab && island.id === 'terminal')}
              inert={parked || (right && (compact || snapshot.informationCollapsed))}
              data-placement={main ? 'main' : right ? 'right' : 'parked'}
            >
              {right && !island.contextual && (
                <div className="workspace-island-toolbar">
                  <RightIslandTabs
                    islands={rightIslands}
                    activeIsland={activeRight}
                    mainIslandId={mainIsland?.id}
                  />
                </div>
              )}
              <div className="workspace-island-content" data-placement={placement}>
                <PluginBoundary key={islandScope} name={island.label}>
                  <View
                    placement={placement}
                    visibility={visibility}
                    selectionRevision={
                      snapshot.rightIslandSelectionRequest?.islandId === island.id
                        ? snapshot.rightIslandSelectionRequest.revision
                        : 0
                    }
                  />
                </PluginBoundary>
              </div>
            </section>
          )
        })}
      {mainIsland?.id === 'browser' && !hasActiveTab && (
        <main className="island main-island">
          <section className="workspace-view workspace-empty">
            <strong>没有打开的网页</strong>
            <p>从顶部新建菜单打开浏览器标签。</p>
          </section>
        </main>
      )}
      {mainIsland === undefined && (
        <main className="island main-island">
          <section role="alert" className="workspace-empty">
            <strong>当前模式暂时不可用</strong>
            <p>它引用的中央浮岛尚未加载。</p>
          </section>
        </main>
      )}
      {activeRight === undefined && (
        <aside className="island info-island">
          <section role="status" className="workspace-empty">
            <strong>没有可用的右侧浮岛</strong>
          </section>
        </aside>
      )}
    </>
  )
}
