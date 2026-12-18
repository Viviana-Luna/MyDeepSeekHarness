/**
 * 左侧单一工作区会话导航面板：
 * - `ChatLeftPanel` 根据当前对话模式（Code / Work）渲染当前项目或通用 Work 空间的扁平会话列表；
 * - `ProjectSessionNavigation` 作为可测纯展示宿主，统一承接单空间导航、拖拽排序与项目/会话弹窗。
 * 运行在 renderer；不包含多项目树或「无项目对话」伪分组。
 */
import type { DesktopProjectDeleteSessionAction } from '../../../../../../../shared/projects.ts'
import type {
  SessionArchiveCapability,
  WorkspaceCapability,
} from '../../../../../models/workspace/store.ts'
import { useMemo, useRef, useState, type DragEvent } from 'react'
import {
  WORK_PROJECT_ID,
  projectContainsPath,
  sessionsForProject,
  type ProjectSummary,
} from '../../../../../domain/project.ts'
import type { SessionSummary } from '../../../../../domain/session.ts'
import { ProjectDeleteDialog } from '../../../../../features/projects/ProjectDeleteDialog.tsx'
import {
  useOptionalAcp,
  useOptionalAcpLiveSessionsMeta,
} from '../../../../../features/acp/AcpProvider.tsx'
import type { AcpLiveSessionMeta } from '../../../../../features/acp/acp-session-store.ts'
import type { AcpHistorySessionItem } from '../../../../../features/acp/acp-types.ts'
import { useProjectWorkspace } from '../../../../../features/project-workspace/ProjectWorkspaceProvider.tsx'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../../../../hooks/useWorkspace.ts'
import {
  AcpDeleteSessionDialog,
  buildProjectAcpEntries,
  mergeProjectConversationEntries,
  type AcpDeleteTarget,
} from './ChatLeftAcpItems.tsx'
import { SessionRenameDialog, type ProjectDialogAction } from './ChatLeftDialogs.tsx'
import { ChatSpaceModeSwitch } from './ChatSpaceModeSwitch.tsx'
import {
  NoProjectEmptyState,
  SpaceNavigationBody,
  dropPlacementFor,
  type DraggedSessionState,
  type DropPreview,
} from './ProjectSessionList.tsx'
import {
  applyManualProjectOrder,
  persistProjectSessionOrder,
  readProjectSessionOrder,
  reorderMixedEntryKeys,
  resolveNextNativeSessionId,
} from './project-session-order.ts'

/** 左侧单一工作区/工作空间会话列表展示与交互属性。 */
export interface ProjectSessionNavigationProps {
  readonly spaceKind?: 'project' | 'work'
  readonly onSelectProjectMode?: () => void
  readonly onSelectWorkMode?: () => void
  readonly projects: readonly ProjectSummary[]
  readonly sessions: readonly SessionSummary[]
  readonly selectedProjectId: string | null
  readonly selectedSessionId: string | null
  readonly onSelectSession: (sessionId: string) => void
  readonly pinnedSessionIds?: readonly string[]
  readonly onTogglePinnedSession?: (sessionId: string) => void
  readonly archiveCapability?: SessionArchiveCapability
  readonly archivingSessionIds?: readonly string[]
  readonly onArchiveSession?: (sessionId: string) => void
  readonly workspaceCapability?: WorkspaceCapability
  readonly onCreateWorkspace?: () => void
  readonly onEnterWorkMode?: () => void
  readonly onCreateSessionForProject?: (projectId: string) => void
  readonly onEditProject?: (projectId: string) => void
  readonly onDeleteManagedProject?: (
    projectId: string,
    sessionAction: DesktopProjectDeleteSessionAction,
  ) => Promise<void>
  readonly archivedSessionCount?: number
  readonly onRenameWorkspace?: (projectId: string, title: string) => Promise<boolean>
  readonly onRemoveWorkspace?: (projectId: string) => Promise<boolean>
  readonly onRevealProject?: (projectId: string) => void
  readonly onRenameSession?: (sessionId: string, title: string) => Promise<boolean>
  readonly onForkSession?: (sessionId: string) => Promise<boolean>
  readonly onReorderSession?: (
    projectId: string,
    sessionId: string,
    beforeSessionId?: string,
  ) => void
  readonly acpEnabled?: boolean
  readonly acpLiveSessions?: readonly AcpLiveSessionMeta[]
  readonly acpHistory?: readonly AcpHistorySessionItem[]
  readonly acpActiveSessionId?: string | null
  readonly acpBusy?: boolean
  readonly acpLoadingHistory?: boolean
  readonly isAcpView?: boolean
  readonly onSelectAcpLive?: (sessionId: string) => void
  readonly onOpenAcpHistory?: (item: AcpHistorySessionItem) => void
  readonly onDeleteAcpSession?: (target: AcpDeleteTarget) => Promise<boolean>
  readonly onRefreshAcpHistory?: () => void
}

