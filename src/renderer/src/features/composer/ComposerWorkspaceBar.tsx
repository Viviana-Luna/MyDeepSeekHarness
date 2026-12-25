/**
 * 输入区上方的工作区指示与切换条：在空会话/待建会话下切换新对话工作区，
 * 在左侧栏收缩态下常驻承接当前工作区显示、跨工作区切换、后台未读提示与整组关闭。
 * 运行在 renderer；仅持有菜单展开状态，不创建额外订阅或后台资源。
 */
import { Check, ChevronDown, Folder, FolderKanban, FolderPlus, LoaderCircle, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  resolveDraftProject,
  sessionsForProject,
  WORK_PROJECT_ID,
  type ProjectSummary,
} from '../../domain/project.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { WorkspaceSnapshot } from '../../models/workspace/store.ts'
import { AnchoredMenu } from '../../shared/ui/AnchoredMenu.tsx'
import { GlassControlLayer } from '../../shared/ui/GlassControlSurface.tsx'
import { ProjectPathSwitcher } from '../../shared/ui/ProjectPathSwitcher.tsx'
import { WorktreeBranchPickerPill } from '../worktrees/WorktreeSessionPicker.tsx'
import { SessionRunningIndicator } from '../../shared/ui/SessionRunningIndicator.tsx'
import { useOptionalProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import { useOptionalSourceControl } from '../source-control/SourceControlProvider.tsx'
import type { SourceControlState } from '../source-control/source-control-refresh.ts'
import type { GitSummary } from '../source-control/source-control-types.ts'
import { useWorkspaceTabs } from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import { resolveWorkTabGroups, useOptionalWorkTabs } from '../workspace-tabs/useWorkTabs.ts'
import type { WorkTabGroup } from '../workspace-tabs/work-tab-groups.ts'
import { buildWorkspaceMenuSummary, type WorkspaceMenuEntry } from './workspace-bar-model.ts'
import styles from './ComposerWorkspaceBar.module.css'

function joinClasses(...names: readonly (string | undefined | false)[]): string {
  return names.filter(Boolean).join(' ')
}

function formatBranchTitle(branch: string, ahead: number, behind: number): string {
  const parts = [`当前 Git 分支：${branch}`]
  if (ahead > 0) parts.push(`领先 ${String(ahead)}`)
  if (behind > 0) parts.push(`落后 ${String(behind)}`)
  return parts.join(' · ')
}

function buildTriggerTitle(options: {
  readonly label: string
  readonly path: string | undefined
  readonly otherUnread: number
}): string {
  const { label, path, otherUnread } = options
  const base = path === undefined ? `当前项目：${label}` : `当前项目：${label}（${path}）`
  if (otherUnread > 0) {
    return `${base} · 其他项目有 ${String(otherUnread)} 个会话更新`
  }
  return base
}

/** 仅当 SourceControlProvider 实际加载的 Git 摘要归属与本窗格工作区一致时返回分支，防止分屏或切项目残留串分支。 */
function resolveMatchedBranchSummary(options: {
  readonly activeProject: ProjectSummary | undefined
  readonly projects: readonly ProjectSummary[]
  readonly rootSnapshot: WorkspaceSnapshot
  readonly sourceControl: Pick<SourceControlState, 'gitSummary' | 'gitSummaryProjectId'> | null
}): GitSummary | null {
  const { activeProject, projects, rootSnapshot, sourceControl } = options
  if (activeProject === undefined || sourceControl === null) return null
  const rootSession = (rootSnapshot.sessions ?? []).find(
    item => item.sessionId === rootSnapshot.selectedSessionId,
  )
  const fallbackProjectId =
    rootSnapshot.selectedProjectId ??
    (rootSession === undefined ? rootSnapshot.newSessionProjectId : null) ??
    projects.find(project => project.cwd === rootSession?.cwd)?.id ??
    null
  const summaryProjectId =
    sourceControl.gitSummaryProjectId !== undefined
      ? sourceControl.gitSummaryProjectId
      : fallbackProjectId
  const gitSummary = sourceControl.gitSummary
  if (
    summaryProjectId !== activeProject.id ||
    gitSummary?.available !== true ||
    typeof gitSummary.branch !== 'string' ||
    gitSummary.branch === ''
  ) {
    return null
  }
  return gitSummary
}

function WorkspaceMenuContent({
  entries,
  canCreateWorkspace,
  showCloseGroup,
  onSelect,
  onCloseGroup,
  onCreate,
  onOpenProjectManagement,
}: {
  readonly entries: readonly WorkspaceMenuEntry[]
  readonly canCreateWorkspace: boolean
  readonly showCloseGroup: boolean
  readonly onSelect: (entry: WorkspaceMenuEntry) => void
  readonly onCloseGroup: (group: WorkTabGroup) => void
  readonly onCreate: () => void
  readonly onOpenProjectManagement: () => void
}) {
  return (
    <>
      {entries.length === 0 ? (
        <p className={styles.empty}>暂无可用项目</p>
      ) : (
        entries.map(entry => (
          <div key={entry.id} className={styles.row}>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={entry.isSelected}
              className={styles.option}
              onClick={() => {
                onSelect(entry)
              }}
            >
              <span className={styles.mark}>
                {entry.isSelected && <Check size={14} aria-hidden="true" />}
              </span>
              <span className={styles.optionText}>
                <strong>{entry.name}</strong>
                <small>{entry.detail}</small>
              </span>
              {entry.running && <SessionRunningIndicator size={13} />}
              {entry.unreadCount > 0 && (
                <span className={styles.unreadBadge} aria-label="有未读更新">
                  {entry.unreadCount}
                </span>
              )}
            </button>
            {showCloseGroup && entry.group !== undefined && entry.group.tabs.length > 0 && (
              <button
                type="button"
                role="menuitem"
                className={joinClasses('session-group-close', styles.closeGroup)}
                aria-label={`关闭 ${entry.name} 的全部标签`}
                title="关闭此项目的全部标签"
                onClick={() => {
                  onCloseGroup(entry.group!)
                }}
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        ))
      )}
      {canCreateWorkspace && (
        <>
          {entries.length > 0 && <hr className={styles.divider} />}
          <button type="button" role="menuitem" className={styles.createAction} onClick={onCreate}>
            <FolderPlus size={14} aria-hidden="true" />
            <span>打开项目目录…</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={styles.createAction}
            onClick={onOpenProjectManagement}
          >
            <FolderKanban size={14} aria-hidden="true" />
            <span>项目管理…</span>
          </button>
        </>
      )}
    </>
  )
}

function switchActiveWorkspaceTarget(options: {
  readonly entry: WorkspaceMenuEntry
  readonly snapshot: WorkspaceSnapshot
  readonly projectWorkspace: ReturnType<typeof useOptionalProjectWorkspace>
  readonly store: ReturnType<typeof useWorkspaceStore>
}): void {
  const { entry, snapshot, projectWorkspace, store } = options
  if (entry.isSelected) return
  const groupTabs = entry.group?.tabs ?? []
  const targetTab = groupTabs.find(tab => tab.unread) ?? groupTabs[0]
  if (targetTab !== undefined) {
    targetTab.select()
    return
  }
  if (entry.project === undefined) return
  if (snapshot.selectedProjectId !== null) {
    if (projectWorkspace !== null) projectWorkspace.selectProject(entry.project.id)
    else store.selectProject(entry.project.id)
    return
  }
  const projectSessions = sessionsForProject(snapshot.sessions ?? [], entry.project)
  const targetSession = projectSessions.find(item => !item.blank) ?? projectSessions[0]
  if (targetSession !== undefined) {
    if (projectWorkspace !== null) projectWorkspace.selectSession(targetSession.sessionId)
    else store.selectSession(targetSession.sessionId)
    return
  }
  if (projectWorkspace !== null) projectWorkspace.createSession(entry.project.id)
  else store.enterNewSessionWelcome(entry.project.id)
}

function closeWorkspaceGroupTabs(options: {
  readonly group: WorkTabGroup
  readonly activeProjectId: string | undefined
  readonly projectWorkspace: ReturnType<typeof useOptionalProjectWorkspace>
  readonly sourceControl: ReturnType<typeof useOptionalSourceControl>
  readonly store: ReturnType<typeof useWorkspaceStore>
}): void {
  const { group, activeProjectId, projectWorkspace, sourceControl, store } = options
  const sessionIds = group.tabs.filter(tab => tab.kind === 'session').map(tab => tab.id)
  const closeNonSession = () => {
    for (const tab of group.tabs) {
      if (!['session', 'file', 'diff'].includes(tab.kind)) tab.close()
    }
    if (group.id === activeProjectId) sourceControl?.closeDiffs()
  }
  if (projectWorkspace !== null && group.id === activeProjectId) {
    projectWorkspace.closeProjectTabs(sessionIds, closeNonSession)
    return
  }
  closeNonSession()
  for (const id of sessionIds) {
    if (projectWorkspace !== null) projectWorkspace.closeSessionTab(id)
    else store.closeSessionTab(id)
  }
}

function hasPendingSessionDraft(
  snapshot: WorkspaceSnapshot,
  scopedSessionId: string | null,
): boolean {
  if (scopedSessionId === null) {
    return (snapshot.newSessionDraft ?? '').trim() !== ''
  }
  return (
    (snapshot.sessionDrafts?.[scopedSessionId] ?? '').trim() !== '' ||
    (snapshot.sessionAttachments?.[scopedSessionId]?.length ?? 0) > 0 ||
    (snapshot.sessionFiles?.[scopedSessionId]?.length ?? 0) > 0
  )
}

function switchDraftProjectTarget(options: {
  readonly projectId: string
  readonly scopedSessionId: string | null
  readonly projectWorkspace: ReturnType<typeof useOptionalProjectWorkspace>
  readonly store: ReturnType<typeof useWorkspaceStore>
  readonly workspaceTabs: ReturnType<typeof useWorkspaceTabs>
}): void {
  const { projectId, scopedSessionId, projectWorkspace, store, workspaceTabs } = options
  const syncSplitAfterSwitch = (nextSessionId: string) => {
    if (scopedSessionId !== null && scopedSessionId !== nextSessionId) {
      workspaceTabs?.replaceSplitTab(scopedSessionId, nextSessionId)
    }
  }
  if (projectWorkspace !== null) {
    projectWorkspace.switchDraftWorkspace(projectId, {
      sessionId: scopedSessionId,
      onSwitched: syncSplitAfterSwitch,
    })
    return
  }
  void store.switchDraftWorkspace(projectId, scopedSessionId).then(hasSwitched => {
    const nextSessionId = store.getSnapshot().selectedSessionId
    if (hasSwitched && nextSessionId !== null) syncSplitAfterSwitch(nextSessionId)
  })
}

function computeWorkspaceBarLabel(options: {
  readonly activeProject: ProjectSummary | undefined
  readonly activeGroup: WorkTabGroup | undefined
  readonly sessionCwd: string | undefined
  readonly isCollapsedNavigation: boolean
  readonly isDraftSession: boolean
}): string {
  const { activeProject, activeGroup, sessionCwd, isCollapsedNavigation, isDraftSession } = options
  if (activeProject !== undefined) return activeProject.name
  if (isCollapsedNavigation && activeGroup !== undefined) return activeGroup.name
  if (sessionCwd !== undefined) return sessionCwd
  return isDraftSession ? '选择项目' : '历史会话'
}

function buildWorkspaceBarActions(options: {
  readonly setIsOpen: (open: boolean) => void
  readonly triggerRef: React.RefObject<HTMLButtonElement | null>
  readonly isCollapsedNavigation: boolean
  readonly isDraftSession: boolean
  readonly snapshot: WorkspaceSnapshot
  readonly scopedSessionId: string | null
  readonly activeProjectId: string | undefined
  readonly projectWorkspace: ReturnType<typeof useOptionalProjectWorkspace>
  readonly sourceControl: ReturnType<typeof useOptionalSourceControl>
  readonly store: ReturnType<typeof useWorkspaceStore>
  readonly workspaceTabs: ReturnType<typeof useWorkspaceTabs>
  readonly onSelectProject?: ((projectId: string) => void) | undefined
}) {
  const {
    setIsOpen,
    triggerRef,
    isCollapsedNavigation,
    isDraftSession,
    snapshot,
    scopedSessionId,
    activeProjectId,
    projectWorkspace,
    sourceControl,
    store,
    workspaceTabs,
    onSelectProject,
  } = options
  return {
    selectEntry: (entry: WorkspaceMenuEntry) => {
      setIsOpen(false)
      if (onSelectProject !== undefined && entry.project !== undefined) {
        onSelectProject(entry.project.id)
        triggerRef.current?.focus()
        return
      }
      const shouldSwitchOpenedGroup =
        isCollapsedNavigation &&
        !entry.isSelected &&
        !hasPendingSessionDraft(snapshot, scopedSessionId) &&
        (entry.group?.tabs.length ?? 0) > 0
      if (isDraftSession && entry.project !== undefined && !shouldSwitchOpenedGroup) {
        switchDraftProjectTarget({
          projectId: entry.project.id,
          scopedSessionId,
          projectWorkspace,
          store,
          workspaceTabs,
        })
      } else {
        switchActiveWorkspaceTarget({ entry, snapshot, projectWorkspace, store })
      }
      triggerRef.current?.focus()
    },
    closeWorkspaceGroup: (group: WorkTabGroup) => {
      setIsOpen(false)
      closeWorkspaceGroupTabs({ group, activeProjectId, projectWorkspace, sourceControl, store })
      triggerRef.current?.focus()
    },
    openNewWorkspace: () => {
      setIsOpen(false)
      if (projectWorkspace !== null) projectWorkspace.createWorkspace()
      else void store.createWorkspace()
    },
    openProjectManagement: () => {
      setIsOpen(false)
      store.openSettings('projects')
    },
  }
}

function isSelectableWorkspaceSpace(project: ProjectSummary): boolean {
  return (
    project.source === 'workspace' || project.cwd !== undefined || project.id === WORK_PROJECT_ID
  )
}

function useWorkspaceBarState(options: {
  readonly overrideProjectId?: string | null | undefined
  readonly onSelectProject?: ((projectId: string) => void) | undefined
}) {
  const { overrideProjectId, onSelectProject } = options
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const projectWorkspace = useOptionalProjectWorkspace()
  const sourceControl = useOptionalSourceControl()
  const workspaceTabs = useWorkspaceTabs()
  const workTabs = useOptionalWorkTabs()
  const [isOpen, setIsOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const dismiss = useCallback(() => {
    setIsOpen(false)
  }, [])

  const projects = snapshot.projects ?? []
  const workProject = snapshot.workProject ?? null
  const allSpaces = useMemo(
    () => (workProject ? [workProject, ...projects] : projects),
    [projects, workProject],
  )
  const sessions = snapshot.sessions ?? []
  const session = sessions.find(item => item.sessionId === snapshot.selectedSessionId)
  const scopedSessionId = session?.sessionId ?? null
  const hasOverride = overrideProjectId !== undefined
  const isDraftSession = hasOverride ? true : session === undefined || session.blank === true
  const isCollapsedNavigation = snapshot.navigationCollapsed === true
  const selectableProjects = useMemo(
    () => allSpaces.filter(isSelectableWorkspaceSpace),
    [allSpaces],
  )
  const activeProject = useMemo(() => {
    if (hasOverride) {
      return overrideProjectId === null
        ? undefined
        : allSpaces.find(project => project.id === overrideProjectId)
    }
    return resolveDraftProject({
      projects,
      workProject,
      sessions,
      session,
      newSessionProjectId: snapshot.newSessionProjectId ?? null,
      selectedProjectId: snapshot.selectedProjectId ?? null,
    })
  }, [
    allSpaces,
    hasOverride,
    overrideProjectId,
    projects,
    session,
    sessions,
    snapshot.newSessionProjectId,
    snapshot.selectedProjectId,
    workProject,
  ])
  const { groups, activeGroup } = useMemo(
    () => resolveWorkTabGroups(workTabs, allSpaces, activeProject?.id),
    [activeProject?.id, allSpaces, workTabs],
  )
  const activeKey =
    activeProject?.id ?? (!hasOverride && session !== undefined ? 'unassigned' : activeGroup?.id)
  const menuSummary = useMemo(
    () =>
      buildWorkspaceMenuSummary({
        projects: selectableProjects,
        groups,
        activeKey,
        includeUnassignedGroup: !hasOverride && isCollapsedNavigation,
        showTabStats: !hasOverride && isCollapsedNavigation,
      }),
    [activeKey, groups, hasOverride, isCollapsedNavigation, selectableProjects],
  )

  useEffect(() => {
    setIsOpen(false)
  }, [
    overrideProjectId,
    snapshot.selectedSessionId,
    snapshot.selectedProjectId,
    snapshot.newSessionProjectId,
    isCollapsedNavigation,
  ])

  const canCreateWorkspace = snapshot.workspaceCapability === 'available'
  const canSwitch =
    snapshot.hostStatus?.kind === 'ready' &&
    !snapshot.creatingSession &&
    (menuSummary.entries.length > 0 || canCreateWorkspace)
  const workspaceLabel = computeWorkspaceBarLabel({
    activeProject,
    activeGroup,
    sessionCwd: hasOverride ? undefined : session?.cwd,
    isCollapsedNavigation: !hasOverride && isCollapsedNavigation,
    isDraftSession,
  })
  const otherUnread = !hasOverride && isCollapsedNavigation ? menuSummary.otherUnread : 0
  const otherRunning = !hasOverride && isCollapsedNavigation ? menuSummary.otherRunning : false
  const actions = buildWorkspaceBarActions({
    setIsOpen,
    triggerRef,
    isCollapsedNavigation,
    isDraftSession,
    snapshot,
    scopedSessionId,
    activeProjectId: activeProject?.id,
    projectWorkspace,
    sourceControl,
    store,
    workspaceTabs,
    onSelectProject,
  })

  const isWorkMode = hasOverride
    ? activeProject?.id === WORK_PROJECT_ID
    : snapshot.selectedProjectId === WORK_PROJECT_ID || activeProject?.id === WORK_PROJECT_ID

  return {
    isWorkMode,
    activeProject,
    isOpen,
    setIsOpen,
    dismiss,
    triggerRef,
    isDraftSession,
    creatingSession: snapshot.creatingSession,
    canCreateWorkspace,
    canSwitch,
    workspaceLabel,
    workspaceTitle: buildTriggerTitle({
      label: workspaceLabel,
      path: activeProject?.displayPath ?? session?.cwd,
      otherUnread,
    }),
    workspaceAriaLabel:
      otherUnread > 0
        ? `项目：${workspaceLabel}，其他项目有 ${String(otherUnread)} 个会话更新`
        : `项目：${workspaceLabel}`,
    otherUnread,
    otherRunning,
    activeBranch: resolveMatchedBranchSummary({
      activeProject,
      projects,
      rootSnapshot: store.getSnapshot(),
      sourceControl,
    }),
    entries: menuSummary.entries,
    showCloseGroup: isCollapsedNavigation && projectWorkspace !== null,
    ...actions,
  }
}

/** 输入区上方工作区切换条属性。 */
export interface ComposerWorkspaceBarProps {
  readonly trailing?: ReactNode | undefined
  /** 在 ACP 贴底草稿等外部托管场景下显式指定当前项目标识，避免回落到原生会话上下文。 */
  readonly overrideProjectId?: string | null | undefined
  /** 在外部托管场景下接管项目切换动作，切换后保持留在原模式而非切回原生会话。 */
  readonly onSelectProject?: ((projectId: string) => void) | undefined
}

/**
 * 在空会话/待建会话或左侧栏收缩态下于输入框正上方展示当前项目切换胶囊、多路径选择与 Git 分支提示，
 * 并支持通过 `trailing` 在同一行最右侧并列展示贴底紧凑预设选择器。
 */
export function ComposerWorkspaceBar({
  trailing,
  overrideProjectId,
  onSelectProject,
}: ComposerWorkspaceBarProps = {}) {
  const state = useWorkspaceBarState({ overrideProjectId, onSelectProject })
  const hasTrailing = trailing !== undefined && trailing !== null
  if (state.isWorkMode && !hasTrailing) return null
  return (
    <div
      className={joinClasses('composer-workspace-bar', styles.bar)}
      data-composer-workspace-bar="true"
      data-workspace-bar-mode={state.isDraftSession ? 'draft' : 'switch'}
      role="group"
      aria-label={state.isWorkMode ? '会话配置' : '当前项目'}
    >
      {!state.isWorkMode && (
        <>
          <button
            ref={state.triggerRef}
            data-glass-host=""
            type="button"
            className={joinClasses('composer-workspace-trigger', styles.pill)}
            aria-label={state.workspaceAriaLabel}
            aria-haspopup="menu"
            aria-expanded={state.isOpen}
            title={state.workspaceTitle}
            disabled={!state.canSwitch}
            onClick={() => {
              state.setIsOpen(value => !value)
            }}
          >
            <GlassControlLayer disabled={!state.canSwitch} active={state.isOpen} />
            {state.creatingSession ? (
              <LoaderCircle className="spin" size={13} aria-hidden="true" />
            ) : (
              <Folder size={13} aria-hidden="true" />
            )}
            <span className={styles.label}>{state.workspaceLabel}</span>
            {state.otherRunning && <SessionRunningIndicator size={12} label="其他项目进行中" />}
            {state.otherUnread > 0 && (
              <span
                className={joinClasses('session-group-unread', styles.unreadBadge)}
                data-workspace-unread="true"
              >
                {state.otherUnread}
              </span>
            )}
            <ChevronDown
              size={12}
              className={joinClasses(styles.chevron, state.isOpen && styles.chevronOpen)}
              aria-hidden="true"
            />
          </button>
          <ProjectPathSwitcher project={state.activeProject} variant="pill" side="top" />
          {state.activeBranch !== null && state.activeBranch.branch !== null && (
            <WorktreeBranchPickerPill
              branch={state.activeBranch.branch}
              title={formatBranchTitle(
                state.activeBranch.branch,
                state.activeBranch.ahead,
                state.activeBranch.behind,
              )}
              pillClassName={joinClasses(styles.pill, styles.branchPill)}
              labelClassName={styles.label ?? ''}
              glassLayer={<GlassControlLayer />}
            />
          )}
          <AnchoredMenu
            open={state.isOpen}
            anchorRef={state.triggerRef}
            side="top"
            align="start"
            motion="morph"
            className={joinClasses('composer-workspace-menu', styles.menu)}
            label="选择项目"
            onDismiss={state.dismiss}
          >
            <WorkspaceMenuContent
              entries={state.entries}
              canCreateWorkspace={state.canCreateWorkspace}
              showCloseGroup={state.showCloseGroup}
              onSelect={state.selectEntry}
              onCloseGroup={state.closeWorkspaceGroup}
              onCreate={state.openNewWorkspace}
              onOpenProjectManagement={state.openProjectManagement}
            />
          </AnchoredMenu>
        </>
      )}
      {hasTrailing && <div className={styles.trailing}>{trailing}</div>}
    </div>
  )
}
