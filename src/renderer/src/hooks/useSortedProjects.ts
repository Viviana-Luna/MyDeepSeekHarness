/**
 * 已排序代码项目列表订阅 Hook：运行在 renderer。
 * 统一汇聚桌面设置中的项目排序规则、本地项目操作时间戳、原生会话与 ACP 活动/历史信号，
 * 确保项目选择器、输入区工作区胶囊与设置中心项目管理页呈现一致的项目顺序。
 */
import { useMemo } from 'react'
import {
  DEFAULT_DESKTOP_PROJECT_SORT_MODE,
  type DesktopProjectSortMode,
} from '../../../shared/projects.ts'
import type { ProjectSummary } from '../domain/project.ts'
import {
  buildProjectSortSignals,
  sortProjects,
  type ProjectSortSignal,
} from '../domain/project-order.ts'
import { useOptionalAcp, useOptionalAcpLiveSessionsMeta } from '../features/acp/AcpProvider.tsx'
import { useOptionalNativeSessionActivities } from '../features/notifications/DesktopNotificationsProvider.tsx'
import { useWorkspaceSnapshot } from './useWorkspace.ts'

/** 排序后的代码项目列表及其当前排序规则与活跃信号快照。 */
export interface SortedProjectsSnapshot {
  readonly sortMode: DesktopProjectSortMode
  readonly sortedProjects: readonly ProjectSummary[]
  readonly signalsByProjectId: Readonly<Record<string, ProjectSortSignal>>
}

/** 读取并按当前桌面排序规则与实时活跃信号排列代码项目列表。 */
export function useSortedProjects(): SortedProjectsSnapshot {
  const snapshot = useWorkspaceSnapshot()
  const acp = useOptionalAcp()
  const acpLiveSessions = useOptionalAcpLiveSessionsMeta()
  const nativeActivities = useOptionalNativeSessionActivities()
  const sortMode = snapshot.settings?.projectSortMode ?? DEFAULT_DESKTOP_PROJECT_SORT_MODE
  const projects = snapshot.projects ?? []
  const acpHistory = acp?.history

  return useMemo(() => {
    const signalsByProjectId = buildProjectSortSignals({
      projects,
      sessions: snapshot.sessions,
      unreadSessionIds: snapshot.unreadSessionIds,
      awaitingResponseSessionIds: snapshot.awaitingResponseSessionIds,
      pendingInteractionsBySession: snapshot.pendingInteractionsBySession,
      nativeActivities,
      acpLiveSessions,
      acpHistorySessions: acpHistory,
      projectActivityTimestamps: snapshot.projectActivityTimestamps,
    })
    const sortedProjects = sortProjects({
      projects,
      mode: sortMode,
      signalsByProjectId,
      fallbackManualOrder: snapshot.projectManualOrder,
    })
    return { sortMode, sortedProjects, signalsByProjectId }
  }, [
    acpHistory,
    acpLiveSessions,
    nativeActivities,
    projects,
    snapshot.awaitingResponseSessionIds,
    snapshot.pendingInteractionsBySession,
    snapshot.projectActivityTimestamps,
    snapshot.projectManualOrder,
    snapshot.sessions,
    snapshot.unreadSessionIds,
    sortMode,
  ])
}
