/**
 * 主区与右侧浮岛统一宿主：在同一棵稳定的 React 实例树中调度中央与右侧浮岛，
 * 位置切换仅更新容器网格语义和可见性，不销毁重建编辑器、对话或终端等有状态子树。
 * 运行在 renderer；持有右侧栏目切换的纯位移 WAAPI 动画句柄与系统减少动态监听，卸载时统一释放。
 */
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
  ModeContribution,
} from '../../../../plugins/registry.ts'
import { useWorkTabs } from '../../../../features/workspace-tabs/useWorkTabs.ts'
import { WorkTabPanels } from '../../../../features/workspace-tabs/WorkTabPanels.tsx'
import { RightIslandTabs } from '../rightpanel/index.tsx'

const RESOURCE_HOST_ISLAND_IDS = new Set([
  'conversation',
  'trajectory',
  'files',
  'changes',
  'browser',
])
const EXCLUDED_RIGHT_ISLAND_IDS = new Set(['conversation', 'terminal', 'browser'])

interface MainPanelSnapshot {
  readonly activeView: string
  readonly informationCollapsed: boolean
  readonly activeRightIslandId: string | null
  readonly rightIslandsInitialized: boolean
  readonly selectedSessionId: string | null
  readonly selectedProjectId: string | null
  readonly rightIslandSelectionRequest: {
    readonly islandId: string
    readonly revision: number
  } | null
}

interface ResolvedIslandSlots {
  readonly mainIsland: IslandContribution | undefined
  readonly rightIslands: readonly IslandContribution[]
  readonly defaultRight: IslandContribution | undefined
  readonly activeRight: IslandContribution | undefined
}

interface IslandHostPresentation {
  readonly isMain: boolean
  readonly isRight: boolean
  readonly isParked: boolean
  readonly placement: IslandPlacement
  readonly visibility: IslandVisibility
  readonly sectionId: string | undefined
  readonly role: 'tabpanel' | undefined
  readonly className: string
  readonly ariaLabel: string | undefined
  readonly isCanvasDirect: boolean
  readonly hidden: boolean
  readonly inert: boolean
  readonly dataPlacement: 'main' | 'right' | 'parked'
  readonly selectionRevision: number
}

function resolveIslandScopeKey(
  island: IslandContribution,
  sessionId: string | null,
  projectId: string | null,
): string {
  if (island.scope === 'session') return sessionId ?? 'no-session'
  if (island.scope === 'project') return projectId ?? 'no-project'
  return 'window'
}

function resolveIslandSlots(
  modes: readonly ModeContribution[],
  islands: readonly IslandContribution[],
  snapshot: MainPanelSnapshot,
): ResolvedIslandSlots {
  const mode = modes.find(item => item.id === snapshot.activeView)
  const islandById = new Map(islands.map(island => [island.id, island]))

  const mainCandidate = islandById.get(mode?.mainIslandId ?? '')
  const mainIsland = mainCandidate?.placements.includes('main') ? mainCandidate : undefined

  const rightIslands = islands.filter(
    island =>
      island.placements.includes('right') &&
      !island.contextual &&
      !EXCLUDED_RIGHT_ISLAND_IDS.has(island.id),
  )

  const defaultRightCandidate = islandById.get(mode?.defaultRightIslandId ?? '')
  const defaultRight =
    defaultRightCandidate?.placements.includes('right') && !defaultRightCandidate.contextual
      ? defaultRightCandidate
      : undefined

  const requestedCandidate = islandById.get(snapshot.activeRightIslandId ?? '')
  const requestedRight =
    requestedCandidate &&
    (rightIslands.includes(requestedCandidate) || requestedCandidate.contextual)
      ? requestedCandidate
      : undefined

  const preferredRequested = requestedRight?.id === mainIsland?.id ? undefined : requestedRight
  const preferredDefault = defaultRight?.id === mainIsland?.id ? undefined : defaultRight
  const activeRight =
    preferredRequested ??
    preferredDefault ??
    rightIslands.find(island => island.id !== mainIsland?.id)

  return { mainIsland, rightIslands, defaultRight, activeRight }
}

