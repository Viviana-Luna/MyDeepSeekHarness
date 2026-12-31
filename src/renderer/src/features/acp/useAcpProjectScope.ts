/**
 * ACP 工作区项目归属与活跃项目同步 Hook：运行在 renderer。
 * 从 `AcpProvider` 拆出以保持 Provider 主文件精简，负责多路径项目归属判定、跨空间（Code/Work/各项目）
 * 活跃 ACP 会话记忆恢复、历史拉取目标装配与活动 ACP 项目同步。
 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import {
  normalizeProjectPath,
  projectContainsPath,
  projectPathsOf,
  WORK_PROJECT_ID,
} from '../../domain/project.ts'
import type { WorkspaceSnapshot, WorkspaceStore } from '../../models/workspace/store.ts'
import type { AcpSessionStore } from './acp-session-store.ts'
import type { AcpHistorySessionItem, AcpLiveSessionState } from './acp-types.ts'
import type { useAcpLocalState } from './useAcpLocalState.ts'
import { useAcpSessionSubscriptions } from './useAcpRuntimeSync.tsx'

type WorkspaceSpaceSummary = WorkspaceSnapshot['projects'][number]

function hasExplicitSpaceId(projectId: string): boolean {
  if (projectId === WORK_PROJECT_ID) return true
  return projectId !== '' && projectId !== 'unassigned' && !projectId.startsWith('project:')
}

function matchesProjectSummary(
  summary: AcpLiveSessionState['summary'],
  project: WorkspaceSpaceSummary,
): boolean {
  if (summary.projectId === project.id) return true
  if (hasExplicitSpaceId(summary.projectId)) return false
  return Boolean(summary.cwd) && projectContainsPath(project, summary.cwd)
}

function findMatchingSpaceId(
  summary: AcpLiveSessionState['summary'],
  spaces: readonly WorkspaceSpaceSummary[],
): string | null {
  const matched = spaces.find(space => matchesProjectSummary(summary, space))
  if (matched) return matched.id
  return summary.projectId && summary.projectId !== 'unassigned' ? summary.projectId : null
}

/** 根据目标工作空间、当前选中项与各空间记忆，决定切入该空间后应展示的活跃 ACP 会话。 */
export function resolveAcpSessionForProjectScope(input: {
  readonly focusedProject: WorkspaceSpaceSummary
  readonly currentSessionId: string | null
  readonly rememberedSessionId: string | null
  readonly allSessions: Readonly<Record<string, AcpLiveSessionState>>
  readonly sessionOrder: readonly string[]
}): string | null {
  const { focusedProject, currentSessionId, rememberedSessionId, allSessions, sessionOrder } = input
  if (currentSessionId) {
    const current = allSessions[currentSessionId]
    if (current && matchesProjectSummary(current.summary, focusedProject)) return currentSessionId
  }
  if (rememberedSessionId) {
    const remembered = allSessions[rememberedSessionId]
    if (remembered && matchesProjectSummary(remembered.summary, focusedProject)) {
      return rememberedSessionId
    }
  }
  if (!currentSessionId) return null
  const orderedMatch = sessionOrder.findLast(id => {
    const entry = allSessions[id]
    return entry !== undefined && matchesProjectSummary(entry.summary, focusedProject)
  })
  if (orderedMatch) return orderedMatch
  const fallback = Object.values(allSessions).find(entry =>
    matchesProjectSummary(entry.summary, focusedProject),
  )
  return fallback?.summary.id ?? null
}

function useRememberAcpProjectSession(input: {
  readonly availableSpaces: readonly WorkspaceSpaceSummary[]
  readonly activeSessionId: string | null
  readonly sessionStore: AcpSessionStore
  readonly rememberedByProjectRef: { readonly current: Map<string, string> }
}): void {
  const { availableSpaces, activeSessionId, sessionStore, rememberedByProjectRef } = input
  useEffect(() => {
    if (!activeSessionId) return
    const entry = sessionStore.getSession(activeSessionId)
    if (!entry) return
    const spaceId = findMatchingSpaceId(entry.summary, availableSpaces)
    if (spaceId) rememberedByProjectRef.current.set(spaceId, activeSessionId)
  }, [activeSessionId, availableSpaces, rememberedByProjectRef, sessionStore])
}

