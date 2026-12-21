/**
 * 右侧浮岛顶栏导航与快捷操作区：承载可溢出折叠的右侧栏目图标标签、
 * 新建浏览器/终端标签页快捷入口以及收起右侧浮岛按钮。
 * 运行在 renderer；仅维护标签溢出可见集与更多菜单开关状态。
 */
import { Tooltip } from 'antd'
import { Ellipsis, Globe, Minus, TerminalSquare } from 'lucide-react'
import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'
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

const MAX_BROWSER_TABS = 12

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
  collapseRef,
  browserDisabled,
  terminalDisabled,
  onCreateBrowser,
  onCreateTerminal,
  onCollapse,
}: {
  readonly actionsRef: RefObject<HTMLDivElement | null>
  readonly collapseRef: RefObject<HTMLButtonElement | null>
  readonly browserDisabled: boolean
  readonly terminalDisabled: boolean
  readonly onCreateBrowser: () => void
  readonly onCreateTerminal: () => void
  readonly onCollapse: () => void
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
      <span className="right-island-actions__divider" aria-hidden="true" />
      <Tooltip
        title="收起右侧栏目"
        placement="bottom"
        trigger={['hover', 'focus']}
        mouseEnterDelay={0.3}
      >
        <button
          ref={collapseRef}
          className="right-island-collapse"
          type="button"
          aria-label="收起右侧栏目"
          onClick={onCollapse}
        >
          <Minus size={17} aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  )
}

/** 顶部标签只切换已有浮岛，并在右侧提供新建浏览器/终端标签页与收起入口。 */
export function RightIslandTabs({ islands, activeIsland, mainIslandId }: RightIslandTabsProps) {
  const store = useWorkspaceStore()
  const { browserDisabled, terminalDisabled, createBrowserTab, createTerminalTab } =
    useRightIslandCreateActions()
  const headerRef = useRef<HTMLElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const actionsRef = useRef<HTMLDivElement>(null)
  const collapseRef = useRef<HTMLButtonElement>(null)
  const available = islands.filter(island => island.id !== mainIslandId && !island.contextual)
  const [visibleIds, setVisibleIds] = useState<string[]>(() =>
    activeIsland ? [activeIsland.id] : [],
  )
  const [menuOpen, setMenuOpen] = useState(false)
  const dismiss = useCallback(() => {
    setMenuOpen(false)
  }, [])
  const availableKey = available.map(island => island.id).join('\0')
  useLayoutEffect(() => {
    const header = headerRef.current
    const strip = stripRef.current
    const actions = actionsRef.current
    const collapse = collapseRef.current
    if (!header || !strip || !actions || !collapse) return
    const tabs = [...strip.querySelectorAll<HTMLButtonElement>('[data-tab-id]')]
    const update = () => {
      if (header.clientWidth === 0) return
      const gap = Number.parseFloat(getComputedStyle(strip).gap) || 0
      const headerGap = Number.parseFloat(getComputedStyle(header).gap) || 0
      const widths = tabs.map(tab => ({ id: tab.dataset.tabId!, width: tab.scrollWidth }))
      const fullWidth = header.clientWidth - actions.offsetWidth - headerGap
      let next = widths.map(tab => tab.id)
      if (
        widths.reduce((sum, tab) => sum + tab.width, 0) + gap * Math.max(0, widths.length - 1) >
        fullWidth
      ) {
        const moreWidth = collapse.offsetWidth || 28
        const budget = Math.max(0, fullWidth - moreWidth - headerGap)
        const selected = widths.find(tab => tab.id === activeIsland?.id) ?? widths[0]
        const kept = new Set(selected ? [selected.id] : [])
        let used = Math.min(selected?.width ?? 0, budget)
        for (const tab of widths) {
          if (kept.has(tab.id) || used + gap + tab.width > budget) continue
          kept.add(tab.id)
          used += gap + tab.width
        }
        next = widths.filter(tab => kept.has(tab.id)).map(tab => tab.id)
      }
      if (next.length === widths.length) setMenuOpen(false)
      setVisibleIds(previous => (previous.join('\0') === next.join('\0') ? previous : next))
    }
    update()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update)
    observer?.observe(header)
    observer?.observe(actions)
    tabs.forEach(tab => {
      observer?.observe(tab)
    })
    return () => {
      observer?.disconnect()
    }
  }, [activeIsland?.id, availableKey])
  const overflow = available.filter(island => !visibleIds.includes(island.id))

  return (
    <header ref={headerRef} className="right-island-header">
      <div
        ref={stripRef}
        className="right-island-tabs"
        role="tablist"
        aria-label="右侧栏目"
        onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
          const current = available.findIndex(island => island.id === activeIsland?.id)
          const index =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? available.length - 1
                : (current + (event.key === 'ArrowRight' ? 1 : -1) + available.length) %
                  available.length
          const next = available[index]
          if (!next) return
          event.preventDefault()
          store.selectRightIsland(next.id)
          // 标签随当前面板挂载；提交后将键盘焦点交给新面板中的选中标签。
          requestAnimationFrame(() => {
            document
              .querySelector<HTMLButtonElement>(
                '.info-island .right-island-tabs [aria-selected="true"]',
              )
              ?.focus()
          })
        }}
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
      {overflow.length > 0 && (
        <button
          ref={moreRef}
          className="right-island-more"
          type="button"
          aria-label="更多右侧栏目"
          title="更多右侧栏目"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => {
            setMenuOpen(open => !open)
          }}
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
        onDismiss={dismiss}
      >
        {overflow.map(island => (
          <button
            key={island.id}
            type="button"
            role="menuitem"
            data-island-id={island.id}
            onClick={() => {
              setMenuOpen(false)
              store.selectRightIsland(island.id)
            }}
          >
            {island.label}
          </button>
        ))}
      </AnchoredMenu>
      <RightIslandQuickActions
        actionsRef={actionsRef}
        collapseRef={collapseRef}
        browserDisabled={browserDisabled}
        terminalDisabled={terminalDisabled}
        onCreateBrowser={createBrowserTab}
        onCreateTerminal={createTerminalTab}
        onCollapse={() => {
          store.toggleInformation()
        }}
      />
    </header>
  )
}
