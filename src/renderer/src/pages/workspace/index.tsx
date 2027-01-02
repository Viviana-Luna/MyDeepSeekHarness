/**
 * 工作台主页面：装配顶部工作标签、左侧导航、主/右侧浮岛、面板分隔条与全局业务 Provider。
 * 运行在 renderer；控制顶栏显隐条件、模式切换过渡与全局弹窗挂载。
 */
import { PluginLoader } from '../../plugins/PluginLoader.tsx'
import {
  PluginActions,
  PluginNotifications,
  PluginOverlays,
  useIslands,
  useModes,
} from '../../plugins/react.tsx'
import { Search } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react'
import { WORK_PROJECT_ID } from '../../domain/project.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { shallowEqual, useWorkspaceSelector } from '../../hooks/useWorkspaceSelector.ts'
import { AppearanceSystem } from '../../features/appearance/appearance-system.tsx'
import { PanelDividers } from './components/PanelDividers.tsx'
import {
  ProjectWorkspaceProvider,
  useProjectWorkspace,
} from '../../features/project-workspace/ProjectWorkspaceProvider.tsx'
import { SettingsDialog } from '../../features/settings/SettingsDialog.tsx'
import { SessionSearch } from '../../features/search/SessionSearch.tsx'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { AppContextMenuProvider } from '../../shared/ui/AppContextMenu.tsx'
import { ProjectFileDialogs } from '../../features/files/ProjectFileDialogs.tsx'
import { ProjectFolderDropZone } from '../../features/projects/ProjectFolderDropZone.tsx'
import { UnsavedChangesDialog } from '../../features/files/UnsavedChangesDialog.tsx'
import { ProjectTasksProvider } from '../../features/project-tasks/ProjectTasksProvider.tsx'
import { SourceControlProvider } from '../../features/source-control/SourceControlProvider.tsx'
import { WorktreesProvider } from '../../features/worktrees/WorktreesProvider.tsx'
import { GitHubProvider } from '../../features/github/GitHubProvider.tsx'
import { MainPanel } from './components/mainpanel/index.tsx'
import { LeftPanel } from './components/leftpanel/index.tsx'
import {
  WorkspaceTabsProvider,
  useWorkspaceTabs,
} from '../../features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { Topbar } from './components/topbar/index.tsx'
import {
  resolveWorkTabGroups,
  shouldShowSessionTabs,
  useWorkTabs,
} from '../../features/workspace-tabs/useWorkTabs.ts'
import { ConnectionsProvider } from '../../features/connections/ConnectionsProvider.tsx'
import { AcpProvider } from '../../features/acp/AcpProvider.tsx'
import { CommandWatchProvider } from '../../features/command-watch/CommandWatchProvider.tsx'
import { SubagentWatchProvider } from '../../features/subagent-watch/SubagentWatchProvider.tsx'
import { TrajectoryTabsProvider } from '../../features/trajectory/TrajectoryTabsProvider.tsx'
import { DesktopNotificationsProvider } from '../../features/notifications/DesktopNotificationsProvider.tsx'
import { SessionHandoffProvider } from '../../features/session-handoff/SessionHandoffProvider.tsx'
import { OrchestrationProvider } from '../../features/orchestration/OrchestrationProvider.tsx'
import { PluginWorkspaceProvider } from '../../features/plugins/PluginWorkspaceProvider.tsx'
import { BrowserAutomationTabSync } from '../../features/browser/BrowserAutomationTabSync.tsx'
import {
  isShortcutRecordingActive,
  matchKeyboardEvent,
  resolveBrowserPlatform,
  resolveShortcut,
} from '../../../../shared/shortcuts.ts'
import { WindowCloseConfirmModal } from '../../features/window/WindowCloseConfirmModal.tsx'
import { WindowStateSync } from '../../features/window/WindowControls.tsx'
import { UpdateBanner } from '../../features/updates/UpdateBanner.tsx'

