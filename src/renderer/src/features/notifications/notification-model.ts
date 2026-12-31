/**
 * 项目选择器内嵌会话预览聚合模型与双通道通知路由纯函数：运行在 renderer。
 * 统一汇总原生与 ACP 会话的待提权/待确认、运行阶段、未读状态与就地审批选项，
 * 并决定通知静默、应用内玻璃浮层与系统原生通知的派发策略。
 */
import type { DesktopOsNotificationMode } from '../../../../shared/appearance.ts'
import type { DesktopSessionActivity } from '../../../../shared/notifications.ts'
import {
  DEFAULT_DESKTOP_PROJECT_SORT_MODE,
  type DesktopProjectSortMode,
} from '../../../../shared/projects.ts'
import type { DesktopPendingInteraction } from '../../../../shared/session-live.ts'
import { sessionsForProject, WORK_PROJECT_ID, type ProjectSummary } from '../../domain/project.ts'
import { buildProjectSortSignals, sortProjects } from '../../domain/project-order.ts'
import { sessionTitle, type SessionSummary } from '../../domain/session.ts'
import type { AcpLiveSessionMeta } from '../acp/acp-session-store.ts'
import type {
  AcpHistorySessionItem,
  AcpPermissionOption,
  AcpPermissionRequest,
  AcpSessionStatus,
} from '../acp/acp-types.ts'

/** 快捷就地审批动作载体（同时兼容原生审批与 ACP 权限审批）。 */
export type QuickApprovalPayload =
  | {
      readonly kind: 'native'
      readonly sessionId: string
      readonly interactionKey: string
      readonly toolName: string
      readonly reason?: string
    }
  | {
      readonly kind: 'acp'
      readonly acpSessionId: string
      readonly requestId: string
      readonly title: string
      readonly allowOnceOptionId: string | null
      readonly rejectOptionId: string | null
    }

/** 项目选择器下拉浮层中的单条会话预览项。 */
export interface ProjectPreviewSessionItem {
  readonly key: string
  readonly kind: 'session' | 'acp'
  readonly sessionId: string
  readonly projectId: string
  readonly title: string
  readonly statusKind: 'approval' | 'question' | 'running' | 'error' | 'unread' | 'idle'
  readonly phaseSummary: string
  readonly updatedAt: number
  readonly badgeLabel?: string
  readonly quickApproval?: QuickApprovalPayload
}

/** 项目选择器下拉浮层中的单个空间分组（Work 或代码项目）。 */
export interface ProjectPreviewGroup {
  readonly projectId: string
  readonly name: string
  readonly subtitle: string
  readonly isWork: boolean
  readonly active: boolean
  readonly pendingCount: number
  readonly runningCount: number
  readonly errorCount: number
  readonly unreadCount: number
  readonly sessions: readonly ProjectPreviewSessionItem[]
}

/** 项目选择器收起态按钮所需的全局状态汇总。 */
export interface ProjectSelectorBadgeSummary {
  readonly pendingCount: number
  readonly runningCount: number
  readonly unreadCount: number
}

/** 从 ACP 权限选项列表中选出「允许本次」与「拒绝」对应的 optionId。 */
export function pickAcpQuickPermissionOptions(options: readonly AcpPermissionOption[]): {
  readonly allowOnceOptionId: string | null
  readonly rejectOptionId: string | null
} {
  const allowOnce =
    options.find(opt => opt.kind === 'allow_once') ??
    options.find(opt => opt.kind.startsWith('allow')) ??
    null
  const reject =
    options.find(opt => opt.kind === 'reject_once') ??
    options.find(opt => opt.kind.startsWith('reject')) ??
    null
  return {
    allowOnceOptionId: allowOnce?.optionId ?? null,
    rejectOptionId: reject?.optionId ?? null,
  }
}

function priorityScore(statusKind: ProjectPreviewSessionItem['statusKind']): number {
  switch (statusKind) {
    case 'approval':
      return 500
    case 'question':
      return 450
    case 'running':
      return 300
    case 'error':
      return 250
    case 'unread':
      return 200
    case 'idle':
      return 50
  }
}

