/**
 * 独立会话轨迹标签页状态容器：运行在 renderer。
 * 管理顶部工作标签栏中打开的纯查看轨迹标签页，并向 `WorkspaceTabsProvider` 发布 `trajectoryGroup`；
 * 关闭轨迹标签仅释放前端视图与非焦点订阅，不影响原会话运行或历史记录。
 */
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { normalizeSessionEvents } from '../../../../shared/session-projection.ts'
import { isWorkProject, WORK_PROJECT_ID } from '../../domain/project.ts'
import { sessionTitle } from '../../domain/session.ts'
import { SessionScope, useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { findSessionOwnerSpace } from '../../models/workspace/spaces.ts'
import {
  useWorkspaceTabs,
  type TrajectoryTabGroup,
} from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import { resolveAdjacentItemAfterClose } from '../workspace-tabs/tab-order.ts'
import { TrajectoryView } from './TrajectoryView.tsx'

/** 单个已打开会话轨迹标签页的标识与归属项目描述。 */
export interface OpenedTrajectoryTab {
  readonly sessionId: string
  readonly projectId: string
}

/** 打开会话轨迹标签页的可选参数。 */
export interface OpenTrajectoryTabOptions {
  readonly projectId?: string | null | undefined
  readonly besideCurrent?: boolean | undefined
}

/** 会话轨迹标签上下文暴露的只读快照与开关动作。 */
export interface TrajectoryTabsContextValue {
  readonly tabs: readonly OpenedTrajectoryTab[]
  readonly activeSessionId: string | null
  openTrajectoryTab(sessionId: string, options?: OpenTrajectoryTabOptions): void
  closeTrajectoryTab(sessionId: string): void
}

const TrajectoryTabsContext = createContext<TrajectoryTabsContextValue | null>(null)
const MAX_TRAJECTORY_TABS = 12
const DeferredTrajectoryView = memo(TrajectoryView)

function formatTrajectoryTabTitle(title: string): string {
  const clean = title.replace(/\s+/gu, ' ').trim()
  return clean ? `轨迹 · ${clean}` : '会话轨迹'
}

const TrajectoryTabContent = memo(function TrajectoryTabContent({
  sessionId,
  visible,
}: {
  readonly sessionId: string
  readonly visible: boolean
}) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const content = useDeferredValue(snapshot)
  const focusedSessionId = store.getSnapshot().selectedSessionId

  useEffect(() => {
    if (visible && sessionId !== focusedSessionId) {
      return store.observeSession(sessionId)
    }
  }, [focusedSessionId, sessionId, store, visible])

  const events = useMemo(() => normalizeSessionEvents(content.history), [content.history])
  const history = useMemo(
    () => (content.liveEvents.length === 0 ? content.history : [...events, ...content.liveEvents]),
    [content.history, content.liveEvents, events],
  )
  const session = content.sessions.find(item => item.sessionId === sessionId)
  const exportLog = useCallback(() => store.exportSelectedSessionLog(sessionId), [sessionId, store])
  const loadOlder = useCallback(() => store.loadOlderHistory(sessionId), [sessionId, store])

  return (
    <DeferredTrajectoryView
      key={sessionId}
      history={history}
      loading={content.loadingHistory}
      running={session?.running ?? false}
      hasMore={content.historyHasMore}
      loadingOlder={content.loadingOlderHistory}
      onLoadOlder={loadOlder}
      canExport={session !== undefined && snapshot.hostStatus?.kind === 'ready'}
      onExport={exportLog}
      {...(content.historyError === null ? {} : { error: content.historyError })}
    />
  )
})

function resolveTrajectoryProjectId(
  store: ReturnType<typeof useWorkspaceStore>,
  sessionId: string,
  explicitProjectId?: string | null,
): string {
  if (explicitProjectId && explicitProjectId !== 'unassigned') return explicitProjectId
  const snapshot = store.getSnapshot()
  const session = snapshot.sessions.find(item => item.sessionId === sessionId)
  if (session !== undefined) {
    const owner = findSessionOwnerSpace({
      session,
      projects: snapshot.projects,
      workProject: snapshot.workProject,
      sessions: snapshot.sessions,
    })
    if (isWorkProject(owner)) return WORK_PROJECT_ID
    if (owner !== undefined) return owner.id
  }
  return store.selectedProject?.()?.id ?? 'unassigned'
}

