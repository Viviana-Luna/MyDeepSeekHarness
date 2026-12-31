/**
 * 后台原生会话阶段缓存与双通道通知协调器：运行在 renderer。
 * - 订阅主进程转发的原生会话轻量阶段事件，向下提供实时阶段只读字典；
 * - 监听原生与 ACP 会话的待提权/待确认与回复完成/出错跃迁，按免打扰与设置策略路由至
 *   基于 `GlassToaster` 的应用内液态玻璃通知栈及系统原生通知；
 * - 响应系统原生通知点击事件与应用内快捷审批，精准跳转或就地完成授权，并在卸载时清空残留通知。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { DEFAULT_DESKTOP_TOAST_POSITION } from '../../../../shared/appearance.ts'
import {
  parseDesktopNotificationTarget,
  parseDesktopSessionActivity,
  type DesktopNotificationTarget,
  type DesktopSessionActivity,
} from '../../../../shared/notifications.ts'
import { sessionsForProject, WORK_PROJECT_ID } from '../../domain/project.ts'
import { sessionTitle } from '../../domain/session.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { useOptionalAcp, useOptionalAcpLiveSessionsMeta } from '../acp/AcpProvider.tsx'
import type { AcpSessionStatus } from '../acp/acp-types.ts'
import { useOptionalProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import {
  dismissInAppToast,
  dismissStaleSessionToasts,
  inAppToaster,
  pushSessionNotificationToast,
  SESSION_COMPLETE_TOAST_DURATION_MS,
  type InAppNotificationItem,
} from './in-app-toast.ts'
import { InAppNotificationStack } from './InAppNotificationStack.tsx'
import {
  isViewingNotificationTarget,
  pickAcpQuickPermissionOptions,
  resolveAcpTurnNotificationTone,
  shouldSendOsNotification,
  type QuickApprovalPayload,
} from './notification-model.ts'

const EMPTY_ACTIVITIES: Readonly<Record<string, DesktopSessionActivity>> = Object.freeze({})

const NativeActivitiesContext =
  createContext<Readonly<Record<string, DesktopSessionActivity>>>(EMPTY_ACTIVITIES)

type EmitNotificationFn = (
  entry: Omit<InAppNotificationItem, 'createdAt'>,
  eventKind: 'approval' | 'complete',
) => void

function resolveSpaceName(
  snapshot: ReturnType<typeof useWorkspaceSnapshot>,
  projectId: string | undefined,
): string | undefined {
  if (!projectId) return undefined
  if (projectId === WORK_PROJECT_ID) return 'Work'
  return snapshot.projects.find(item => item.id === projectId)?.name
}

function useNativeActivitiesSubscription(): Readonly<Record<string, DesktopSessionActivity>> {
  const [activities, setActivities] =
    useState<Readonly<Record<string, DesktopSessionActivity>>>(EMPTY_ACTIVITIES)
  useEffect(() => {
    const api = window.dshDesktop?.notifications
    if (api === undefined) return
    let active = true
    void api
      .listActivities()
      .then(list => {
        if (!active || !Array.isArray(list)) return
        const next: Record<string, DesktopSessionActivity> = {}
        for (const item of list) {
          const parsed = parseDesktopSessionActivity(item)
          if (parsed !== null) next[parsed.sessionId] = parsed
        }
        setActivities(next)
      })
      .catch(() => undefined)
    const unlisten = api.onActivityEvent(raw => {
      const parsed = parseDesktopSessionActivity(raw)
      if (parsed === null) return
      setActivities(current => ({ ...current, [parsed.sessionId]: parsed }))
    })
    return () => {
      active = false
      unlisten()
    }
  }, [])
  return activities
}

function useNotificationNavigation() {
  const store = useWorkspaceStore()
  const projectWorkspace = useOptionalProjectWorkspace()
  const acp = useOptionalAcp()

  return useCallback(
    (target: DesktopNotificationTarget) => {
      if (target.kind === 'acp') {
        const activateAcp = () => {
          acp?.selectSession(target.sessionId)
          store.setView('acp')
        }
        if (target.projectId && projectWorkspace !== null) {
          projectWorkspace.navigateProjectTab(target.projectId, activateAcp)
        } else {
          activateAcp()
        }
        return
      }
      if (projectWorkspace !== null) {
        projectWorkspace.selectSession(target.sessionId)
      } else {
        store.selectSession(target.sessionId)
      }
      store.setView('conversation')
    },
    [acp, projectWorkspace, store],
  )
}

/** 构造可供应用内通知和项目选择器共用的就地审批提交器（支持原生与 ACP）。 */
export function useQuickApprovalExecutor() {
  const store = useWorkspaceStore()
  const acp = useOptionalAcp()

  return useCallback(
    async (payload: QuickApprovalPayload, decision: 'allow-once' | 'reject'): Promise<void> => {
      if (payload.kind === 'native') {
        await store.respondPendingInteraction({
          kind: 'approval',
          sessionId: payload.sessionId,
          key: payload.interactionKey,
          outcome: decision === 'allow-once' ? 'allowed-once' : 'rejected',
        })
        return
      }
      const optionId =
        decision === 'allow-once' ? payload.allowOnceOptionId : payload.rejectOptionId
      if (acp === null || optionId === null) return
      await acp.answerPermission(payload.acpSessionId, payload.requestId, optionId)
    },
    [acp, store],
  )
}