/** 文件和项目操作共用页面级提示；其他领域通过提示插槽提供自己的错误内容。 */
function ProjectWorkspaceAlert() {
  const workspace = useProjectWorkspace()
  const hostStatus = useWorkspaceSelector(snapshot => snapshot.hostStatus)
  if (hostStatus !== null && hostStatus.kind !== 'ready') {
    return (
      <AppAlert tone="error" title="MyDSH 运行时不可用">
        {hostStatus.message}
      </AppAlert>
    )
  }
  if (workspace.error === null) return null
  return (
    <AppAlert
      tone="error"
      title="项目操作失败"
      dismissAfterMs={8_000}
      onClose={workspace.clearError}
    >
      {workspace.error}
    </AppAlert>
  )
}

/** 仅在左侧竖向模式栏对应视图键变化时播放克制的纵向滑入，彻底避开顶部横向工作标签。 */
function useVerticalViewSlide(
  shellRef: RefObject<HTMLDivElement | null>,
  selector: string,
  view: string,
): void {
  const previousView = useRef(view)
  useLayoutEffect(() => {
    const shell = shellRef.current
    const from = previousView.current
    previousView.current = view
    if (shell === null || from === view) return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (motion.matches) return
    const views = [...shell.querySelectorAll<HTMLButtonElement>('.view-tabs [data-view]')].map(
      button => button.dataset.view,
    )
    const fromIndex = views.indexOf(from)
    const toIndex = views.indexOf(view)
    // 非竖向模式栏内的视图（如终端、浏览器、轨迹）由各自水平/局部动效承接，不触发纵向模式滑入。
    if (fromIndex < 0 || toIndex < 0) return
    const direction = toIndex > fromIndex ? 1 : -1
    const contents = shell.querySelectorAll<HTMLElement>(selector)
    const animations = [...contents]
      .filter(
        element => element.getClientRects().length > 0 && typeof element.animate === 'function',
      )
      .map(element =>
        // 仅做纯位移滑入，避免 opacity < 1 建立 Backdrop Root 截断直出画布内毛玻璃卡片采样。
        element.animate(
          [
            { transform: `translate3d(0, ${String(direction * 10)}px, 0)` },
            { transform: 'translate3d(0, 0, 0)' },
          ],
          { duration: 210, easing: 'cubic-bezier(0.2, 0.9, 0.2, 1)' },
        ),
      )
    const cancel = () => {
      animations.forEach(animation => {
        animation.cancel()
      })
    }
    const onMotionChange = () => {
      if (motion.matches) cancel()
    }
    motion.addEventListener('change', onMotionChange)
    return () => {
      cancel()
      motion.removeEventListener('change', onMotionChange)
    }
  }, [selector, shellRef, view])
}

/** 切换同模式下的代码项目时为左侧导航内容播放克制的微落淡入，避免列表硬切。 */
function useProjectSwitchSettle(
  shellRef: RefObject<HTMLDivElement | null>,
  projectId: string | null,
  railKey: string,
): void {
  const previousRef = useRef({ projectId, railKey })
  useLayoutEffect(() => {
    const shell = shellRef.current
    const previous = previousRef.current
    previousRef.current = { projectId, railKey }
    if (
      shell === null ||
      previous.projectId === projectId ||
      previous.railKey !== railKey ||
      previous.projectId === null ||
      projectId === null
    ) {
      return
    }
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (motion.matches) return
    const contents = shell.querySelectorAll<HTMLElement>(
      '.navigation-island > :not(.project-focus)',
    )
    const animations = [...contents]
      .filter(
        element => element.getClientRects().length > 0 && typeof element.animate === 'function',
      )
      .map(element =>
        element.animate(
          [
            { transform: 'translate3d(0, 4px, 0)', opacity: 0.8 },
            { transform: 'translate3d(0, 0, 0)', opacity: 1 },
          ],
          { duration: 180, easing: 'cubic-bezier(0.2, 0.9, 0.2, 1)' },
        ),
      )
    const cancel = () => {
      animations.forEach(animation => {
        animation.cancel()
      })
    }
    const onMotionChange = () => {
      if (motion.matches) cancel()
    }
    motion.addEventListener('change', onMotionChange)
    return () => {
      cancel()
      motion.removeEventListener('change', onMotionChange)
    }
  }, [projectId, railKey, shellRef])
}

