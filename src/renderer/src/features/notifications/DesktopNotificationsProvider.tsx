/**
 * 后台原生会话阶段缓存与双通道通知协调器：运行在 renderer。
 * - 订阅主进程转发的原生会话轻量阶段事件，向下提供实时阶段只读字典；
 * - 监听原生与 ACP 会话的待提权/待确认与回复完成/出错跃迁，按免打扰与设置策略路由至应用内浮层及系统原生通知；
 * - 响应系统原生通知点击事件与应用内快捷审批，精准跳转或就地完成授权。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react'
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
import { useOptionalProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import { InAppNotificationStack, type InAppNotificationItem } from './InAppNotificationStack.tsx'
import {
  isViewingNotificationTarget,
  pickAcpQuickPermissionOptions,
  shouldSendOsNotification,
  type QuickApprovalPayload,
} from './notification-model.ts'

const MAX_TOASTS = 3
const AUTO_DISMISS_MS = 6_000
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
  readonly setToasts: Dispatch<SetStateAction<readonly InAppNotificationItem[]>>
}) {
  const { snapshot, activities, emitNotification, setToasts } = options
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
    setToasts(current => {
      const next = current.filter(
        toast =>
          !toast.id.startsWith('approval:') || currentKeys.has(toast.id.slice('approval:'.length)),
      )
      return next.length === current.length ? current : next
    })
  }, [emitNotification, resolveProjectId, setToasts, snapshot])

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
  readonly setToasts: Dispatch<SetStateAction<readonly InAppNotificationItem[]>>
}) {
  const { snapshot, acpMetaList, emitNotification, setToasts } = options
  const seenPermIdsRef = useRef<Set<string> | null>(null)
  const prevRunningRef = useRef<Map<string, boolean> | null>(null)

  useEffect(() => {
    const currentPermIds = new Set<string>()
    const nextRunning = new Map<string, boolean>()
    for (const meta of acpMetaList) {
      nextRunning.set(meta.id, meta.running)
      if (meta.firstPendingPermission !== undefined) {
        currentPermIds.add(`${meta.id}:${meta.firstPendingPermission.requestId}`)
      }
    }
    if (seenPermIdsRef.current === null || prevRunningRef.current === null) {
      seenPermIdsRef.current = currentPermIds
      prevRunningRef.current = nextRunning
      return
    }
    const prevPerms = seenPermIdsRef.current
    const prevRun = prevRunningRef.current
    seenPermIdsRef.current = currentPermIds
    prevRunningRef.current = nextRunning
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
      if (prevRun.get(meta.id) === true && !meta.running) {
        const failed = meta.status === 'error'
        emitNotification(
          {
            id: `complete:acp:${meta.id}`,
            tone: failed ? 'error' : 'complete',
            title: failed ? 'ACP 会话运行出错' : 'ACP 会话已完成回复',
            body: `${meta.title}（${meta.profileName}）`,
            ...(spaceName === undefined ? {} : { spaceName }),
            target: { kind: 'acp', sessionId: meta.id, projectId: meta.projectId },
          },
          'complete',
        )
      }
    }
    setToasts(current => {
      const next = current.filter(
        toast =>
          !toast.id.startsWith('acp-perm:') ||
          currentPermIds.has(toast.id.slice('acp-perm:'.length)),
      )
      return next.length === current.length ? current : next
    })
  }, [acpMetaList, emitNotification, setToasts, snapshot])
}

/** 挂载后台阶段监听与应用内/系统原生双通道通知 Provider。 */
export function DesktopNotificationsProvider({ children }: { readonly children: ReactNode }) {
  const snapshot = useWorkspaceSnapshot()
  const acp = useOptionalAcp()
  const acpMetaList = useOptionalAcpLiveSessionsMeta()
  const activities = useNativeActivitiesSubscription()
  const navigateToTarget = useNotificationNavigation()
  const executeQuickApproval = useQuickApprovalExecutor()
  const [toasts, setToasts] = useState<readonly InAppNotificationItem[]>([])
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null)
  const dismissTimersRef = useRef(new Map<string, number>())

  const dismissToast = useCallback((id: string) => {
    const timer = dismissTimersRef.current.get(id)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      dismissTimersRef.current.delete(id)
    }
    setToasts(current => current.filter(item => item.id !== id))
  }, [])

  useEffect(
    () => () => {
      for (const timer of dismissTimersRef.current.values()) window.clearTimeout(timer)
      dismissTimersRef.current.clear()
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
        setToasts(current =>
          [nextItem, ...current.filter(item => item.id !== entry.id)].slice(0, MAX_TOASTS),
        )
        if (eventKind === 'complete') {
          const existingTimer = dismissTimersRef.current.get(entry.id)
          if (existingTimer !== undefined) window.clearTimeout(existingTimer)
          const timer = window.setTimeout(() => {
            dismissToast(entry.id)
          }, AUTO_DISMISS_MS)
          dismissTimersRef.current.set(entry.id, timer)
        }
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
    [
      acp?.activeSessionId,
      dismissToast,
      snapshot.activeView,
      snapshot.selectedSessionId,
      snapshot.settings,
    ],
  )

  useNativeSessionNotifications({ snapshot, activities, emitNotification, setToasts })
  useAcpSessionNotifications({ snapshot, acpMetaList, emitNotification, setToasts })

  const handleQuickApproval = useCallback(
    (item: InAppNotificationItem, decision: 'allow-once' | 'reject') => {
      if (item.quickApproval === undefined || busyApprovalId !== null) return
      setBusyApprovalId(item.id)
      void executeQuickApproval(item.quickApproval, decision)
        .then(() => {
          dismissToast(item.id)
        })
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
        items={toasts}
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
