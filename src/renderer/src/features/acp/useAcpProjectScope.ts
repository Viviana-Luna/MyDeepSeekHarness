/**
 * ACP 工作区项目归属与活跃项目同步 Hook：运行在 renderer。
 * 从 `AcpProvider` 拆出以保持 Provider 主文件精简，负责多路径项目归属判定、跨空间（Code/Work/各项目）
 * 活跃 ACP 会话记忆恢复、历史拉取目标装配与活动 ACP 项目同步。
 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { projectContainsPath } from '../../domain/project.ts'
import type { WorkspaceSnapshot, WorkspaceStore } from '../../models/workspace/store.ts'
import type { AcpSessionStore } from './acp-session-store.ts'
import type { AcpLiveSessionState } from './acp-types.ts'

type WorkspaceSpaceSummary = WorkspaceSnapshot['projects'][number]

function matchesProjectSummary(
  summary: AcpLiveSessionState['summary'],
  project: WorkspaceSpaceSummary,
): boolean {
  if (summary.cwd && projectContainsPath(project, summary.cwd)) return true
  return summary.projectId === project.id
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

/** 维护 ACP 草稿/活动会话与当前选中项目之间的双向归属同步与跨空间切回记忆。 */
export function useAcpProjectScope(input: {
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
}) {
  const {
    projects,
    workProject,
    selectedProjectId,
    draftProjectId,
    activeSessionId,
    activeSessionIdRef,
    sessionOrderRef,
    sessionStore,
    setDraftProjectId,
    setActiveSessionId,
  } = input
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
    sessionStore,
    rememberedByProjectRef,
  })
  useRestoreScopedAcpSession({
    availableSpaces,
    focusedProject,
    activeSessionIdRef,
    sessionOrderRef,
    rememberedByProjectRef,
    sessionStore,
    setDraftProjectId,
    setActiveSessionId,
  })

  const clearRememberedProjectSession = useCallback((projectId: string | null) => {
    if (!projectId) return
    rememberedByProjectRef.current.delete(projectId)
  }, [])

  const resolveActiveProject = useCallback(
    (preferredProjectId?: string) => {
      const targetId = preferredProjectId ?? focusedProject?.id ?? draftProjectId
      const matched = targetId ? availableSpaces.find(item => item.id === targetId) : undefined
      const current = matched ?? focusedProject ?? realProjects[0] ?? workProject ?? undefined
      if (!current) return null
      const workspaceId = current.source === 'workspace' ? current.workspaceId : null
      return { projectId: current.id, workspaceId }
    },
    [availableSpaces, draftProjectId, focusedProject, realProjects, workProject],
  )

  const historyTargets = useMemo(() => {
    const list = focusedProject ? [focusedProject] : availableSpaces
    return list.map(item => ({
      projectId: item.id,
      workspaceId: item.source === 'workspace' ? item.workspaceId : null,
    }))
  }, [availableSpaces, focusedProject])

  return { focusedProject, resolveActiveProject, historyTargets, clearRememberedProjectSession }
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