function useNativeSessionNotifications(options: {
  readonly snapshot: ReturnType<typeof useWorkspaceSnapshot>
  readonly activities: Readonly<Record<string, DesktopSessionActivity>>
  readonly emitNotification: EmitNotificationFn
}) {
  const { snapshot, activities, emitNotification } = options
  const seenKeysRef = useRef<Set<string> | null>(null)
  const prevRunningRef = useRef<Map<string, boolean> | null>(null)

  const resolveProjectId = useCallback(
    (sessionId: string): string | undefined => {
      const session = snapshot.sessions.find(item => item.sessionId === sessionId)
      if (session === undefined) return undefined
      if (snapshot.workProject && sessionsForProject([session], snapshot.workProject).length > 0) {
        return snapshot.workProject.id
      }
      return snapshot.projects.find(project => sessionsForProject([session], project).length > 0)
        ?.id
    },
    [snapshot.projects, snapshot.sessions, snapshot.workProject],
  )

  useEffect(() => {
    const bySession = snapshot.pendingInteractionsBySession ?? {}
    const currentKeys = new Set<string>()
    for (const [sessionId, list] of Object.entries(bySession)) {
      for (const item of list) currentKeys.add(`${sessionId}:${item.key}`)
    }
    if (seenKeysRef.current === null) {
      seenKeysRef.current = currentKeys
      return
    }
    const previousKeys = seenKeysRef.current
    seenKeysRef.current = currentKeys
    for (const [sessionId, list] of Object.entries(bySession)) {
      const session = snapshot.sessions.find(item => item.sessionId === sessionId)
      const projectId = resolveProjectId(sessionId)
      const name = session ? sessionTitle(session) : '会话'
      for (const item of list) {
        const composite = `${sessionId}:${item.key}`
        if (previousKeys.has(composite)) continue
        const isApproval = item.kind === 'approval'
        const spaceName = resolveSpaceName(snapshot, projectId)
        emitNotification(
          {
            id: `approval:${composite}`,
            tone: 'approval',
            title: isApproval ? `待提权审批：${item.toolName}` : '等待回答问题',
            body: isApproval && item.reason ? `${name} · ${item.reason}` : `${name} 需要你的确认`,
            ...(spaceName === undefined ? {} : { spaceName }),
            target: { kind: 'session', sessionId, ...(projectId ? { projectId } : {}) },
            ...(isApproval
              ? {
                  quickApproval: {
                    kind: 'native' as const,
                    sessionId,
                    interactionKey: item.key,
                    toolName: item.toolName,
                    ...(item.reason ? { reason: item.reason } : {}),
                  },
                }
              : {}),
          },
          'approval',
        )
      }
    }
    dismissStaleSessionToasts('approval:', currentKeys, inAppToaster)
  }, [emitNotification, resolveProjectId, snapshot])

  useEffect(() => {
    const nextRunning = new Map<string, boolean>()
    for (const session of snapshot.sessions) nextRunning.set(session.sessionId, session.running)
    if (prevRunningRef.current === null) {
      prevRunningRef.current = nextRunning
      return
    }
    const previous = prevRunningRef.current
    prevRunningRef.current = nextRunning
    for (const session of snapshot.sessions) {
      if (previous.get(session.sessionId) !== true || session.running) continue
      const projectId = resolveProjectId(session.sessionId)
      const failed = activities[session.sessionId]?.phase === 'error'
      const spaceName = resolveSpaceName(snapshot, projectId)
      emitNotification(
        {
          id: `complete:session:${session.sessionId}`,
          tone: failed ? 'error' : 'complete',
          title: failed ? '会话运行出错' : '会话已完成回复',
          body: sessionTitle(session),
          ...(spaceName === undefined ? {} : { spaceName }),
          target: {
            kind: 'session',
            sessionId: session.sessionId,
            ...(projectId ? { projectId } : {}),
          },
        },
        'complete',
      )
    }
  }, [activities, emitNotification, resolveProjectId, snapshot])
}