function resolveIslandHostPresentation(options: {
  readonly island: IslandContribution
  readonly mainIsland: IslandContribution | undefined
  readonly activeRight: IslandContribution | undefined
  readonly hasActiveTab: boolean
  readonly compact: boolean
  readonly snapshot: MainPanelSnapshot
}): IslandHostPresentation {
  const { island, mainIsland, activeRight, hasActiveTab, compact, snapshot } = options
  const isResourceHost = RESOURCE_HOST_ISLAND_IDS.has(island.id)
  const showsSshTab =
    island.id === 'connections' && snapshot.activeView === 'connections' && hasActiveTab
  const showsAcpTab = island.id === 'acp' && snapshot.activeView === 'acp' && hasActiveTab
  // 只读命令与子代理观察标签完全由 WorkTabPanels 宿主呈现，避免激活 terminal 浮岛时顺带拉起空交互终端 PTY。
  const showsCommandWatchTab =
    island.id === 'terminal' &&
    (snapshot.activeView === 'command-watch' || snapshot.activeView === 'subagent-watch')

  const isMain =
    island.id === mainIsland?.id &&
    !(hasActiveTab && isResourceHost) &&
    !showsSshTab &&
    !showsAcpTab &&
    !showsCommandWatchTab
  const isRight = !isMain && island.id === activeRight?.id
  const isParked = !isMain && !isRight

  let placement: IslandPlacement = 'main'
  if (!isMain && island.placements.includes('right')) {
    placement = 'right'
  }

  let sectionId: string | undefined
  let className = 'island workspace-island workspace-island--parked'
  let ariaLabel: string | undefined
  let dataPlacement: 'main' | 'right' | 'parked' = 'parked'

  if (isMain) {
    sectionId = 'session-workspace'
    className = 'island workspace-island main-island'
    ariaLabel = island.ariaLabel ?? island.label
    dataPlacement = 'main'
  } else if (isRight) {
    sectionId = 'session-inspector'
    className = island.className
      ? `island workspace-island info-island ${island.className}`
      : 'island workspace-island info-island'
    ariaLabel = activeRight?.ariaLabel ?? activeRight?.label
    dataPlacement = 'right'
  }

  const visibility: IslandVisibility = isMain || (isRight && !compact) ? 'foreground' : 'hidden'
  const isCanvasDirect =
    isMain &&
    (island.id === 'conversation' || island.id === 'acp') &&
    snapshot.activeView !== 'trajectory'
  const selectionRevision =
    snapshot.rightIslandSelectionRequest?.islandId === island.id
      ? snapshot.rightIslandSelectionRequest.revision
      : 0

  return {
    isMain,
    isRight,
    isParked,
    placement,
    visibility,
    sectionId,
    role: isRight && !island.contextual ? 'tabpanel' : undefined,
    className,
    ariaLabel,
    isCanvasDirect,
    hidden: isParked || (isRight && compact) || (hasActiveTab && island.id === 'terminal'),
    inert: isParked || (isRight && (compact || snapshot.informationCollapsed)),
    dataPlacement,
    selectionRevision,
  }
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
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (reducedMotion.matches) return
    const content = document.querySelector<HTMLElement>(
      '.info-island:not([hidden]) > .workspace-island-content',
    )
    if (content === null || typeof content.animate !== 'function') return

    const order = orderRef.current
    const prevIndex = order.indexOf(previousId)
    const nextIndex = order.indexOf(activeRightId)
    let offsetPx = 0
    if (prevIndex >= 0 && nextIndex >= 0 && prevIndex !== nextIndex) {
      offsetPx = nextIndex > prevIndex ? 6 : -6
    }

    // 仅使用纯位移过渡，禁止在毛玻璃浮岛内容容器上触发 opacity < 1 的 Backdrop Root 截断。
    const animation = content.animate(
      [
        { transform: `translate3d(${String(offsetPx)}px, 0, 0)` },
        { transform: 'translate3d(0, 0, 0)' },
      ],
      { duration: 170, easing: 'cubic-bezier(0.2, 0.9, 0.2, 1)' },
    )
    const handleMotionChange = () => {
      if (reducedMotion.matches) animation.cancel()
    }
    reducedMotion.addEventListener('change', handleMotionChange)
    return () => {
      animation.cancel()
      reducedMotion.removeEventListener('change', handleMotionChange)
    }
  }, [activeRightId])
}

