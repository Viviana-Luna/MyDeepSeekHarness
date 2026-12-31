/**
 * 左侧工作台外壳：承接顶部单工作区选择器（工作或单个代码项目）、
 * 左侧模式切换栏以及当前活动模式对应的导航内容面板。
 * 运行在 renderer；仅读取工作区和插件模式状态，切换操作委托给 ProjectWorkspaceProvider / WorkspaceStore。
 */
import { Briefcase, ChevronDown, Copy, Folder, FolderKanban, FolderOpen } from 'lucide-react'
import { useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { WORK_PROJECT_ID, type ProjectSummary } from '../../../../domain/project.ts'
import { DEFAULT_DESKTOP_PROJECT_SORT_MODE } from '../../../../domain/project-order.ts'
import {
  useOptionalAcp,
  useOptionalAcpLiveSessionsMeta,
} from '../../../../features/acp/AcpProvider.tsx'
import { writeClipboard } from '../../../../features/conversation/clipboard.ts'
import {
  useOptionalNativeSessionActivities,
  useQuickApprovalExecutor,
} from '../../../../features/notifications/DesktopNotificationsProvider.tsx'
import {
  buildProjectPreviewModel,
  type ProjectPreviewSessionItem,
} from '../../../../features/notifications/notification-model.ts'
import { useProjectWorkspace } from '../../../../features/project-workspace/ProjectWorkspaceProvider.tsx'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../../../hooks/useWorkspace.ts'
import { contributionKey, PluginBoundary, useModes } from '../../../../plugins/react.tsx'
import {
  resolveContextMenuPoint,
  useContextMenu,
  type ContextMenuEntry,
} from '../../../../shared/ui/AppContextMenu.tsx'
import { revealInFileManagerLabel } from '../../../../shared/ui/text-context-menu.ts'
import { ProjectFocusPreviewMenu, ProjectSelectorBadge } from './ProjectFocusPreviewMenu.tsx'
import { WorkspaceToolbar } from './WorkspaceToolbar.tsx'

function buildProjectContextMenuItems(
  project: ProjectSummary,
  store: ReturnType<typeof useWorkspaceStore>,
): ContextMenuEntry[] {
  const items: ContextMenuEntry[] = []
  if (project.cwd) {
    const cwd = project.cwd
    items.push({
      kind: 'item',
      id: 'project-copy-path',
      label: '复制项目路径',
      icon: <Copy size={14} aria-hidden="true" />,
      onSelect: async () => {
        await writeClipboard(cwd)
      },
    })
  }
  if (project.projectAccessId !== undefined) {
    items.push({
      kind: 'item',
      id: 'project-reveal',
      label: revealInFileManagerLabel(),
      icon: <FolderOpen size={14} aria-hidden="true" />,
      onSelect: () => {
        void store.revealProject(project.id)
      },
    })
  }
  if (project.source === 'workspace') {
    items.push({ kind: 'separator', id: 'project-sep-settings' })
    items.push({
      kind: 'item',
      id: 'project-manage',
      label: '编辑项目…',
      icon: <FolderKanban size={14} aria-hidden="true" />,
      onSelect: () => {
        store.openSettings('projects', { projectId: project.id })
      },
    })
  }
  return items
}

function useLeftPanelPreviewModel() {
  const snapshot = useWorkspaceSnapshot()
  const acp = useOptionalAcp()
  const acpMetaList = useOptionalAcpLiveSessionsMeta()
  const nativeActivities = useOptionalNativeSessionActivities()
  const projectSortMode = snapshot.settings?.projectSortMode ?? DEFAULT_DESKTOP_PROJECT_SORT_MODE
  const acpHistory = acp?.history
  const previewModel = useMemo(
    () =>
      buildProjectPreviewModel({
        workProject: snapshot.workProject ?? null,
        projects: snapshot.projects ?? [],
        selectedProjectId: snapshot.selectedProjectId,
        sessions: snapshot.sessions ?? [],
        unreadSessionIds: snapshot.unreadSessionIds ?? [],
        awaitingResponseSessionIds: snapshot.awaitingResponseSessionIds ?? [],
        pendingInteractionsBySession: snapshot.pendingInteractionsBySession ?? {},
        nativeActivities,
        acpLiveSessions: acpMetaList,
        acpHistorySessions: acpHistory,
        projectSortMode,
        projectActivityTimestamps: snapshot.projectActivityTimestamps,
        fallbackManualOrder: snapshot.projectManualOrder,
      }),
    [
      acpHistory,
      acpMetaList,
      nativeActivities,
      projectSortMode,
      snapshot.awaitingResponseSessionIds,
      snapshot.pendingInteractionsBySession,
      snapshot.projectActivityTimestamps,
      snapshot.projectManualOrder,
      snapshot.projects,
      snapshot.selectedProjectId,
      snapshot.sessions,
      snapshot.unreadSessionIds,
      snapshot.workProject,
    ],
  )
  return { acp, projectSortMode, previewModel }
}

/** 左栏负责顶部单项目选择、全局会话预览入口、模式切换以及当前模式的导航面板。 */
export function LeftPanel({ searchTrigger }: { searchTrigger: ReactNode }) {
  const store = useWorkspaceStore()
  const workspace = useProjectWorkspace()
  const snapshot = useWorkspaceSnapshot()
  const { acp, projectSortMode, previewModel } = useLeftPanelPreviewModel()
  const executeQuickApproval = useQuickApprovalExecutor()
  const modes = useModes()
  const navigationView = snapshot.navigationView ?? snapshot.activeView
  const inWorkMode = snapshot.selectedProjectId === WORK_PROJECT_ID
  const mode =
    modes.find(item => item.id === navigationView && item.left !== undefined) ??
    modes.find(item => item.left !== undefined)
  const Content = mode?.left
  const [focusMenuOpen, setFocusMenuOpen] = useState(false)
  const focusMenuAnchor = useRef<HTMLButtonElement>(null)
  const { openContextMenu, contextMenuNode } = useContextMenu()
  const focusedProject = snapshot.projects.find(
    project => project.id === snapshot.selectedProjectId,
  )
  const handleSelectPreviewSession = (item: ProjectPreviewSessionItem) => {
    if (item.kind === 'acp') {
      const activateAcp = () => {
        acp?.selectSession(item.sessionId)
        store.setView('acp')
      }
      if (item.projectId !== 'unassigned') {
        workspace.navigateProjectTab(item.projectId, activateAcp)
      } else {
        activateAcp()
      }
      return
    }
    workspace.selectSession(item.sessionId)
    store.setView('conversation')
  }
  const visibleModes = modes.filter(
    item =>
      !['trajectory', 'terminal', 'browser', 'acp', 'command-watch', 'subagent-watch'].includes(
        item.id,
      ),
  )
  // 对话模式在最左竖条拆分为 Code 与 Work 两个独立按钮，计数与按钮数量保持一致。
  const railTabCount =
    visibleModes.length + (visibleModes.some(item => item.id === 'conversation') ? 1 : 0)
  const selectorLabel = inWorkMode ? 'Work' : (focusedProject?.name ?? '选择项目')
  return (
    <div
      className="island sidebar-island"
      style={{ '--mode-tab-count': railTabCount } as CSSProperties}
    >
      <section className="project-focus" aria-label="项目与搜索">
        <button
          ref={focusMenuAnchor}
          className="project-selector"
          type="button"
          aria-label="切换项目"
          aria-haspopup="menu"
          aria-expanded={focusMenuOpen}
          onClick={() => {
            setFocusMenuOpen(open => !open)
          }}
          onContextMenu={event => {
            if (inWorkMode || focusedProject === undefined) return
            event.preventDefault()
            const point = resolveContextMenuPoint(event)
            openContextMenu({
              x: point.x,
              y: point.y,
              label: `${focusedProject.name} 项目操作`,
              restoreFocusTo: event.currentTarget,
              items: buildProjectContextMenuItems(focusedProject, store),
            })
          }}
        >
          {inWorkMode ? (
            <Briefcase size={15} aria-hidden="true" />
          ) : (
            <Folder size={15} aria-hidden="true" />
          )}
          <strong className="project-selector__title">{selectorLabel}</strong>
          <ProjectSelectorBadge summary={previewModel.badge} />
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        {searchTrigger}
        <ProjectFocusPreviewMenu
          open={focusMenuOpen && !snapshot.navigationCollapsed}
          anchorRef={focusMenuAnchor}
          groups={previewModel.groups}
          workspaceCapability={snapshot.workspaceCapability}
          sortMode={projectSortMode}
          inFilesMode={navigationView === 'files'}
          onSelectProject={projectId => {
            if (navigationView === 'files' && projectId === WORK_PROJECT_ID) {
              workspace.openWorkInFilesMode()
              return
            }
            workspace.selectProject(projectId)
          }}
          onSelectSession={handleSelectPreviewSession}
          onQuickApproval={executeQuickApproval}
          onReorderProjects={orderedProjectIds => {
            if (typeof store.reorderProjectsByIds === 'function') {
              void store.reorderProjectsByIds(orderedProjectIds)
            }
          }}
          onCreateProject={workspace.createWorkspace}
          onOpenProjectManagement={() => {
            store.openSettings('projects')
          }}
          onDismiss={() => {
            setFocusMenuOpen(false)
          }}
        />
        {contextMenuNode}
      </section>
      <aside className="mode-rail" aria-label="工作模式">
        <WorkspaceToolbar />
      </aside>
      <aside
        className="navigation-island"
        aria-label="当前项目会话"
        inert={snapshot.navigationCollapsed}
      >
        {Content && (
          <PluginBoundary key={contributionKey(mode)} name={mode.label}>
            <Content />
          </PluginBoundary>
        )}
      </aside>
    </div>
  )
}