function useWorkspaceViewTransitions(options: {
  readonly shellRef: RefObject<HTMLDivElement | null>
  readonly activeView: string
  readonly navigationView: string
  readonly selectedProjectId: string | null
}): void {
  const { shellRef, activeView, navigationView, selectedProjectId } = options
  const mainRailView =
    activeView === 'conversation' && selectedProjectId === WORK_PROJECT_ID ? 'work' : activeView
  const navigationRailView =
    navigationView === 'conversation' && selectedProjectId === WORK_PROJECT_ID
      ? 'work'
      : navigationView
  // 主区仅对非工作标签宿主播放竖向模式滑入；左侧栏区分 Code / Work 并为同模式切项目补充轻淡衔接。
  useVerticalViewSlide(
    shellRef,
    '.main-island:not(.workbench-surface) > .workspace-island-content',
    mainRailView,
  )
  useVerticalViewSlide(shellRef, '.navigation-island > :not(.project-focus)', navigationRailView)
  useProjectSwitchSettle(shellRef, selectedProjectId, navigationRailView)
}

function useDesktopWorkspaceSnapshot() {
  return useWorkspaceSelector(
    state => ({
      initialized: state.initialized,
      activeView: state.activeView,
      navigationView: state.navigationView,
      projects: state.projects,
      workProject: state.workProject,
      shortcuts: state.settings?.shortcuts,
      selectedProjectId: state.selectedProjectId,
      navigationCollapsed: state.navigationCollapsed,
      informationCollapsed: state.informationCollapsed,
      navigationWidth: state.navigationWidth,
      informationWidth: state.informationWidth,
      composerHeight: state.composerHeight,
      panelCapsulesPersistent: state.panelCapsulesPersistent,
    }),
    shallowEqual,
  )
}

function useWorkspaceGlobalShortcuts(options: {
  readonly shortcuts: ReturnType<typeof useDesktopWorkspaceSnapshot>['shortcuts']
  readonly onOpenSearch: () => void
  readonly onEnterWorkMode: () => void
}): void {
  const { shortcuts, onOpenSearch, onEnterWorkMode } = options
  useEffect(() => {
    const hasVisibleDialog = () =>
      [...document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open]')].some(node =>
        node.checkVisibility?.(),
      )
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isShortcutRecordingActive() || event.isComposing) return
      const platform = resolveBrowserPlatform()
      if (
        matchKeyboardEvent(event, resolveShortcut('sessionSearch', shortcuts, platform), platform)
      ) {
        if (hasVisibleDialog()) return
        event.preventDefault()
        onOpenSearch()
      } else if (
        matchKeyboardEvent(event, resolveShortcut('openWorkMode', shortcuts, platform), platform)
      ) {
        if (hasVisibleDialog()) return
        event.preventDefault()
        onEnterWorkMode()
      }
    }
    const off = window.dshDesktop?.onTabAction?.(({ action }) => {
      if (hasVisibleDialog()) return
      if (action === 'session-search') onOpenSearch()
      else if (action === 'open-work-mode') onEnterWorkMode()
    })
    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      off?.()
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [onEnterWorkMode, onOpenSearch, shortcuts])
}

function SearchTriggerButton({
  open,
  onOpen,
}: {
  readonly open: boolean
  readonly onOpen: () => void
}) {
  return (
    <button
      className="session-search-trigger"
      type="button"
      aria-label="搜索会话"
      title="搜索会话"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls="session-search-dialog"
      onClick={onOpen}
    >
      <Search size={18} aria-hidden="true" />
    </button>
  )
}

function useLayoutReady(initialized: boolean): boolean {
  const [layoutReady, setLayoutReady] = useState(false)
  useEffect(() => {
    if (!initialized || layoutReady) return
    let innerFrame = 0
    const outerFrame = requestAnimationFrame(() => {
      innerFrame = requestAnimationFrame(() => {
        setLayoutReady(true)
      })
    })
    return () => {
      cancelAnimationFrame(outerFrame)
      cancelAnimationFrame(innerFrame)
    }
  }, [initialized, layoutReady])
  return layoutReady
}