function useAcpSessionNotifications(options: {
  readonly snapshot: ReturnType<typeof useWorkspaceSnapshot>
  readonly acpMetaList: ReturnType<typeof useOptionalAcpLiveSessionsMeta>
  readonly emitNotification: EmitNotificationFn
}) {
  const { snapshot, acpMetaList, emitNotification } = options
  const seenPermIdsRef = useRef<Set<string> | null>(null)
  const prevStatusRef = useRef<Map<string, AcpSessionStatus> | null>(null)

  useEffect(() => {
    const currentPermIds = new Set<string>()
    const nextStatuses = new Map<string, AcpSessionStatus>()
    for (const meta of acpMetaList) {
      nextStatuses.set(meta.id, meta.status)
      if (meta.firstPendingPermission !== undefined) {
        currentPermIds.add(`${meta.id}:${meta.firstPendingPermission.requestId}`)
      }
    }
    if (seenPermIdsRef.current === null || prevStatusRef.current === null) {
      seenPermIdsRef.current = currentPermIds
      prevStatusRef.current = nextStatuses
      return
    }
    const prevPerms = seenPermIdsRef.current
    const prevStatuses = prevStatusRef.current
    seenPermIdsRef.current = currentPermIds
    prevStatusRef.current = nextStatuses
    for (const meta of acpMetaList) {
      const spaceName = resolveSpaceName(snapshot, meta.projectId)
      const perm = meta.firstPendingPermission
      if (perm !== undefined && !prevPerms.has(`${meta.id}:${perm.requestId}`)) {
        const picked = pickAcpQuickPermissionOptions(perm.options)
        emitNotification(
          {
            id: `acp-perm:${meta.id}:${perm.requestId}`,
            tone: 'approval',
            title: `ACP 待审批：${perm.title || '权限请求'}`,
            body: `${meta.title}（${meta.profileName}）需要授权`,
            ...(spaceName === undefined ? {} : { spaceName }),
            target: { kind: 'acp', sessionId: meta.id, projectId: meta.projectId },
            quickApproval: {
              kind: 'acp',
              acpSessionId: meta.id,
              requestId: perm.requestId,
              title: perm.title || '权限请求',
              allowOnceOptionId: picked.allowOnceOptionId,
              rejectOptionId: picked.rejectOptionId,
            },
          },
          'approval',
        )
      }
      const completionTone = resolveAcpTurnNotificationTone(prevStatuses.get(meta.id), meta.status)
      if (completionTone !== null) {
        const failed = completionTone === 'error'
        emitNotification(
          {
            id: `complete:acp:${meta.id}`,
            tone: completionTone,
            title: failed ? 'ACP 会话运行出错' : 'ACP 会话已完成回复',
            body: `${meta.title}（${meta.profileName}）`,
            ...(spaceName === undefined ? {} : { spaceName }),
            target: { kind: 'acp', sessionId: meta.id, projectId: meta.projectId },
          },
          'complete',
        )
      }
    }
    dismissStaleSessionToasts('acp-perm:', currentPermIds, inAppToaster)
  }, [acpMetaList, emitNotification, snapshot])
}

function useDismissViewedCompletionToast(options: {
  readonly activeView: string
  readonly selectedSessionId: string | null
  readonly activeAcpSessionId: string | null
}) {
  const { activeView, selectedSessionId, activeAcpSessionId } = options
  // 用户通过侧栏、标签或工作区菜单切回目标会话时，自动关闭对应完成通知，避免遮挡右上角面板入口。
  useEffect(() => {
    if (activeView === 'conversation' && selectedSessionId !== null) {
      dismissInAppToast(`complete:session:${selectedSessionId}`, inAppToaster)
    }
    if (activeView === 'acp' && activeAcpSessionId !== null) {
      dismissInAppToast(`complete:acp:${activeAcpSessionId}`, inAppToaster)
    }
  }, [activeAcpSessionId, activeView, selectedSessionId])
}