function useSingleSpaceSessions(options: {
  readonly projects: readonly ProjectSummary[]
  readonly sessions: readonly SessionSummary[]
  readonly selectedProjectId: string | null
  readonly pinnedSessionIds: readonly string[]
  readonly acpEnabled: boolean
  readonly acpLiveSessions: readonly AcpLiveSessionMeta[]
  readonly acpHistory: readonly AcpHistorySessionItem[]
}) {
  const {
    projects,
    sessions,
    selectedProjectId,
    pinnedSessionIds,
    acpEnabled,
    acpLiveSessions,
    acpHistory,
  } = options
  const [manualSessionOrder, setManualSessionOrder] = useState<
    Readonly<Record<string, readonly string[]>>
  >(() => readProjectSessionOrder())
  const currentSpace = useMemo(
    () => projects.find(project => project.id === selectedProjectId) ?? projects[0],
    [projects, selectedProjectId],
  )
  const visibleSpaceSessions = useMemo(
    () => sessionsForProject(sessions, currentSpace).filter(session => !session.blank),
    [currentSpace, sessions],
  )
  const pinnedSessionIdSet = useMemo(() => new Set(pinnedSessionIds), [pinnedSessionIds])
  const pinnedSessions = useMemo(
    () => visibleSpaceSessions.filter(session => pinnedSessionIdSet.has(session.sessionId)),
    [pinnedSessionIdSet, visibleSpaceSessions],
  )
  const unpinnedSessions = useMemo(
    () => visibleSpaceSessions.filter(session => !pinnedSessionIdSet.has(session.sessionId)),
    [pinnedSessionIdSet, visibleSpaceSessions],
  )
  const acpEntries = useMemo(
    () =>
      acpEnabled && currentSpace !== undefined
        ? buildProjectAcpEntries(currentSpace, acpLiveSessions, acpHistory)
        : [],
    [acpEnabled, acpHistory, acpLiveSessions, currentSpace],
  )
  const mixedEntries = useMemo(
    () =>
      currentSpace === undefined
        ? []
        : applyManualProjectOrder(
            mergeProjectConversationEntries(unpinnedSessions, acpEntries),
            manualSessionOrder[currentSpace.id],
          ),
    [acpEntries, currentSpace, manualSessionOrder, unpinnedSessions],
  )
  return {
    currentSpace,
    pinnedSessions,
    mixedEntries,
    totalCount: visibleSpaceSessions.length + acpEntries.length,
    saveManualOrder: (spaceId: string, keys: readonly string[]) => {
      setManualSessionOrder(current => {
        const updated = { ...current, [spaceId]: keys }
        persistProjectSessionOrder(updated)
        return updated
      })
    },
  }
}