/**
 * 工作台总布局：顶部会话标签、左侧导航、中央内容、右侧信息和面板分隔条。
 * WorkspaceStore 提供显隐与尺寸状态，styles/layout.css 根据 data 属性和 CSS 变量安排布局。
 * 四个区域入口按当前模式组合业务面板，共享状态仍由页面级 Provider 持有。
 */
function DesktopWorkspace() {
  const snapshot = useDesktopWorkspaceSnapshot()
  const store = useWorkspaceStore()
  const modes = useModes()
  const islands = useIslands()
  useEffect(() => {
    const homeModeId = store.configureModes(modes, islands)
    if (homeModeId === null) return
    if (!modes.some(mode => mode.id === snapshot.activeView)) store.setView(homeModeId)
    const hasValidNavigation = modes.some(
      mode =>
        mode.id === snapshot.navigationView &&
        mode.left !== undefined &&
        mode.collapsePanelsOnEnter !== true &&
        !['trajectory', 'terminal', 'browser', 'command-watch', 'subagent-watch'].includes(mode.id),
    )
    if (!hasValidNavigation) store.setNavigationView(homeModeId)
  }, [islands, modes, snapshot.activeView, snapshot.navigationView, store])
  const workspace = useProjectWorkspace()
  const [searchOpen, setSearchOpen] = useState(false)
  const [holdSessionTabsVisible, setHoldSessionTabsVisible] = useState(false)
  const layoutReady = useLayoutReady(snapshot.initialized)
  const openSearch = useCallback(() => {
    setSearchOpen(true)
  }, [])
  const closeSearch = useCallback(() => {
    setSearchOpen(false)
  }, [])
  const enterWorkMode = useCallback(() => {
    store.enterWorkMode(false)
  }, [store])
  useWorkspaceGlobalShortcuts({
    shortcuts: snapshot.shortcuts,
    onOpenSearch: openSearch,
    onEnterWorkMode: enterWorkMode,
  })
  const shellRef = useRef<HTMLDivElement>(null)
  const composerVisible = modes.some(mode => mode.id === snapshot.activeView && mode.showComposer)
  const tabs = useWorkspaceTabs()
  const workTabs = useWorkTabs()
  const activeWorkTab = workTabs.find(tab => tab.active)
  const tabSpaces = snapshot.workProject
    ? [snapshot.workProject, ...snapshot.projects]
    : snapshot.projects
  const { groupTabs: activeGroupTabs } = resolveWorkTabGroups(
    workTabs,
    tabSpaces,
    store.selectedProject()?.id,
  )
  const displayedSplit = tabs?.splitGroups.find(
    group => activeWorkTab !== undefined && group.tabs.includes(activeWorkTab.id),
  )
  const naturalSessionTabsVisible = shouldShowSessionTabs(
    snapshot.navigationCollapsed,
    activeGroupTabs,
    snapshot.activeView,
  )
  // 光标仍在标签栏上连续关闭时暂缓收起顶栏，直至移开光标或最后一个标签也被关闭。
  const sessionTabsVisible =
    naturalSessionTabsVisible || (holdSessionTabsVisible && activeGroupTabs.length > 0)
  const isCanvasDirectView =
    displayedSplit === undefined &&
    (activeWorkTab !== undefined
      ? activeWorkTab.kind === 'acp' ||
        activeWorkTab.kind === 'session' ||
        activeWorkTab.kind === 'subagent-watch'
      : snapshot.activeView === 'conversation' ||
        snapshot.activeView === 'acp' ||
        snapshot.activeView === 'subagent-watch')
  const framedTopFlush = !sessionTabsVisible && !isCanvasDirectView
  useEffect(() => {
    if (holdSessionTabsVisible && activeGroupTabs.length === 0) {
      setHoldSessionTabsVisible(false)
    }
  }, [activeGroupTabs.length, holdSessionTabsVisible])

  const searchTrigger = <SearchTriggerButton open={searchOpen} onOpen={openSearch} />
  const panelWidths = {
    '--navigation-expanded-width': `${String(snapshot.navigationWidth)}px`,
    '--information-expanded-width': `${String(snapshot.informationWidth)}px`,
    '--composer-height': `${String(snapshot.composerHeight)}px`,
  } as CSSProperties

  useWorkspaceViewTransitions({
    shellRef,
    activeView: snapshot.activeView,
    navigationView: snapshot.navigationView,
    selectedProjectId: snapshot.selectedProjectId,
  })

  return (
    <>
      {/* 画布与浮岛并列，调整画布透明度时不会让文字和浮岛一起变透明。 */}
      <div className="background-layer" data-floating-layer="canvas" aria-hidden="true" />
      <div
        ref={shellRef}
        className="app-shell"
        style={panelWidths}
        data-layout-ready={layoutReady ? 'true' : undefined}
        data-workspace-split={displayedSplit !== undefined || undefined}
        data-navigation-collapsed={snapshot.navigationCollapsed || undefined}
        data-information-collapsed={snapshot.informationCollapsed || undefined}
        data-composer-visible={composerVisible || undefined}
        data-session-tabs-visible={sessionTabsVisible}
        data-framed-top-flush={framedTopFlush || undefined}
        data-panel-capsules-persistent={snapshot.panelCapsulesPersistent || undefined}
      >
        <div className="window-drag-region" aria-hidden="true" />
        <LeftPanel searchTrigger={snapshot.navigationCollapsed ? null : searchTrigger} />
        <MainPanel />
        {/* Chromium/Electron 按 DOM 顺序合并 -webkit-app-region 拖拽区而非 z-index：
            顶栏必须位于主内容区之后，确保标签页、窗口控制胶囊与红绿灯始终压过直出画布向上延展的拖拽带。 */}
        <Topbar visible={sessionTabsVisible} onHoldVisibleChange={setHoldSessionTabsVisible} />
        <PanelDividers />
        <div className="project-workspace-alert">
          <ProjectWorkspaceAlert />
          <PluginActions
            name="workspace.alerts"
            scopeKey={store.selectedProject()?.id ?? 'no-project'}
          />
        </div>
        <PluginNotifications />
        <PluginOverlays />
      </div>
      <SessionSearch
        open={searchOpen}
        onClose={closeSearch}
        onSelectSession={sessionId => {
          workspace.selectSession(sessionId)
        }}
      />
    </>
  )
}