function IslandHostSection({
  island,
  presentation,
  rightIslands,
  activeRight,
  mainIslandId,
  scopeKey,
}: {
  readonly island: IslandContribution
  readonly presentation: IslandHostPresentation
  readonly rightIslands: readonly IslandContribution[]
  readonly activeRight: IslandContribution | undefined
  readonly mainIslandId: string | undefined
  readonly scopeKey: string
}) {
  const View = island.component
  return (
    <section
      id={presentation.sectionId}
      role={presentation.role}
      className={presentation.className}
      data-canvas-direct={presentation.isCanvasDirect ? 'true' : undefined}
      aria-label={presentation.ariaLabel}
      hidden={presentation.hidden}
      inert={presentation.inert}
      data-placement={presentation.dataPlacement}
    >
      {presentation.isRight && !island.contextual && (
        <div className="workspace-island-toolbar">
          <RightIslandTabs
            islands={rightIslands}
            activeIsland={activeRight}
            mainIslandId={mainIslandId}
          />
        </div>
      )}
      <div className="workspace-island-content" data-placement={presentation.placement}>
        <PluginBoundary key={scopeKey} name={island.label}>
          <View
            placement={presentation.placement}
            visibility={presentation.visibility}
            selectionRevision={presentation.selectionRevision}
          />
        </PluginBoundary>
      </div>
    </section>
  )
}

function MainPanelFallbacks({
  mainIsland,
  activeRight,
  hasActiveTab,
}: {
  readonly mainIsland: IslandContribution | undefined
  readonly activeRight: IslandContribution | undefined
  readonly hasActiveTab: boolean
}) {
  return (
    <>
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

/**
 * 主区与右侧浮岛宿主组件：维护单棵稳定浮岛树，并协同 WorkTabPanels 与右侧导航标签。
 */
export function MainPanel() {
  const workTabs = useWorkTabs()
  const hasActiveTab = workTabs.some(tab => tab.active)
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSelector<MainPanelSnapshot>(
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

  const { mainIsland, rightIslands, defaultRight, activeRight } = resolveIslandSlots(
    modes,
    islands,
    snapshot,
  )

  const firstRightIslandId = rightIslands[0]?.id
  const rightIslandOrder = rightIslands.map(island => island.id)
  useRightIslandTabTransition(activeRight?.id, rightIslandOrder)

  useEffect(() => {
    if (!snapshot.rightIslandsInitialized) {
      store.initializeRightIsland(defaultRight?.id ?? firstRightIslandId ?? null)
    }
  }, [defaultRight?.id, firstRightIslandId, snapshot.rightIslandsInitialized, store])

  const renderedIslands = islands.filter(island => {
    const isInstantiated =
      island.id === mainIsland?.id ||
      island.id === activeRight?.id ||
      island.preserveWhenHidden === true
    if (!isInstantiated || island.id === 'browser') return false
    return !(hasActiveTab && RESOURCE_HOST_ISLAND_IDS.has(island.id))
  })

  return (
    <>
      <WorkTabPanels />
      {renderedIslands.map(island => {
        const presentation = resolveIslandHostPresentation({
          island,
          mainIsland,
          activeRight,
          hasActiveTab,
          compact,
          snapshot,
        })
        const scopeKey = resolveIslandScopeKey(
          island,
          snapshot.selectedSessionId,
          snapshot.selectedProjectId,
        )
        return (
          // 外层浮岛按贡献键稳定挂载，避免切换会话时销毁重建 backdrop-filter 表面与右侧标签栏。
          <IslandHostSection
            key={String(contributionKey(island))}
            island={island}
            presentation={presentation}
            rightIslands={rightIslands}
            activeRight={activeRight}
            mainIslandId={mainIsland?.id}
            scopeKey={scopeKey}
          />
        )
      })}
      <MainPanelFallbacks
        mainIsland={mainIsland}
        activeRight={activeRight}
        hasActiveTab={hasActiveTab}
      />
    </>
  )
}