function useRestoreScopedAcpSession(input: {
  readonly availableSpaces: readonly WorkspaceSpaceSummary[]
  readonly focusedProject: WorkspaceSpaceSummary | undefined
  readonly activeSessionIdRef: { readonly current: string | null }
  readonly sessionOrderRef: { readonly current: readonly string[] }
  readonly rememberedByProjectRef: { readonly current: Map<string, string> }
  readonly sessionStore: AcpSessionStore
  readonly setDraftProjectId: (id: string | null) => void
  readonly setActiveSessionId: (id: string | null) => void
}): void {
  const {
    availableSpaces,
    focusedProject,
    activeSessionIdRef,
    sessionOrderRef,
    rememberedByProjectRef,
    sessionStore,
    setDraftProjectId,
    setActiveSessionId,
  } = input
  useEffect(() => {
    if (!focusedProject) return
    setDraftProjectId(focusedProject.id)
    const allSessions = sessionStore.getAll()
    const currentId = activeSessionIdRef.current
    if (currentId) {
      const currentEntry = allSessions[currentId]
      const currentSpaceId = currentEntry
        ? findMatchingSpaceId(currentEntry.summary, availableSpaces)
        : null
      if (currentSpaceId) rememberedByProjectRef.current.set(currentSpaceId, currentId)
    }
    const rememberedId = rememberedByProjectRef.current.get(focusedProject.id) ?? null
    const nextId = resolveAcpSessionForProjectScope({
      focusedProject,
      currentSessionId: currentId,
      rememberedSessionId: rememberedId,
      allSessions,
      sessionOrder: sessionOrderRef.current,
    })
    if (nextId !== currentId) setActiveSessionId(nextId)
  }, [
    activeSessionIdRef,
    availableSpaces,
    focusedProject,
    rememberedByProjectRef,
    sessionOrderRef,
    sessionStore,
    setActiveSessionId,
    setDraftProjectId,
  ])
}

/**
 * 将历史 ACP 会话记录归一化到当前已打开工作空间的有效 `(projectId, workspaceId)`：
 * 多路径项目优先保留原目录对应的有效工作区，项目目录变更后自动回退至项目当前有效工作区。
 */
export function resolveAcpHistoryTarget(
  item: Pick<AcpHistorySessionItem, 'projectId' | 'workspaceId' | 'cwd'>,
  availableSpaces: readonly WorkspaceSpaceSummary[],
): { readonly projectId: string; readonly workspaceId: string | null } {
  const matchedSpace =
    availableSpaces.find(space => space.id === item.projectId) ??
    (!hasExplicitSpaceId(item.projectId) && item.cwd
      ? availableSpaces.find(space => projectContainsPath(space, item.cwd))
      : undefined)
  if (!matchedSpace) {
    return { projectId: item.projectId, workspaceId: item.workspaceId }
  }
  if (matchedSpace.source !== 'workspace') {
    return { projectId: matchedSpace.id, workspaceId: null }
  }
  const paths = projectPathsOf(matchedSpace)
  if (paths.length === 0) {
    return { projectId: matchedSpace.id, workspaceId: null }
  }
  const normalizedCwd = normalizeProjectPath(item.cwd)
  const byCwd = normalizedCwd
    ? paths.find(
        entry =>
          entry.workspaceId !== undefined && normalizeProjectPath(entry.cwd) === normalizedCwd,
      )
    : undefined
  const byWorkspaceId = item.workspaceId
    ? paths.find(entry => entry.workspaceId === item.workspaceId)
    : undefined
  return {
    projectId: matchedSpace.id,
    workspaceId: byCwd?.workspaceId ?? byWorkspaceId?.workspaceId ?? matchedSpace.workspaceId,
  }
}