/** 挂载会话轨迹标签 Provider 并向顶栏工作标签系统发布 `trajectoryGroup`。 */
export function TrajectoryTabsProvider({ children }: { readonly children: ReactNode }) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const workspaceTabs = useWorkspaceTabs()
  const publishTrajectoryGroup = workspaceTabs?.publishTrajectoryGroup
  const workspaceTabsRef = useRef(workspaceTabs)
  workspaceTabsRef.current = workspaceTabs
  const [tabs, setTabs] = useState<readonly OpenedTrajectoryTab[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const tabsRef = useRef(tabs)
  tabsRef.current = tabs

  const openTrajectoryTab = useCallback(
    (sessionId: string, options?: OpenTrajectoryTabOptions) => {
      if (!sessionId) return
      const projectId = resolveTrajectoryProjectId(store, sessionId, options?.projectId)
      setTabs(current => {
        const exists = current.some(item => item.sessionId === sessionId)
        const next = exists
          ? current.map(item => (item.sessionId === sessionId ? { sessionId, projectId } : item))
          : [...current.slice(-(MAX_TRAJECTORY_TABS - 1)), { sessionId, projectId }]
        tabsRef.current = next
        return next
      })
      setActiveSessionId(sessionId)
      const fullWorkTabId = `trajectory:${sessionId}`
      const tabsApi = workspaceTabsRef.current
      const beside = tabsApi?.focusedTabId ?? null
      if (
        options?.besideCurrent === true &&
        tabsApi !== null &&
        beside !== null &&
        beside !== fullWorkTabId &&
        tabsApi.splitTab(fullWorkTabId, beside, 'right')
      ) {
        return
      }
      store.setView('trajectory')
      tabsApi?.focus(fullWorkTabId)
    },
    [store],
  )

  const closeTrajectoryTab = useCallback((sessionId: string) => {
    const closing = tabsRef.current.find(item => item.sessionId === sessionId)
    const sameProjectBefore =
      closing === undefined
        ? []
        : tabsRef.current.filter(item => item.projectId === closing.projectId)
    const closedIndex = sameProjectBefore.findIndex(item => item.sessionId === sessionId)
    const nextSameProject = resolveAdjacentItemAfterClose(sameProjectBefore, closedIndex)
    const remaining = tabsRef.current.filter(item => item.sessionId !== sessionId)
    tabsRef.current = remaining
    setTabs(remaining)
    setActiveSessionId(current =>
      current === sessionId ? (nextSameProject?.sessionId ?? null) : current,
    )
    workspaceTabsRef.current?.removeTab(`trajectory:${sessionId}`)
  }, [])

  // 会话被归档或删除后自动回收对应轨迹标签，防止顶栏残留无效标签。
  useEffect(() => {
    if (tabsRef.current.length === 0) return
    const validIds = new Set(snapshot.sessions.map(item => item.sessionId))
    const removed = tabsRef.current.filter(item => !validIds.has(item.sessionId))
    for (const item of removed) {
      closeTrajectoryTab(item.sessionId)
    }
  }, [closeTrajectoryTab, snapshot.sessions])

  const group = useMemo<TrajectoryTabGroup | null>(() => {
    if (tabs.length === 0) return null
    const sessionsById = new Map(snapshot.sessions.map(item => [item.sessionId, item]))
    return {
      activeSessionId,
      tabs: tabs.map(tab => {
        const session = sessionsById.get(tab.sessionId)
        const baseTitle = session ? sessionTitle(session) : '会话'
        return {
          sessionId: tab.sessionId,
          projectId: tab.projectId,
          title: formatTrajectoryTabTitle(baseTitle),
          description: `会话轨迹 · ${baseTitle}`,
          running: session?.running === true,
        }
      }),
      select: sessionId => {
        setActiveSessionId(sessionId)
      },
      close: closeTrajectoryTab,
      render: (sessionId, visible) => (
        <SessionScope.Provider value={sessionId}>
          <TrajectoryTabContent sessionId={sessionId} visible={visible} />
        </SessionScope.Provider>
      ),
    }
  }, [activeSessionId, closeTrajectoryTab, snapshot.sessions, tabs])

  useLayoutEffect(() => {
    publishTrajectoryGroup?.(group)
  }, [group, publishTrajectoryGroup])

  useLayoutEffect(
    () => () => {
      publishTrajectoryGroup?.(null)
    },
    [publishTrajectoryGroup],
  )

  const value = useMemo<TrajectoryTabsContextValue>(
    () => ({
      tabs,
      activeSessionId,
      openTrajectoryTab,
      closeTrajectoryTab,
    }),
    [activeSessionId, closeTrajectoryTab, openTrajectoryTab, tabs],
  )

  return <TrajectoryTabsContext.Provider value={value}>{children}</TrajectoryTabsContext.Provider>
}

/** 在可能脱离工作台 Provider 的测试或独立场景中安全获取会话轨迹标签上下文。 */
export function useOptionalTrajectoryTabs(): TrajectoryTabsContextValue | null {
  return useContext(TrajectoryTabsContext)
}
