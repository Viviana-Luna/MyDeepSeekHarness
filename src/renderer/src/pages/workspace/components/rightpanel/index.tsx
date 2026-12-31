/**
 * 右侧浮岛顶栏导航与快捷操作区：承载可溢出折叠的右侧栏目图标标签、更多菜单，
 * 以及新建浏览器/终端标签页快捷入口（收起右侧浮岛由面板分界线胶囊承接）。
 * 运行在 renderer；持有 ResizeObserver 与溢出菜单状态，卸载时断开观察器。
 */
import { Tooltip } from 'antd'
import { Ellipsis, Globe, TerminalSquare } from 'lucide-react'
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { DESKTOP_TERMINAL_LIMITS } from '../../../../../../shared/terminal.ts'
import { useWorkspaceTabs } from '../../../../features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../../../hooks/useWorkspace.ts'
import type { IslandContribution } from '../../../../plugins/registry.ts'
import { PluginIconView } from '../../../../plugins/react.tsx'
import { AnchoredMenu } from '../../../../shared/ui/AnchoredMenu.tsx'

interface RightIslandTabsProps {
  readonly islands: readonly IslandContribution[]
  readonly activeIsland: IslandContribution | undefined
  readonly mainIslandId: string | undefined
}

interface MeasuredTabWidth {
  readonly id: string
  readonly width: number
}

const MAX_BROWSER_TABS = 12
const FALLBACK_MORE_BUTTON_WIDTH = 28

function computeVisibleRightTabIds(options: {
  readonly widths: readonly MeasuredTabWidth[]
  readonly stripGap: number
  readonly headerGap: number
  readonly fullWidth: number
  readonly moreButtonWidth: number
  readonly activeIslandId: string | undefined
}): string[] {
  const { widths, stripGap, headerGap, fullWidth, moreButtonWidth, activeIslandId } = options
  const totalWidth =
    widths.reduce((sum, tab) => sum + tab.width, 0) + stripGap * Math.max(0, widths.length - 1)
  if (totalWidth <= fullWidth) {
    return widths.map(tab => tab.id)
  }
  const budget = Math.max(
    0,
    fullWidth - (moreButtonWidth || FALLBACK_MORE_BUTTON_WIDTH) - headerGap,
  )
  const selected = widths.find(tab => tab.id === activeIslandId) ?? widths[0]
  const kept = new Set<string>(selected ? [selected.id] : [])
  let used = Math.min(selected?.width ?? 0, budget)
  for (const tab of widths) {
    if (kept.has(tab.id) || used + stripGap + tab.width > budget) continue
    kept.add(tab.id)
    used += stripGap + tab.width
  }
  return widths.filter(tab => kept.has(tab.id)).map(tab => tab.id)
}

function resolveNextRightTabIndex(key: string, currentIndex: number, total: number): number | null {
  if (total <= 0) return null
  if (key === 'Home') return 0
  if (key === 'End') return total - 1
  if (key === 'ArrowRight') return (currentIndex + 1 + total) % total
  if (key === 'ArrowLeft') return (currentIndex - 1 + total) % total
  return null
}

function useRightIslandOverflow(options: {
  readonly activeIslandId: string | undefined
  readonly availableKey: string
}) {
  const { activeIslandId, availableKey } = options
  const headerRef = useRef<HTMLElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const actionsRef = useRef<HTMLDivElement>(null)
  const [visibleIds, setVisibleIds] = useState<string[]>(() =>
    activeIslandId ? [activeIslandId] : [],
  )
  const [menuOpen, setMenuOpen] = useState(false)

  useLayoutEffect(() => {
    const header = headerRef.current
    const strip = stripRef.current
    const actions = actionsRef.current
    if (!header || !strip || !actions) return
    const tabButtons = [...strip.querySelectorAll<HTMLButtonElement>('[data-tab-id]')]
    const measureAndFit = () => {
      if (header.clientWidth === 0) return
      const stripGap = Number.parseFloat(getComputedStyle(strip).gap) || 0
      const headerGap = Number.parseFloat(getComputedStyle(header).gap) || 0
      const widths = tabButtons.map(tab => ({ id: tab.dataset.tabId!, width: tab.scrollWidth }))
      const fullWidth = header.clientWidth - actions.offsetWidth - headerGap
      const next = computeVisibleRightTabIds({
        widths,
        stripGap,
        headerGap,
        fullWidth,
        moreButtonWidth: moreRef.current?.offsetWidth ?? 0,
        activeIslandId,
      })
      if (next.length === widths.length) setMenuOpen(false)
      setVisibleIds(previous => (previous.join('\0') === next.join('\0') ? previous : next))
    }
    measureAndFit()
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measureAndFit)
    observer?.observe(header)
    observer?.observe(actions)
    for (const tabButton of tabButtons) {
      observer?.observe(tabButton)
    }
    return () => {
      observer?.disconnect()
    }
  }, [activeIslandId, availableKey])

  return { headerRef, stripRef, moreRef, actionsRef, visibleIds, menuOpen, setMenuOpen }
}