/**
 * 装配前端状态与界面。WorkspaceStore 管理项目和会话，ProjectWorkspaceProvider 管理
 * 文件编辑及未保存保护，SourceControlProvider 管理 Git 状态，ProjectTasksProvider 管理任务定义与运行请求。
 * 这些 Provider 和全局弹窗位于模式内容之外，切换视图不会重新创建它们。
 */
export default function WorkspacePage() {
  return (
    <AppearanceSystem>
      <ProjectWorkspaceProvider>
        <SourceControlProvider>
          <WorktreesProvider>
            <GitHubProvider>
              <ProjectTasksProvider>
                <WorkspaceTabsProvider>
                  <ConnectionsProvider>
                    <AcpProvider>
                      <SessionHandoffProvider>
                        <OrchestrationProvider>
                          <DesktopNotificationsProvider>
                            <CommandWatchProvider>
                              <SubagentWatchProvider>
                                <TrajectoryTabsProvider>
                                  <PluginWorkspaceProvider>
                                    <AppContextMenuProvider>
                                      <WindowStateSync />
                                      <BrowserAutomationTabSync />
                                      <DesktopWorkspace />
                                      <PluginLoader />
                                      <SettingsDialog />
                                      <WindowCloseConfirmModal />
                                      <UpdateBanner />
                                      <ProjectFolderDropZone />
                                      <ProjectFileDialogs />
                                      <UnsavedChangesDialog />
                                    </AppContextMenuProvider>
                                  </PluginWorkspaceProvider>
                                </TrajectoryTabsProvider>
                              </SubagentWatchProvider>
                            </CommandWatchProvider>
                          </DesktopNotificationsProvider>
                        </OrchestrationProvider>
                      </SessionHandoffProvider>
                    </AcpProvider>
                  </ConnectionsProvider>
                </WorkspaceTabsProvider>
              </ProjectTasksProvider>
            </GitHubProvider>
          </WorktreesProvider>
        </SourceControlProvider>
      </ProjectWorkspaceProvider>
    </AppearanceSystem>
  )
}