/** 传入 `useAcpProjectScope` 的工作空间、草稿与会话存储依赖。 */
export interface UseAcpProjectScopeInput {
  readonly projects: WorkspaceSnapshot['projects']
  readonly workProject: WorkspaceSnapshot['workProject']
  readonly selectedProjectId: string | null
  readonly draftProjectId: string | null
  readonly activeSessionId: string | null
  readonly activeSessionIdRef: { readonly current: string | null }
  readonly sessionOrderRef: { readonly current: readonly string[] }
  readonly sessionStore: AcpSessionStore
  readonly setDraftProjectId: (id: string | null) => void
  readonly setActiveSessionId: (id: string | null) => void
}

function resolveSpaceWorkspaceId(space: WorkspaceSpaceSummary): string | null {
  if (space.source !== 'workspace') return null
  return projectPathsOf(space).length === 0 ? null : space.workspaceId
}

function pickActiveAcpProject(input: {
  readonly preferredProjectId?: string | undefined
  readonly focusedProject: WorkspaceSpaceSummary | undefined
  readonly draftProjectId: string | null
  readonly availableSpaces: readonly WorkspaceSpaceSummary[]
  readonly realProjects: readonly WorkspaceSpaceSummary[]
  readonly workProject: WorkspaceSnapshot['workProject']
}): { readonly projectId: string; readonly workspaceId: string | null } | null {
  const targetId = input.preferredProjectId ?? input.focusedProject?.id ?? input.draftProjectId
  const matched = targetId ? input.availableSpaces.find(item => item.id === targetId) : undefined
  const current =
    matched ?? input.focusedProject ?? input.realProjects[0] ?? input.workProject ?? undefined
  if (!current) return null
  return {
    projectId: current.id,
    workspaceId: resolveSpaceWorkspaceId(current),
  }
}

/** 维护 ACP 草稿/活动会话与当前选中项目之间的双向归属同步与跨空间切回记忆。 */
export function useAcpProjectScope(input: UseAcpProjectScopeInput) {
  const { projects, workProject, selectedProjectId, draftProjectId, activeSessionId } = input
  const rememberedByProjectRef = useRef(new Map<string, string>())
  const realProjects = useMemo(
    () => projects.filter(item => item.source === 'workspace' || Boolean(item.cwd)),
    [projects],
  )
  const availableSpaces = useMemo(
    () => (workProject ? [workProject, ...realProjects] : realProjects),
    [realProjects, workProject],
  )
  const focusedProject =
    selectedProjectId !== null
      ? availableSpaces.find(item => item.id === selectedProjectId)
      : undefined

  useRememberAcpProjectSession({
    availableSpaces,
    activeSessionId,
    sessionStore: input.sessionStore,
    rememberedByProjectRef,
  })
  useRestoreScopedAcpSession({
    availableSpaces,
    focusedProject,
    activeSessionIdRef: input.activeSessionIdRef,
    sessionOrderRef: input.sessionOrderRef,
    rememberedByProjectRef,
    sessionStore: input.sessionStore,
    setDraftProjectId: input.setDraftProjectId,
    setActiveSessionId: input.setActiveSessionId,
  })

  const clearRememberedProjectSession = useCallback((projectId: string | null) => {
    if (projectId) rememberedByProjectRef.current.delete(projectId)
  }, [])

  const resolveActiveProject = useCallback(
    (preferredProjectId?: string) =>
      pickActiveAcpProject({
        preferredProjectId,
        focusedProject,
        draftProjectId,
        availableSpaces,
        realProjects,
        workProject,
      }),
    [availableSpaces, draftProjectId, focusedProject, realProjects, workProject],
  )

  const resolveHistoryTarget = useCallback(
    (item: Pick<AcpHistorySessionItem, 'projectId' | 'workspaceId' | 'cwd'>) =>
      resolveAcpHistoryTarget(item, availableSpaces),
    [availableSpaces],
  )

  const historyTargets = useMemo(() => {
    const list = focusedProject ? [focusedProject] : availableSpaces
    return list.map(item => ({
      projectId: item.id,
      workspaceId: resolveSpaceWorkspaceId(item),
    }))
  }, [availableSpaces, focusedProject])

  return {
    focusedProject,
    resolveActiveProject,
    resolveHistoryTarget,
    historyTargets,
    clearRememberedProjectSession,
  }
}