function applyDraggedEntryDrop(options: {
  readonly event: DragEvent<HTMLDivElement>
  readonly space: ProjectSummary
  readonly targetEntryKey: string
  readonly draggedSession: DraggedSessionState | null
  readonly mixedEntries: readonly ReturnType<typeof mergeProjectConversationEntries>[number][]
  readonly saveManualOrder: (spaceId: string, keys: readonly string[]) => void
  readonly onReorderSession: (
    projectId: string,
    sessionId: string,
    beforeSessionId?: string,
  ) => void
}): void {
  const { event, space, targetEntryKey, draggedSession, mixedEntries, saveManualOrder } = options
  event.preventDefault()
  if (draggedSession === null || draggedSession.entryKey === targetEntryKey) return
  const nextKeys = reorderMixedEntryKeys(
    mixedEntries,
    draggedSession.entryKey,
    targetEntryKey,
    dropPlacementFor(event),
  )
  if (nextKeys === null) return
  saveManualOrder(space.id, nextKeys)
  if (space.source === 'workspace' && draggedSession.nativeSessionId !== null) {
    options.onReorderSession(
      space.id,
      draggedSession.nativeSessionId,
      resolveNextNativeSessionId(nextKeys, draggedSession.entryKey),
    )
  }
}

/** 渲染单个选定工作区（代码项目或通用 Work 空间）的扁平会话导航。 */
export function ProjectSessionNavigation(props: ProjectSessionNavigationProps) {
  const spaceKind = props.spaceKind ?? 'project'
  const [menuOpen, setMenuOpen] = useState(false)
  const [dialogAction, setDialogAction] = useState<ProjectDialogAction | null>(null)
  const [deletingProject, setDeletingProject] = useState<ProjectSummary | null>(null)
  const [draggedSession, setDraggedSession] = useState<DraggedSessionState | null>(null)
  const [dropPreview, setDropPreview] = useState<DropPreview | null>(null)
  const [renameSessionId, setRenameSessionId] = useState<string | null>(null)
  const [acpDeleteTarget, setAcpDeleteTarget] = useState<AcpDeleteTarget | null>(null)
  const spaceMenuAnchor = useRef<HTMLButtonElement>(null)
  const { currentSpace, pinnedSessions, mixedEntries, totalCount, saveManualOrder } =
    useSingleSpaceSessions({
      projects: props.projects,
      sessions: props.sessions,
      selectedProjectId: props.selectedProjectId,
      pinnedSessionIds: props.pinnedSessionIds ?? [],
      acpEnabled: props.acpEnabled ?? false,
      acpLiveSessions: props.acpLiveSessions ?? [],
      acpHistory: props.acpHistory ?? [],
    })
  const renameSession = props.sessions.find(session => session.sessionId === renameSessionId)

  return (
    <nav
      className="session-navigation"
      aria-label={spaceKind === 'work' ? 'Work 会话列表' : '当前项目会话列表'}
    >
      {props.onSelectProjectMode && props.onSelectWorkMode && (
        <ChatSpaceModeSwitch
          spaceKind={spaceKind}
          onSelectProjectMode={props.onSelectProjectMode}
          onSelectWorkMode={props.onSelectWorkMode}
        />
      )}
      {currentSpace === undefined ? (
        <NoProjectEmptyState
          workspaceCapability={props.workspaceCapability ?? 'legacy'}
          onCreateWorkspace={props.onCreateWorkspace ?? (() => undefined)}
          onEnterWorkMode={props.onEnterWorkMode ?? (() => undefined)}
        />
      ) : (
        <SpaceNavigationBody
          spaceKind={spaceKind}
          space={currentSpace}
          pinnedSessions={pinnedSessions}
          mixedEntries={mixedEntries}
          totalCount={totalCount}
          selectedSessionId={props.selectedSessionId}
          isAcpView={props.isAcpView ?? false}
          archiveCapability={props.archiveCapability ?? 'unavailable'}
          archivingSessionIds={props.archivingSessionIds ?? []}
          acpEnabled={props.acpEnabled ?? false}
          acpActiveSessionId={props.acpActiveSessionId ?? null}
          acpBusy={props.acpBusy ?? false}
          acpLoadingHistory={props.acpLoadingHistory ?? false}
          menuOpen={menuOpen}
          spaceMenuAnchor={spaceMenuAnchor}
          dialogAction={dialogAction}
          draggedSession={draggedSession}
          dropPreview={dropPreview}
          onSelectSession={props.onSelectSession}
          onTogglePinnedSession={props.onTogglePinnedSession ?? (() => undefined)}
          onArchiveSession={props.onArchiveSession ?? (() => undefined)}
          onCreateSession={props.onCreateSessionForProject ?? (() => undefined)}
          onEditProject={props.onEditProject}
          onRequestDeleteProject={
            props.onDeleteManagedProject === undefined ? undefined : setDeletingProject
          }
          onRenameWorkspace={props.onRenameWorkspace ?? (async () => false)}
          onRemoveWorkspace={props.onRemoveWorkspace ?? (async () => false)}
          onRevealProject={props.onRevealProject ?? (() => undefined)}
          onForkSession={props.onForkSession ?? (async () => false)}
          onSelectAcpLive={props.onSelectAcpLive ?? (() => undefined)}
          onOpenAcpHistory={props.onOpenAcpHistory ?? (() => undefined)}
          onRequestAcpDelete={setAcpDeleteTarget}
          onRefreshAcpHistory={props.onRefreshAcpHistory ?? (() => undefined)}
          onToggleMenu={() => {
            setMenuOpen(open => !open)
          }}
          onDismissMenu={() => {
            setMenuOpen(false)
          }}
          onOpenDialog={setDialogAction}
          onRenameRequest={setRenameSessionId}
          onStartDrag={next => {
            setDropPreview(null)
            setDraggedSession(next)
          }}
          onDragOverEntry={setDropPreview}
          onDropEntry={(event, targetEntryKey) => {
            applyDraggedEntryDrop({
              event,
              space: currentSpace,
              targetEntryKey,
              draggedSession,
              mixedEntries,
              saveManualOrder,
              onReorderSession: props.onReorderSession ?? (() => undefined),
            })
            setDraggedSession(null)
            setDropPreview(null)
          }}
          onEndDrag={() => {
            setDraggedSession(null)
            setDropPreview(null)
          }}
        />
      )}
      <SessionRenameDialog
        session={renameSession}
        onClose={() => {
          setRenameSessionId(null)
        }}
        onRename={props.onRenameSession ?? (async () => false)}
      />
      <AcpDeleteSessionDialog
        target={acpDeleteTarget}
        onClose={() => {
          setAcpDeleteTarget(null)
        }}
        onConfirm={props.onDeleteAcpSession ?? (async () => false)}
      />
      <ProjectDeleteDialog
        project={deletingProject}
        activeSessionCount={deletingProject?.sessionCount ?? 0}
        archivedSessionCount={props.archivedSessionCount ?? 0}
        onCancel={() => {
          setDeletingProject(null)
        }}
        onConfirm={async (projectId, sessionAction) => {
          await props.onDeleteManagedProject?.(projectId, sessionAction)
        }}
      />
    </nav>
  )
}

