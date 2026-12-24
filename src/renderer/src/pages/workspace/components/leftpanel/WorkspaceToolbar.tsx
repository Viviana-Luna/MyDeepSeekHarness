/**
 * 左侧工作模式工具栏：将对话拆分为独立的「Code」与「Work」两个模式按钮，与变更/文件及全局工具（SSH/数据库/插件）分组分隔呈现，
 * 并通过实时 CSS 变量保持滑块指示器在跨分组分隔线切换时精确对齐。
 * 运行在 renderer；为模式按钮和设置按钮注入弹性按压，并在激活项按压时同步驱动滑块形变。
 */
import { Tooltip } from 'antd'
import { Briefcase, Code2, Settings } from 'lucide-react'
import { Fragment, useRef, type CSSProperties, type ReactNode } from 'react'

import { WORK_PROJECT_ID } from '../../../../domain/project.ts'
import { useOptionalProjectWorkspace } from '../../../../features/project-workspace/ProjectWorkspaceProvider.tsx'
import { useWorkspaceTabs } from '../../../../features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../../../hooks/useWorkspace.ts'
import {
  PluginActions,
  PluginBoundary,
  PluginIconView,
  useModes,
} from '../../../../plugins/react.tsx'
import type { ModeContribution } from '../../../../plugins/registry.ts'
import { ElasticPress } from '../../../../shared/ui/ElasticPress.tsx'
import { useSelectionWorm } from '../../../../shared/ui/useSelectionWorm.ts'
import { WorkspaceWindowMenu } from '../WorkspaceWindowMenu.tsx'

type ModeRailGroup = 'project' | 'global'

const PROJECT_BOUND_MODES = new Set(['code', 'work', 'conversation', 'changes', 'github', 'files'])

function modeGroupFor(modeId: string): ModeRailGroup {
  if (PROJECT_BOUND_MODES.has(modeId)) return 'project'
  return 'global'
}

function resolveNormalizedView(activeView: string): string {
  if (activeView === 'trajectory' || activeView === 'acp') {
    return 'conversation'
  }
  return activeView
}

function resolveHighlightedRailId(highlightedView: string, inWorkMode: boolean): string {
  const normalized = resolveNormalizedView(highlightedView)
  if (normalized !== 'conversation') return normalized
  return inWorkMode ? 'work' : 'code'
}

interface RailTabItem {
  readonly id: string
  readonly dataView: string
  readonly spaceMode?: 'project' | 'work'
  readonly label: string
  readonly group: ModeRailGroup
  readonly tooltip: ReactNode
  readonly icon: ReactNode
  readonly onSelect: () => void
}

function buildRailItems(options: {
  readonly modes: readonly ModeContribution[]
  readonly onSelectCode: () => void
  readonly onSelectWork: () => void
  readonly onSelectMode: (modeId: string) => void
}): readonly RailTabItem[] {
  const { modes, onSelectCode, onSelectWork, onSelectMode } = options
  const items: RailTabItem[] = []
  for (const tab of modes) {
    if (tab.id === 'conversation') {
      items.push(
        {
          id: 'code',
          dataView: 'conversation',
          spaceMode: 'project',
          label: 'Code',
          group: 'project',
          tooltip: 'Code',
          icon: <Code2 size={20} strokeWidth={1.8} aria-hidden="true" />,
          onSelect: onSelectCode,
        },
        {
          id: 'work',
          dataView: 'work',
          spaceMode: 'work',
          label: 'Work',
          group: 'project',
          tooltip: 'Work',
          icon: <Briefcase size={20} strokeWidth={1.8} aria-hidden="true" />,
          onSelect: onSelectWork,
        },
      )
      continue
    }
    const TooltipView = tab.tooltip
    items.push({
      id: tab.id,
      dataView: tab.id,
      label: tab.label,
      group: modeGroupFor(tab.id),
      tooltip: TooltipView ? (
        <PluginBoundary name={`${tab.label}提示`} fallback={tab.label}>
          <TooltipView />
        </PluginBoundary>
      ) : (
        tab.label
      ),
      icon: <PluginIconView icon={tab.icon} name={tab.label} size={20} strokeWidth={1.8} />,
      onSelect: () => {
        onSelectMode(tab.id)
      },
    })
  }
  return items
}