/** 订阅活动 ACP 会话事件流、清理远端关闭的僵尸会话，并在受管项目被删除时自动刷新 ACP 状态与历史。 */
export function useAcpRemoteLifecycle(input: {
  readonly projects: readonly {
    readonly id: string
    readonly managedProjectId?: string | undefined
  }[]
  readonly hostReady: boolean
  readonly state: ReturnType<typeof useAcpLocalState>
  readonly activeSessionIdRef: { current: string | null }
  readonly sessionOrderRef: { current: readonly string[] }
  readonly activeViewRef: { current: string }
  readonly sessionStore: AcpSessionStore
  readonly onRemoveWorkTab: (tabId: string) => void
  readonly refreshStatus: (options?: { readonly replaceHistory?: boolean }) => Promise<void>
}): void {
  const {
    projects,
    hostReady,
    state,
    activeSessionIdRef,
    sessionOrderRef,
    activeViewRef,
    sessionStore,
    onRemoveWorkTab,
    refreshStatus,
  } = input
  const previousIdsRef = useRef<Set<string> | null>(null)
  const managedIdsKey = projects
    .filter(item => item.managedProjectId !== undefined)
    .map(item => item.id)
    .toSorted()
    .join('|')

  useEffect(() => {
    const currentIds = new Set(managedIdsKey ? managedIdsKey.split('|') : [])
    const previous = previousIdsRef.current
    previousIdsRef.current = currentIds
    if (!hostReady || !state.enabled || previous === null) return
    if ([...previous].some(id => !currentIds.has(id))) {
      void refreshStatus({ replaceHistory: true })
    }
  }, [hostReady, managedIdsKey, refreshStatus, state.enabled])

  const handleRemoteSessionClosed = useCallback(
    (closedId: string) => {
      const nextOrder = sessionOrderRef.current.filter(id => id !== closedId)
      sessionOrderRef.current = nextOrder
      sessionStore.setOrder(nextOrder)
      sessionStore.updateSession(closedId, () => undefined)
      state.setSessionOrder(prev => prev.filter(id => id !== closedId))
      state.setActiveSessionId(current => (current === closedId ? null : current))
      onRemoveWorkTab(`acp:${closedId}`)
    },
    [
      onRemoveWorkTab,
      sessionOrderRef,
      sessionStore,
      state.setActiveSessionId,
      state.setSessionOrder,
    ],
  )

  useAcpSessionSubscriptions({
    sessionOrder: state.sessionOrder,
    activeSessionIdRef,
    activeViewRef,
    sessionStore,
    setCatalogs: state.setCatalogs,
    setError: state.setError,
    onSessionClosed: handleRemoteSessionClosed,
  })
}

/** 全部项目模式下将当前活动 ACP 会话（或草稿）的项目归属同步到工作台主状态，避免右侧栏串台。 */
export function useSyncActiveAcpProject(input: {
  readonly sessionStore: AcpSessionStore
  readonly activeSessionId: string | null
  readonly draftProjectId: string | null
  readonly store: WorkspaceStore
}): void {
  const { sessionStore, activeSessionId, draftProjectId, store } = input
  useEffect(() => {
    const syncActiveAcpProject = (): void => {
      const activeSummary = activeSessionId
        ? sessionStore.getSession(activeSessionId)?.summary
        : undefined
      const projectId =
        activeSummary?.projectId && activeSummary.projectId !== 'unassigned'
          ? activeSummary.projectId
          : draftProjectId
      store.setActiveAcpProjectId?.(projectId ?? null)
    }
    syncActiveAcpProject()
    return sessionStore.subscribeMeta(syncActiveAcpProject)
  }, [activeSessionId, draftProjectId, sessionStore, store])

  useEffect(
    () => () => {
      store.setActiveAcpProjectId?.(null)
    },
    [store],
  )
}