/** 对话模式的左侧会话导航面板，支持在当前代码项目与通用工作空间间切换。 */
export function ChatLeftPanel() {
  const store = useWorkspaceStore()
  const workspace = useProjectWorkspace()
  const snapshot = useWorkspaceSnapshot()
  const acp = useOptionalAcp()
  const acpLiveSessions = useOptionalAcpLiveSessionsMeta()
  const acpEnabled = acp?.enabled === true
  const isAcpView = snapshot.activeView === 'acp'
  const inWorkMode = snapshot.selectedProjectId === WORK_PROJECT_ID
  const workSpace = snapshot.workProject
  const focusedProject = snapshot.projects.find(
    project => project.id === snapshot.selectedProjectId,
  )
  const archivedCountForFocused = useMemo(() => {
    if (focusedProject === undefined) return 0
    const projectIds = new Set(focusedProject.sessionIds ?? [])
    const archivedById = new Map(
      (snapshot.archivedSessions ?? []).map(item => [item.sessionId, item]),
    )
    let count = 0
    for (const id of snapshot.archivedSessionIds ?? []) {
      if (projectIds.has(id) || projectContainsPath(focusedProject, archivedById.get(id)?.cwd)) {
        count += 1
      }
    }
    return count
  }, [focusedProject, snapshot.archivedSessionIds, snapshot.archivedSessions])
  const spaceProject = inWorkMode ? workSpace : focusedProject
  const visibleProjects = spaceProject == null ? [] : [spaceProject]
  const selectedProjectId = inWorkMode
    ? (workSpace?.id ?? WORK_PROJECT_ID)
    : (focusedProject?.id ?? null)
  return (
    <ProjectSessionNavigation
      spaceKind={inWorkMode ? 'work' : 'project'}
      onSelectProjectMode={() => {
        workspace.selectProject(null)
      }}
      onSelectWorkMode={() => {
        workspace.selectProject(WORK_PROJECT_ID)
      }}
      projects={visibleProjects}
      sessions={snapshot.sessions}
      selectedProjectId={selectedProjectId}
      selectedSessionId={snapshot.selectedSessionId}
      onSelectSession={sessionId => {
        workspace.selectSession(sessionId)
      }}
      pinnedSessionIds={snapshot.pinnedSessionIds}
      onTogglePinnedSession={sessionId => {
        store.togglePinnedSession(sessionId)
      }}
      archiveCapability={snapshot.sessionArchiveCapability}
      archivingSessionIds={snapshot.archivingSessionIds}
      onArchiveSession={sessionId => {
        void store.archiveSession(sessionId)
      }}
      workspaceCapability={snapshot.workspaceCapability}
      onCreateWorkspace={workspace.createWorkspace}
      onEnterWorkMode={() => {
        store.enterWorkMode(false)
      }}
      onCreateSessionForProject={workspace.createSession}
      onEditProject={projectId => {
        store.openSettings('projects', { projectId })
      }}
      onDeleteManagedProject={async (projectId, sessionAction) => {
        await store.deleteManagedProject(projectId, sessionAction)
      }}
      archivedSessionCount={archivedCountForFocused}
      onRenameWorkspace={(projectId, title) => store.renameWorkspace(projectId, title)}
      onRemoveWorkspace={projectId => store.removeWorkspace(projectId)}
      onRevealProject={projectId => {
        void store.revealProject(projectId)
      }}
      onRenameSession={(sessionId, title) => store.renameSession(sessionId, title)}
      onForkSession={sessionId => store.forkSession(sessionId)}
      onReorderSession={(projectId, sessionId, beforeSessionId) => {
        void store.reorderWorkspaceSession(projectId, sessionId, beforeSessionId)
      }}
      acpEnabled={acpEnabled}
      acpLiveSessions={acpLiveSessions}
      acpHistory={acp?.history ?? []}
      acpActiveSessionId={acp?.activeSessionId ?? null}
      acpBusy={acp?.busy ?? false}
      acpLoadingHistory={acp?.loadingHistory ?? false}
      isAcpView={isAcpView}
      onSelectAcpLive={sessionId => {
        const target = acpLiveSessions.find(item => item.id === sessionId)
        const activate = () => {
          acp?.selectSession(sessionId)
          store.setView('acp')
        }
        if (target?.projectId && target.projectId !== 'unassigned') {
          workspace.navigateProjectTab(target.projectId, activate)
        } else {
          activate()
        }
      }}
      onOpenAcpHistory={item => {
        const activate = () => {
          void acp?.openHistorySession(item)
        }
        if (item.projectId && item.projectId !== 'unassigned') {
          workspace.navigateProjectTab(item.projectId, activate)
        } else {
          activate()
        }
      }}
      onDeleteAcpSession={target =>
        acp
          ? acp.deleteSession({
              profileId: target.profileId,
              sessionId: target.sessionId,
              remoteSessionId: target.remoteSessionId,
            })
          : Promise.resolve(false)
      }
      onRefreshAcpHistory={() => {
        void acp?.refreshHistory()
      }}
    />
  )
}