/** 左侧窄模式切换栏，包含 Code / Work 及分组视图页签、插件扩展操作与设置按钮。 */
export function WorkspaceToolbar() {
  const allModes = useModes()
  const modes = allModes.filter(
    mode => !['trajectory', 'terminal', 'browser', 'acp', 'command-watch'].includes(mode.id),
  )
  const store = useWorkspaceStore()
  const workspace = useOptionalProjectWorkspace()
  const workTabs = useWorkspaceTabs()
  const snapshot = useWorkspaceSnapshot()
  const tabsRef = useRef<HTMLElement>(null)
  const indicatorRef = useRef<HTMLSpanElement>(null)
  const inWorkMode = snapshot.selectedProjectId === WORK_PROJECT_ID
  const normalizedView = resolveNormalizedView(snapshot.activeView)
  const activeMode = allModes.find(mode => mode.id === snapshot.activeView)
  // 整页模式（如插件管理）在侧栏收起期间高亮自身；常规顶部标签切换始终保持左侧导航高亮不变。
  const highlightedView =
    activeMode?.collapsePanelsOnEnter === true && modes.some(tab => tab.id === activeMode.id)
      ? activeMode.id
      : (snapshot.navigationView ?? normalizedView)
  const highlightedRailId = resolveHighlightedRailId(highlightedView, inWorkMode)
  const tabs = buildRailItems({
    modes,
    onSelectCode: () => {
      workTabs?.focus(null)
      if (inWorkMode) {
        if (workspace !== null) workspace.selectProject(null)
        else store.selectProject(null)
      } else {
        store.setView('conversation', { syncNavigation: true })
      }
    },
    onSelectWork: () => {
      workTabs?.focus(null)
      if (inWorkMode) {
        store.setView('conversation', { syncNavigation: true })
      } else if (workspace !== null) {
        workspace.selectProject(WORK_PROJECT_ID)
      } else {
        store.enterWorkMode(false)
      }
    },
    onSelectMode: modeId => {
      workTabs?.focus(null)
      if (modeId === 'connections') workTabs?.sshGroup?.select(null)
      store.setView(modeId, { syncNavigation: true })
    },
  })
  const wormRef = useSelectionWorm({
    containerRef: tabsRef,
    activeSelector: 'button.is-active',
    activeKey: highlightedRailId,
  })
  const activeIndex = tabs.findIndex(tab => tab.id === highlightedRailId)
  let dividersBeforeActive = 0
  for (let index = 1; index <= activeIndex; index += 1) {
    if (tabs[index - 1]!.group !== tabs[index]!.group) {
      dividersBeforeActive += 1
    }
  }

  return (
    <div className="workspace-toolbar-content">
      {snapshot.navigationCollapsed && <WorkspaceWindowMenu className="mode-window-menu" />}
      <nav
        ref={tabsRef}
        className="view-tabs"
        aria-label="任务视图切换"
        style={
          {
            '--active-view-index': activeIndex,
            '--active-view-dividers': dividersBeforeActive,
          } as CSSProperties
        }
      >
        <span
          ref={indicatorRef}
          className="view-tabs__indicator"
          aria-hidden="true"
          hidden={!tabs.some(tab => tab.id === highlightedRailId)}
        />
        <span ref={wormRef} className="view-tabs__worm" aria-hidden="true" hidden />
        {tabs.map((tab, index) => {
          const isActive = highlightedRailId === tab.id
          const showDivider = index > 0 && tabs[index - 1]!.group !== tab.group
          return (
            <Fragment key={tab.id}>
              {showDivider && (
                <span className="view-tabs__divider" role="separator" aria-hidden="true" />
              )}
              <Tooltip
                title={tab.tooltip}
                placement="right"
                trigger={['hover', 'focus']}
                mouseEnterDelay={0.3}
              >
                <ElasticPress hoverSwell mirrorRef={isActive ? indicatorRef : undefined}>
                  <button
                    className={isActive ? 'is-active' : ''}
                    type="button"
                    data-view={tab.dataView}
                    data-space-mode={tab.spaceMode}
                    data-mode-group={tab.group}
                    aria-label={tab.label}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={tab.onSelect}
                  >
                    {tab.icon}
                  </button>
                </ElasticPress>
              </Tooltip>
            </Fragment>
          )
        })}
      </nav>
      <PluginActions
        name="workspace.toolbar"
        scopeKey={store.selectedProject()?.id ?? 'no-project'}
      />
      <Tooltip title="设置" placement="right" trigger={['hover', 'focus']} mouseEnterDelay={0.3}>
        <ElasticPress hoverSwell>
          <button
            className="mode-settings"
            id="open-settings"
            type="button"
            aria-label="设置"
            onClick={() => {
              store.openSettings()
            }}
          >
            <Settings size={20} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </ElasticPress>
      </Tooltip>
    </div>
  )
}