function buildNativePreviewItem(options: {
  readonly session: SessionSummary
  readonly projectId: string
  readonly unread: boolean
  readonly awaiting: boolean
  readonly interactions: readonly DesktopPendingInteraction[]
  readonly activity: DesktopSessionActivity | undefined
}): ProjectPreviewSessionItem {
  const { session, projectId, unread, awaiting, interactions, activity } = options
  const firstApproval = interactions.find(
    (item): item is Extract<DesktopPendingInteraction, { kind: 'approval' }> =>
      item.kind === 'approval',
  )
  const firstQuestion = interactions.find(item => item.kind === 'question')
  let statusKind: ProjectPreviewSessionItem['statusKind'] = 'idle'
  let phaseSummary = '空闲'
  let quickApproval: QuickApprovalPayload | undefined

  if (firstApproval !== undefined) {
    statusKind = 'approval'
    phaseSummary = `待审批：${firstApproval.toolName}`
    quickApproval = {
      kind: 'native',
      sessionId: session.sessionId,
      interactionKey: firstApproval.key,
      toolName: firstApproval.toolName,
      ...(firstApproval.reason ? { reason: firstApproval.reason } : {}),
    }
  } else if (firstQuestion !== undefined) {
    statusKind = 'question'
    phaseSummary = '等待回答问题…'
  } else if (session.running || awaiting) {
    statusKind = 'running'
    phaseSummary = activity?.detail ?? '正在运行…'
  } else if (activity?.phase === 'error') {
    statusKind = 'error'
    phaseSummary = activity.detail ?? '运行出错'
  } else if (unread) {
    statusKind = 'unread'
    phaseSummary = activity?.phase === 'idle' ? '刚完成回复' : '有未读回复'
  }

  return {
    key: `session:${session.sessionId}`,
    kind: 'session',
    sessionId: session.sessionId,
    projectId,
    title: sessionTitle(session),
    statusKind,
    phaseSummary,
    updatedAt: Math.max(session.updatedAt ?? 0, activity?.updatedAt ?? 0),
    ...(quickApproval === undefined ? {} : { quickApproval }),
  }
}

function buildAcpQuickApproval(
  sessionId: string,
  permission: AcpPermissionRequest,
): QuickApprovalPayload {
  const picked = pickAcpQuickPermissionOptions(permission.options)
  return {
    kind: 'acp',
    acpSessionId: sessionId,
    requestId: permission.requestId,
    title: permission.title || '权限请求',
    allowOnceOptionId: picked.allowOnceOptionId,
    rejectOptionId: picked.rejectOptionId,
  }
}

function buildAcpPreviewItem(
  meta: AcpLiveSessionMeta,
  projectId: string,
): ProjectPreviewSessionItem {
  let statusKind: ProjectPreviewSessionItem['statusKind'] = 'idle'
  let phaseSummary = meta.phaseLabel ?? '空闲'
  let quickApproval: QuickApprovalPayload | undefined
  if (meta.firstPendingPermission !== undefined) {
    statusKind = 'approval'
    phaseSummary = meta.phaseLabel ?? `待审批：${meta.firstPendingPermission.title || '权限请求'}`
    quickApproval = buildAcpQuickApproval(meta.id, meta.firstPendingPermission)
  } else if ((meta.pendingInteractionCount ?? 0) > 0) {
    statusKind = 'question'
    phaseSummary = '等待人工确认…'
  } else if (meta.running && meta.status !== 'starting') {
    statusKind = 'running'
    phaseSummary = meta.phaseLabel ?? '正在运行…'
  } else if (meta.status === 'error') {
    statusKind = 'error'
    phaseSummary = '运行出错'
  } else if (meta.unread) {
    statusKind = 'unread'
    phaseSummary = '有未读回复'
  }
  return {
    key: `acp:${meta.id}`,
    kind: 'acp',
    sessionId: meta.id,
    projectId,
    title: meta.title,
    statusKind,
    phaseSummary,
    updatedAt: meta.updatedAt,
    badgeLabel: meta.profileName,
    ...(quickApproval === undefined ? {} : { quickApproval }),
  }
}

function selectSpacePreviewSessions(
  items: readonly ProjectPreviewSessionItem[],
): readonly ProjectPreviewSessionItem[] {
  // 仅展示需要关注或正在活跃的会话，避免每个静默项目下强行挂出一条空闲历史卡片。
  return items
    .filter(item => item.statusKind !== 'idle')
    .toSorted(
      (left, right) =>
        priorityScore(right.statusKind) - priorityScore(left.statusKind) ||
        right.updatedAt - left.updatedAt,
    )
    .slice(0, 5)
}

function buildSpacePreviewGroup(options: {
  readonly space: ProjectSummary
  readonly selectedProjectId: string | null
  readonly sessions: readonly SessionSummary[]
  readonly unreadSet: ReadonlySet<string>
  readonly awaitingSet: ReadonlySet<string>
  readonly pendingInteractionsBySession: Readonly<
    Record<string, readonly DesktopPendingInteraction[]>
  >
  readonly nativeActivities: Readonly<Record<string, DesktopSessionActivity>>
  readonly acpLiveSessions: readonly AcpLiveSessionMeta[]
}): ProjectPreviewGroup {
  const { space, selectedProjectId, sessions, unreadSet, awaitingSet } = options
  const isWork = space.id === WORK_PROJECT_ID
  const nativeItems = sessionsForProject(sessions, space).map(session =>
    buildNativePreviewItem({
      session,
      projectId: space.id,
      unread: unreadSet.has(session.sessionId),
      awaiting: awaitingSet.has(session.sessionId),
      interactions: options.pendingInteractionsBySession[session.sessionId] ?? [],
      activity: options.nativeActivities[session.sessionId],
    }),
  )
  const acpItems = options.acpLiveSessions
    .filter(meta => meta.projectId === space.id)
    .map(meta => buildAcpPreviewItem(meta, space.id))
  const combined = [...nativeItems, ...acpItems]
  return {
    projectId: space.id,
    name: isWork ? 'Work' : space.name,
    subtitle: isWork ? '工作空间' : space.displayPath,
    isWork,
    active: selectedProjectId === space.id,
    pendingCount: combined.filter(
      item => item.statusKind === 'approval' || item.statusKind === 'question',
    ).length,
    runningCount: combined.filter(item => item.statusKind === 'running').length,
    errorCount: combined.filter(item => item.statusKind === 'error').length,
    unreadCount: combined.filter(item => item.statusKind === 'unread').length,
    sessions: selectSpacePreviewSessions(combined),
  }
}