function useRightIslandCreateActions() {
  const snapshot = useWorkspaceSnapshot()
  const store = useWorkspaceStore()
  const workTabs = useWorkspaceTabs()
  const projects = snapshot.projects ?? []
  const allSpaces = snapshot.workProject ? [snapshot.workProject, ...projects] : projects
  const selectedProject =
    store.selectedProject?.() ??
    (snapshot.selectedProjectId
      ? allSpaces.find(item => item.id === snapshot.selectedProjectId)
      : undefined)
  const terminalOwner =
    selectedProject?.projectAccessId !== undefined
      ? selectedProject
      : allSpaces.find(item => item.projectAccessId !== undefined)
  const terminalAccessId = terminalOwner?.projectAccessId
  const terminalCount =
    workTabs?.terminalGroups?.reduce((count, group) => count + group.tabs.length, 0) ?? 0
  const browserCount = workTabs?.browserTabs?.length ?? 0

  const browserDisabled = !workTabs || browserCount >= MAX_BROWSER_TABS
  const terminalDisabled =
    !workTabs ||
    terminalAccessId === undefined ||
    terminalCount >= DESKTOP_TERMINAL_LIMITS.maxTerminals

  const createBrowserTab = useCallback(() => {
    if (!workTabs || browserCount >= MAX_BROWSER_TABS) return
    const projectId = selectedProject?.id ?? projects[0]?.id ?? 'unassigned'
    workTabs.openBrowser(projectId)
    store.setView('browser')
  }, [browserCount, projects, selectedProject?.id, store, workTabs])

  const createTerminalTab = useCallback(() => {
    if (
      !workTabs ||
      terminalAccessId === undefined ||
      terminalCount >= DESKTOP_TERMINAL_LIMITS.maxTerminals
    ) {
      return
    }
    workTabs.selectTerminalProject(terminalAccessId)
    workTabs.terminalGroups?.find(item => item.projectAccessId === terminalAccessId)?.create?.()
    store.setView('terminal')
  }, [store, terminalAccessId, terminalCount, workTabs])

  return { browserDisabled, terminalDisabled, createBrowserTab, createTerminalTab }
}

function RightIslandQuickActions({
  actionsRef,
  browserDisabled,
  terminalDisabled,
  onCreateBrowser,
  onCreateTerminal,
}: {
  readonly actionsRef: RefObject<HTMLDivElement | null>
  readonly browserDisabled: boolean
  readonly terminalDisabled: boolean
  readonly onCreateBrowser: () => void
  readonly onCreateTerminal: () => void
}) {
  const browserTitle = browserDisabled ? '浏览器标签页数量已达上限' : '新建浏览器标签页'
  const terminalTitle = terminalDisabled ? '请先打开项目工作区或关闭闲置终端' : '新建终端标签页'

  return (
    <div ref={actionsRef} className="right-island-actions">
      <Tooltip
        title={browserTitle}
        placement="bottom"
        trigger={['hover', 'focus']}
        mouseEnterDelay={0.3}
      >
        <button
          className="right-island-action"
          type="button"
          data-right-action="new-browser"
          aria-label="新建浏览器标签页"
          disabled={browserDisabled}
          onClick={onCreateBrowser}
        >
          <Globe size={16} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </Tooltip>
      <Tooltip
        title={terminalTitle}
        placement="bottom"
        trigger={['hover', 'focus']}
        mouseEnterDelay={0.3}
      >
        <button
          className="right-island-action"
          type="button"
          data-right-action="new-terminal"
          aria-label="新建终端标签页"
          disabled={terminalDisabled}
          onClick={onCreateTerminal}
        >
          <TerminalSquare size={16} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  )
}

