/**
 * 左侧工作模式工具栏：将代码/对话工作区模式（对话/变更/文件）与全局工具（SSH/数据库/插件）分组分隔呈现，
 * 并通过实时 CSS 变量保持滑块指示器在跨分组分隔线切换时精确对齐。
 * 运行在 renderer；为模式按钮和设置按钮注入弹性按压，并在激活项按压时同步驱动滑块形变。
 */
import { Tooltip } from 'antd'
import { Settings } from 'lucide-react'
import { Fragment, useRef, type CSSProperties } from 'react'

import { useWorkspaceTabs } from '../../../../features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../../../hooks/useWorkspace.ts'
import {
  PluginActions,
  PluginBoundary,
  PluginIconView,
  useModes,
} from '../../../../plugins/react.tsx'
import { ElasticPress } from '../../../../shared/ui/ElasticPress.tsx'
import { useSelectionWorm } from '../../../../shared/ui/useSelectionWorm.ts'
import { WorkspaceWindowMenu } from '../WorkspaceWindowMenu.tsx'

type ModeRailGroup = 'project' | 'global'

const PROJECT_BOUND_MODES = new Set(['conversation', 'changes', 'files'])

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

/** 左侧窄模式切换栏，包含分组视图页签、插件扩展操作及设置按钮。 */
export function WorkspaceToolbar() {
  const allModes = useModes()
  const tabs = allModes.filter(
    mode => !['trajectory', 'terminal', 'browser', 'acp'].includes(mode.id),
  )
  const store = useWorkspaceStore()
  const workTabs = useWorkspaceTabs()
  const snapshot = useWorkspaceSnapshot()
  const tabsRef = useRef<HTMLElement>(null)
  const indicatorRef = useRef<HTMLSpanElement>(null)
  const normalizedView = resolveNormalizedView(snapshot.activeView)
  const activeMode = allModes.find(mode => mode.id === snapshot.activeView)
  // 整页模式（如插件管理）在侧栏收起期间高亮自身；常规顶部标签切换始终保持左侧导航高亮不变。
  const highlightedView =
    activeMode?.collapsePanelsOnEnter === true && tabs.some(tab => tab.id === activeMode.id)
      ? activeMode.id
      : (snapshot.navigationView ?? normalizedView)
  const wormRef = useSelectionWorm({
    containerRef: tabsRef,
    activeSelector: 'button.is-active',
    activeKey: highlightedView,
  })
  const activeIndex = tabs.findIndex(tab => tab.id === highlightedView)
  let dividersBeforeActive = 0
  for (let index = 1; index <= activeIndex; index += 1) {
    if (modeGroupFor(tabs[index - 1]!.id) !== modeGroupFor(tabs[index]!.id)) {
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
          hidden={!tabs.some(tab => tab.id === highlightedView)}
        />
        <span ref={wormRef} className="view-tabs__worm" aria-hidden="true" hidden />
        {tabs.map((tab, index) => {
          const TooltipView = tab.tooltip
          const isActive = highlightedView === tab.id
          const showDivider =
            index > 0 && modeGroupFor(tabs[index - 1]!.id) !== modeGroupFor(tab.id)
          return (
            <Fragment key={tab.id}>
              {showDivider && (
                <span className="view-tabs__divider" role="separator" aria-hidden="true" />
              )}
              <Tooltip
                title={
                  TooltipView ? (
                    <PluginBoundary name={`${tab.label}提示`} fallback={tab.label}>
                      <TooltipView />
                    </PluginBoundary>
                  ) : (
                    tab.label
                  )
                }
                placement="right"
                trigger={['hover', 'focus']}
                mouseEnterDelay={0.3}
              >
                <ElasticPress hoverSwell mirrorRef={isActive ? indicatorRef : undefined}>
                  <button
                    className={isActive ? 'is-active' : ''}
                    type="button"
                    data-view={tab.id}
                    data-mode-group={modeGroupFor(tab.id)}
                    aria-label={tab.label}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => {
                      workTabs?.focus(null)
                      if (tab.id === 'connections') workTabs?.sshGroup?.select(null)
                      store.setView(tab.id, { syncNavigation: true })
                    }}
                  >
                    <PluginIconView icon={tab.icon} name={tab.label} size={20} strokeWidth={1.8} />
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
