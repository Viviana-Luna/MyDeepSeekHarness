/**
 * ACP 工作区项目归属与活跃项目同步 Hook：运行在 renderer。
 * 从 `AcpProvider` 拆出以保持 Provider 主文件精简，负责多路径项目归属判定、历史拉取目标装配
 * 与全部项目模式下的活动 ACP 项目同步。
 */
import { useCallback, useEffect, useMemo } from 'react'
import { projectContainsPath } from '../../domain/project.ts'
import type { WorkspaceSnapshot, WorkspaceStore } from '../../models/workspace/store.ts'
import type { AcpSessionStore } from './acp-session-store.ts'
import type { AcpLiveSessionState } from './acp-types.ts'

function matchesProjectSummary(
  summary: AcpLiveSessionState['summary'],
  project: WorkspaceSnapshot['projects'][number],
): boolean {
  if (summary.cwd && projectContainsPath(project, summary.cwd)) return true
  return summary.projectId === project.id
}

/** 维护 ACP 草稿/活动会话与当前选中项目之间的双向归属同步。 */
export function useAcpProjectScope(input: {
  readonly projects: WorkspaceSnapshot['projects']
  readonly workProject: WorkspaceSnapshot['workProject']
  readonly selectedProjectId: string | null
  readonly draftProjectId: string | null
  readonly activeSessionIdRef: { readonly current: string | null }
  readonly sessionStore: AcpSessionStore
  readonly setDraftProjectId: (id: string | null) => void
  readonly setActiveSessionId: (id: string | null) => void
}) {
  const {
    projects,
    workProject,
    selectedProjectId,
    draftProjectId,
    activeSessionIdRef,
    sessionStore,
    setDraftProjectId,
    setActiveSessionId,
  } = input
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

  useEffect(() => {
    if (!focusedProject) return
    setDraftProjectId(focusedProject.id)
    const currentId = activeSessionIdRef.current
    if (!currentId) return
    const allSessions = sessionStore.getAll()
    const current = allSessions[currentId]
    if (current && matchesProjectSummary(current.summary, focusedProject)) return
    const sameProject = Object.values(allSessions).find(entry =>
      matchesProjectSummary(entry.summary, focusedProject),
    )
    setActiveSessionId(sameProject?.summary.id ?? null)
  }, [activeSessionIdRef, focusedProject, sessionStore, setActiveSessionId, setDraftProjectId])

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

  return { focusedProject, resolveActiveProject, historyTargets }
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