function RightIslandOverflowControls({
  overflow,
  menuOpen,
  moreRef,
  onToggleMenu,
  onDismiss,
  onSelectIsland,
}: {
  readonly overflow: readonly IslandContribution[]
  readonly menuOpen: boolean
  readonly moreRef: RefObject<HTMLButtonElement | null>
  readonly onToggleMenu: () => void
  readonly onDismiss: () => void
  readonly onSelectIsland: (islandId: string) => void
}) {
  return (
    <>
      {overflow.length > 0 && (
        <button
          ref={moreRef}
          className="right-island-more"
          type="button"
          aria-label="更多右侧栏目"
          title="更多右侧栏目"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={onToggleMenu}
        >
          <Ellipsis size={17} aria-hidden="true" />
        </button>
      )}
      <AnchoredMenu
        open={menuOpen && overflow.length > 0}
        anchorRef={moreRef}
        align="end"
        side="bottom"
        className="right-island-overflow-menu"
        label="更多右侧栏目"
        onDismiss={onDismiss}
      >
        {overflow.map(island => (
          <button
            key={island.id}
            type="button"
            role="menuitem"
            data-island-id={island.id}
            onClick={() => {
              onDismiss()
              onSelectIsland(island.id)
            }}
          >
            {island.label}
          </button>
        ))}
      </AnchoredMenu>
    </>
  )
}

/** 顶部标签只切换已有右侧浮岛，并在右端提供新建浏览器与终端标签页快捷入口。 */
export function RightIslandTabs({ islands, activeIsland, mainIslandId }: RightIslandTabsProps) {
  const store = useWorkspaceStore()
  const { browserDisabled, terminalDisabled, createBrowserTab, createTerminalTab } =
    useRightIslandCreateActions()
  const available = islands.filter(island => island.id !== mainIslandId && !island.contextual)
  const availableKey = available.map(island => island.id).join('\0')
  const { headerRef, stripRef, moreRef, actionsRef, visibleIds, menuOpen, setMenuOpen } =
    useRightIslandOverflow({ activeIslandId: activeIsland?.id, availableKey })

  const dismissMenu = useCallback(() => {
    setMenuOpen(false)
  }, [setMenuOpen])

  const handleTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const currentIndex = available.findIndex(island => island.id === activeIsland?.id)
    const nextIndex = resolveNextRightTabIndex(event.key, currentIndex, available.length)
    if (nextIndex === null) return
    const nextIsland = available[nextIndex]
    if (!nextIsland) return
    event.preventDefault()
    store.selectRightIsland(nextIsland.id)
    // 标签随当前右侧面板挂载；提交后把键盘焦点交还新面板中的选中标签。
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLButtonElement>('.info-island .right-island-tabs [aria-selected="true"]')
        ?.focus()
    })
  }

  const overflow = available.filter(island => !visibleIds.includes(island.id))

  return (
    <header ref={headerRef} className="right-island-header">
      <div
        ref={stripRef}
        className="right-island-tabs"
        role="tablist"
        aria-label="右侧栏目"
        onKeyDown={handleTabListKeyDown}
      >
        {available.map(island => {
          const selected = island.id === activeIsland?.id
          const visible = visibleIds.includes(island.id)
          return (
            <Tooltip
              key={island.id}
              title={island.label}
              placement="bottom"
              trigger={['hover', 'focus']}
              mouseEnterDelay={0.3}
            >
              <button
                type="button"
                role="tab"
                aria-selected={selected}
                aria-label={island.label}
                data-tab-id={island.id}
                data-island-id={visible ? island.id : undefined}
                data-overflow={!visible || undefined}
                aria-hidden={!visible || undefined}
                inert={!visible}
                tabIndex={visible && selected ? 0 : -1}
                aria-controls={selected ? 'session-inspector' : undefined}
                onClick={() => {
                  if (!selected) store.selectRightIsland(island.id)
                }}
              >
                <PluginIconView
                  icon={island.icon}
                  name={island.label}
                  size={18}
                  strokeWidth={1.8}
                />
              </button>
            </Tooltip>
          )
        })}
      </div>
      <RightIslandOverflowControls
        overflow={overflow}
        menuOpen={menuOpen}
        moreRef={moreRef}
        onToggleMenu={() => {
          setMenuOpen(open => !open)
        }}
        onDismiss={dismissMenu}
        onSelectIsland={islandId => {
          store.selectRightIsland(islandId)
        }}
      />
      <RightIslandQuickActions
        actionsRef={actionsRef}
        browserDisabled={browserDisabled}
        terminalDisabled={terminalDisabled}
        onCreateBrowser={createBrowserTab}
        onCreateTerminal={createTerminalTab}
      />
    </header>
  )
}