/** 挂载后台阶段监听与应用内/系统原生双通道通知 Provider。 */
export function DesktopNotificationsProvider({ children }: { readonly children: ReactNode }) {
  const snapshot = useWorkspaceSnapshot()
  const acp = useOptionalAcp()
  const acpMetaList = useOptionalAcpLiveSessionsMeta()
  const activities = useNativeActivitiesSubscription()
  const navigateToTarget = useNotificationNavigation()
  const executeQuickApproval = useQuickApprovalExecutor()
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null)
  const toastPosition = snapshot.settings?.toastPosition ?? DEFAULT_DESKTOP_TOAST_POSITION

  const dismissToast = useCallback((id: string) => {
    dismissInAppToast(id, inAppToaster)
  }, [])

  useEffect(
    () => () => {
      dismissInAppToast(undefined, inAppToaster)
    },
    [],
  )

  useEffect(() => {
    const api = window.dshDesktop?.notifications
    if (api === undefined) return
    return api.onActivated(raw => {
      const target = parseDesktopNotificationTarget(raw)
      if (target !== null) navigateToTarget(target)
    })
  }, [navigateToTarget])

  const emitNotification = useCallback<EmitNotificationFn>(
    (entry, eventKind) => {
      const settings = snapshot.settings
      if (settings?.notificationsEnabled === false) return
      if (eventKind === 'approval' && settings?.notifyOnApproval === false) return
      if (eventKind === 'complete' && settings?.notifyOnComplete === false) return
      const windowFocused = typeof document !== 'undefined' && document.hasFocus()
      if (
        isViewingNotificationTarget({
          windowFocused,
          activeView: snapshot.activeView,
          selectedSessionId: snapshot.selectedSessionId,
          activeAcpSessionId: acp?.activeSessionId ?? null,
          targetKind: entry.target.kind,
          targetSessionId: entry.target.sessionId,
        })
      ) {
        return
      }
      if (windowFocused) {
        const nextItem: InAppNotificationItem = { ...entry, createdAt: Date.now() }
        pushSessionNotificationToast(nextItem, {
          duration:
            eventKind === 'complete'
              ? SESSION_COMPLETE_TOAST_DURATION_MS
              : Number.POSITIVE_INFINITY,
          toaster: inAppToaster,
        })
      }
      const osMode = settings?.osNotificationMode ?? 'background'
      if (shouldSendOsNotification(osMode, windowFocused)) {
        void window.dshDesktop?.notifications
          ?.show({
            id: entry.id,
            title: entry.spaceName ? `${entry.title} · ${entry.spaceName}` : entry.title,
            body: entry.body,
            urgency: eventKind === 'approval' ? 'critical' : 'normal',
            target: entry.target,
          })
          .catch(() => undefined)
      }
    },
    [acp?.activeSessionId, snapshot.activeView, snapshot.selectedSessionId, snapshot.settings],
  )

  useNativeSessionNotifications({ snapshot, activities, emitNotification })
  useAcpSessionNotifications({ snapshot, acpMetaList, emitNotification })
  useDismissViewedCompletionToast({
    activeView: snapshot.activeView,
    selectedSessionId: snapshot.selectedSessionId,
    activeAcpSessionId: acp?.activeSessionId ?? null,
  })

  const handleQuickApproval = useCallback(
    (item: InAppNotificationItem, decision: 'allow-once' | 'reject') => {
      if (item.quickApproval === undefined || busyApprovalId !== null) return
      setBusyApprovalId(item.id)
      void executeQuickApproval(item.quickApproval, decision)
        .then(() => {
          dismissToast(item.id)
        })
        .catch(() => undefined)
        .finally(() => {
          setBusyApprovalId(current => (current === item.id ? null : current))
        })
    },
    [busyApprovalId, dismissToast, executeQuickApproval],
  )

  const contextValue = useMemo(() => activities, [activities])

  return (
    <NativeActivitiesContext.Provider value={contextValue}>
      {children}
      <InAppNotificationStack
        toaster={inAppToaster}
        position={toastPosition}
        busyApprovalId={busyApprovalId}
        onNavigate={(target, id) => {
          dismissToast(id)
          navigateToTarget(target)
        }}
        onDismiss={dismissToast}
        onQuickApproval={handleQuickApproval}
      />
    </NativeActivitiesContext.Provider>
  )
}

/** 读取后台原生会话轻量实时阶段字典（脱离 Provider 时安全返回空对象）。 */
export function useOptionalNativeSessionActivities(): Readonly<
  Record<string, DesktopSessionActivity>
> {
  return useContext(NativeActivitiesContext)
}