/** 聚合 Work 空间与代码项目下的原生与 ACP 会话预览，并输出项目选择器微徽标汇总。 */
export function buildProjectPreviewModel(input: {
  readonly workProject: ProjectSummary | null
  readonly projects: readonly ProjectSummary[]
  readonly selectedProjectId: string | null
  readonly sessions: readonly SessionSummary[]
  readonly unreadSessionIds: readonly string[]
  readonly awaitingResponseSessionIds: readonly string[]
  readonly pendingInteractionsBySession: Readonly<
    Record<string, readonly DesktopPendingInteraction[]>
  >
  readonly nativeActivities: Readonly<Record<string, DesktopSessionActivity>>
  readonly acpLiveSessions: readonly AcpLiveSessionMeta[]
  readonly acpHistorySessions?:
    readonly Pick<AcpHistorySessionItem, 'projectId' | 'cwd' | 'updatedAt'>[] | undefined
  readonly projectSortMode?: DesktopProjectSortMode | undefined
  readonly projectActivityTimestamps?: Readonly<Record<string, number>> | undefined
  readonly fallbackManualOrder?: readonly string[] | undefined
}): {
  readonly badge: ProjectSelectorBadgeSummary
  readonly groups: readonly ProjectPreviewGroup[]
} {
  const signalsByProjectId = buildProjectSortSignals({
    projects: input.projects,
    sessions: input.sessions,
    unreadSessionIds: input.unreadSessionIds,
    awaitingResponseSessionIds: input.awaitingResponseSessionIds,
    pendingInteractionsBySession: input.pendingInteractionsBySession,
    nativeActivities: input.nativeActivities,
    acpLiveSessions: input.acpLiveSessions,
    acpHistorySessions: input.acpHistorySessions,
    projectActivityTimestamps: input.projectActivityTimestamps,
  })
  const orderedProjects = sortProjects({
    projects: input.projects,
    mode: input.projectSortMode ?? DEFAULT_DESKTOP_PROJECT_SORT_MODE,
    signalsByProjectId,
    fallbackManualOrder: input.fallbackManualOrder,
  })
  const spaces: readonly ProjectSummary[] =
    input.workProject !== null ? [input.workProject, ...orderedProjects] : orderedProjects
  const unreadSet = new Set(input.unreadSessionIds)
  const awaitingSet = new Set(input.awaitingResponseSessionIds)
  const groups = spaces.map(space =>
    buildSpacePreviewGroup({
      space,
      selectedProjectId: input.selectedProjectId,
      sessions: input.sessions,
      unreadSet,
      awaitingSet,
      pendingInteractionsBySession: input.pendingInteractionsBySession,
      nativeActivities: input.nativeActivities,
      acpLiveSessions: input.acpLiveSessions,
    }),
  )
  return {
    badge: {
      pendingCount: groups.reduce((sum, group) => sum + group.pendingCount, 0),
      runningCount: groups.reduce((sum, group) => sum + group.runningCount, 0),
      unreadCount: groups.reduce((sum, group) => sum + group.unreadCount, 0),
    },
    groups,
  }
}

/** 判定当前用户是否正在前台聚焦查看目标会话（为 true 时静默免打扰）。 */
export function isViewingNotificationTarget(input: {
  readonly windowFocused: boolean
  readonly activeView: string
  readonly selectedSessionId: string | null
  readonly activeAcpSessionId: string | null
  readonly targetKind: 'session' | 'acp'
  readonly targetSessionId: string
}): boolean {
  if (!input.windowFocused) return false
  if (input.targetKind === 'session') {
    return (
      (input.activeView === 'conversation' || input.activeView === 'trajectory') &&
      input.selectedSessionId === input.targetSessionId
    )
  }
  return input.activeView === 'acp' && input.activeAcpSessionId === input.targetSessionId
}

/** 判定是否应同时/独立派发操作系统原生通知。 */
export function shouldSendOsNotification(
  mode: DesktopOsNotificationMode,
  windowFocused: boolean,
): boolean {
  if (mode === 'off') return false
  if (mode === 'always') return true
  return !windowFocused
}

/**
 * 判定 ACP 会话状态跃迁是否应派发回合结束通知（完成回复或运行出错）。
 * 仅真实执行轮次（`running`）收口到 `idle` 或 `error` 时触发，
 * 拦截打开历史会话或重连引擎阶段（`starting -> idle / error`）的误报。
 */
export function resolveAcpTurnNotificationTone(
  previousStatus: AcpSessionStatus | undefined,
  nextStatus: AcpSessionStatus,
): 'complete' | 'error' | null {
  if (previousStatus !== 'running') return null
  if (nextStatus === 'error') return 'error'
  if (nextStatus === 'idle') return 'complete'
  return null
}
