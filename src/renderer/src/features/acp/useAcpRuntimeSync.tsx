/**
 * ACP 运行时同步 Hook 集合：负责会话事件流订阅、顶栏 WorkTab 发布、状态/目录/历史轮询与全局启停开关。
 * 运行在 renderer；仅由 `AcpProvider` 组合使用，生命周期随 Provider 卸载自动释放。
 */
import { useCallback, useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from 'react'
import { syncBuiltinUiPlugin, useUiRuntime } from '../../plugins/react.tsx'
import type { useWorkspaceTabs } from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import {
  fetchAcpStatus,
  listAcpHistorySessions,
  probeAcpEngine,
  setAcpEnabled,
  subscribeAcpSessionEvents,
} from './acp-client.ts'
import {
  catalogFromProbe,
  catalogFromSummary,
  extractEventSummary,
  mergeCatalogMap,
} from './acp-catalog-merge.ts'
import { applyAcpSessionEvents, createInitialAcpSessionState } from './acp-reducer.ts'
import type { AcpSessionStore } from './acp-session-store.ts'
import {
  formatAcpError,
  type AcpAccountQuotaSnapshot,
  type AcpEngineProfile,
  type AcpHistorySessionItem,
  type AcpLiveSessionState,
  type AcpProbeResult,
  type AcpProfileCatalog,
  type AcpSessionEvent,
  type AcpSessionSummary,
} from './acp-types.ts'
import { AcpSessionPane } from './AcpSessionPane.tsx'

function shouldBatchSessionEvent(
  current: AcpLiveSessionState | undefined,
  event: AcpSessionEvent,
): boolean {
  if (event.type === 'item-delta' || event.type === 'item-upsert') return true
  if (event.type !== 'session' || !current) return false
  const prev = current.summary
  const next = event.session
  // 仅当会话状态、标题、错误与核心选择都未变化（典型为高频 usage_update 读数刷新）时参与合帧。
  return (
    prev.status === next.status &&
    prev.title === next.title &&
    prev.error === next.error &&
    prev.remoteSessionId === next.remoteSessionId &&
    prev.currentModelId === next.currentModelId &&
    prev.currentModeId === next.currentModeId &&
    (prev.currentThoughtLevelId ?? null) === (next.currentThoughtLevelId ?? null) &&
    Boolean(prev.turbo) === Boolean(next.turbo) &&
    (prev.availableCommands?.length ?? -1) === (next.availableCommands?.length ?? -1) &&
    prev.availableCommands === next.availableCommands
  )
}

function collectCatalogUpdates(events: readonly AcpSessionEvent[]): AcpProfileCatalog[] {
  let latest: AcpProfileCatalog | null = null
  for (const event of events) {
    const summary = extractEventSummary(event)
    const next = summary ? catalogFromSummary(summary) : null
    if (next) latest = next
  }
  return latest ? [latest] : []
}

/** 订阅当前全部活动 ACP 会话的后台增量事件流，对高频增量与工具更新做 rAF 合帧，并在卸载或关闭时自动取消订阅。 */
export function useAcpSessionSubscriptions(options: {
  readonly sessionOrder: readonly string[]
  readonly activeSessionIdRef: { current: string | null }
  readonly activeViewRef: { current: string }
  readonly sessionStore: AcpSessionStore
  readonly setCatalogs: Dispatch<SetStateAction<Record<string, AcpProfileCatalog>>>
  readonly setError: (message: string | null) => void
}): void {
  const { sessionOrder, activeSessionIdRef, activeViewRef, sessionStore, setCatalogs, setError } =
    options
  const streamsRef = useRef(new Map<string, () => void>())
  const pendingEventsRef = useRef(new Map<string, AcpSessionEvent[]>())
  const rafIdRef = useRef(0)

  const applySessionBatch = useCallback(
    (id: string, events: readonly AcpSessionEvent[]) => {
      const focused = activeViewRef.current === 'acp' && activeSessionIdRef.current === id
      sessionStore.updateSession(id, current =>
        current ? applyAcpSessionEvents(current, events, focused) : current,
      )
      const catalogs = collectCatalogUpdates(events)
      if (catalogs.length > 0) {
        setCatalogs(prev => mergeCatalogMap(prev, catalogs))
      }
    },
    [activeSessionIdRef, activeViewRef, sessionStore, setCatalogs],
  )

  const flushPendingEvents = useCallback(() => {
    rafIdRef.current = 0
    if (pendingEventsRef.current.size === 0) return
    const batch = new Map(pendingEventsRef.current)
    pendingEventsRef.current.clear()
    for (const [id, events] of batch) {
      applySessionBatch(id, events)
    }
  }, [applySessionBatch])

  useEffect(() => {
    const activeSet = new Set(sessionOrder)
    for (const [id, stop] of streamsRef.current) {
      if (!activeSet.has(id)) {
        stop()
        streamsRef.current.delete(id)
        pendingEventsRef.current.delete(id)
      }
    }
    for (const id of sessionOrder) {
      if (streamsRef.current.has(id)) continue
      const stop = subscribeAcpSessionEvents(
        id,
        event => {
          if (
            typeof requestAnimationFrame === 'function' &&
            shouldBatchSessionEvent(sessionStore.getSession(id), event)
          ) {
            const list = pendingEventsRef.current.get(id) ?? []
            list.push(event)
            pendingEventsRef.current.set(id, list)
            if (rafIdRef.current === 0) {
              rafIdRef.current = requestAnimationFrame(flushPendingEvents)
            }
            return
          }
          // 结构类与交互类事件（快照、状态变化、审批卡）立即冲刷前序队列并同步合入，保序且无感知延迟。
          const queued = pendingEventsRef.current.get(id)
          if (queued) pendingEventsRef.current.delete(id)
          applySessionBatch(id, queued ? [...queued, event] : [event])
        },
        message => {
          setError(message)
        },
      )
      streamsRef.current.set(id, stop)
    }
  }, [sessionOrder, applySessionBatch, flushPendingEvents, sessionStore, setError])

  useEffect(
    () => () => {
      if (rafIdRef.current !== 0) {
        cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = 0
      }
      pendingEventsRef.current.clear()
      for (const stop of streamsRef.current.values()) stop()
      streamsRef.current.clear()
    },
    [],
  )
}

/** 将活动 ACP 会话发布给顶部 `WorkspaceTabsProvider`；直接订阅轻量元数据存储，流式输出期间零重渲染。 */
export function usePublishAcpWorkTabs(input: {
  readonly enabled: boolean
  readonly publishAcpGroup: ReturnType<typeof useWorkspaceTabs> extends infer T
    ? T extends { publishAcpGroup: infer F }
      ? F | undefined
      : undefined
    : undefined
  readonly sessionStore: AcpSessionStore
  readonly activeSessionId: string | null
  readonly busy: boolean
  readonly selectSession: (id: string | null) => void
  readonly closeSession: (id: string) => Promise<void>
  readonly openNewDraft: () => void
}): void {
  const {
    enabled,
    publishAcpGroup,
    sessionStore,
    activeSessionId,
    busy,
    selectSession,
    closeSession,
    openNewDraft,
  } = input
  const callbacksRef = useRef({ selectSession, closeSession, openNewDraft })
  callbacksRef.current = { selectSession, closeSession, openNewDraft }
  const lastSignatureRef = useRef<string | null>(null)

  useEffect(() => {
    if (!publishAcpGroup) return
    const syncTabs = (): void => {
      if (!enabled) {
        if (lastSignatureRef.current === 'disabled') return
        lastSignatureRef.current = 'disabled'
        publishAcpGroup(null)
        return
      }
      const tabs = sessionStore.getMetaList().map(meta => ({
        id: meta.id,
        projectId: meta.projectId,
        title: meta.title,
        description: `${meta.profileName} · ${meta.cwd}`,
        running: meta.running,
        unread: meta.unread,
      }))
      const signature = JSON.stringify({ activeSessionId, busy, tabs })
      if (lastSignatureRef.current === signature) return
      lastSignatureRef.current = signature
      publishAcpGroup({
        activeId: activeSessionId,
        busy,
        tabs,
        select: id => callbacksRef.current.selectSession(id),
        close: id => {
          void callbacksRef.current.closeSession(id)
        },
        create: () => {
          callbacksRef.current.openNewDraft()
        },
        render: (id, visible) => <AcpSessionPane sessionId={id} visible={visible} />,
      })
    }
    syncTabs()
    return sessionStore.subscribeMeta(syncTabs)
  }, [activeSessionId, busy, enabled, publishAcpGroup, sessionStore])
}

function mergeHistoryLists(
  previous: readonly AcpHistorySessionItem[],
  incoming: readonly AcpHistorySessionItem[],
  replaced?: { readonly profileId: string; readonly projectIds: ReadonlySet<string> },
): readonly AcpHistorySessionItem[] {
  const merged = new Map<string, AcpHistorySessionItem>()
  for (const item of previous) {
    if (
      replaced &&
      item.profileId === replaced.profileId &&
      replaced.projectIds.has(item.projectId)
    )
      continue
    merged.set(`${item.profileId}:${item.remoteSessionId}`, item)
  }
  for (const item of incoming) merged.set(`${item.profileId}:${item.remoteSessionId}`, item)
  return [...merged.values()].toSorted((left, right) => right.updatedAt - left.updatedAt)
}

function collectMergedHistory(
  settled: readonly PromiseSettledResult<readonly AcpHistorySessionItem[]>[],
): readonly AcpHistorySessionItem[] {
  const incoming = settled.flatMap(result => (result.status === 'fulfilled' ? result.value : []))
  return mergeHistoryLists([], incoming)
}

function collectStatusCatalogs(data: {
  readonly catalogs?: readonly AcpProfileCatalog[]
  readonly probes: readonly AcpProbeResult[]
  readonly sessions: readonly AcpSessionSummary[]
}): AcpProfileCatalog[] {
  return [
    ...(data.catalogs ?? []),
    ...data.probes.map(catalogFromProbe).filter((item): item is AcpProfileCatalog => item !== null),
    ...data.sessions
      .map(catalogFromSummary)
      .filter((item): item is AcpProfileCatalog => item !== null),
  ]
}

function pickSelectedProfileId(current: string, profiles: readonly AcpEngineProfile[]): string {
  if (profiles.some(item => item.id === current && !item.disabled)) return current
  return profiles.find(item => !item.disabled)?.id ?? profiles[0]?.id ?? 'builtin-antigravity'
}

function useAcpHistorySync(input: {
  readonly hostReady: boolean
  readonly enabled: boolean
  readonly selectedProfileId: string
  readonly navigationView: string
  readonly activeView: string
  readonly selectedProjectId: string | undefined
  readonly historyTargets: readonly {
    readonly projectId: string
    readonly workspaceId: string | null
  }[]
  readonly setHistory: Dispatch<SetStateAction<readonly AcpHistorySessionItem[]>>
  readonly setLoadingHistory: Dispatch<SetStateAction<boolean>>
}) {
  const {
    hostReady,
    enabled,
    selectedProfileId,
    navigationView,
    activeView,
    selectedProjectId,
    historyTargets,
    setHistory,
    setLoadingHistory,
  } = input
  const historyTargetsRef = useRef(historyTargets)
  historyTargetsRef.current = historyTargets
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const refreshGenRef = useRef(0)
  const targetKey = historyTargets.map(item => item.projectId).join('|')
  const lastAutoSyncRef = useRef<{ readonly key: string; readonly at: number } | null>(null)

  useEffect(() => {
    if (!enabled) refreshGenRef.current += 1
  }, [enabled])

  useEffect(
    () => () => {
      refreshGenRef.current += 1
    },
    [],
  )

  const refreshHistory = useCallback(async () => {
    const targets = historyTargetsRef.current
    const generation = ++refreshGenRef.current
    if (!hostReady || !enabled) {
      setHistory([])
      setLoadingHistory(false)
      return
    }
    if (targets.length === 0 || !selectedProfileId) return
    setLoadingHistory(true)
    try {
      const settled = await Promise.allSettled(
        targets.map(target =>
          listAcpHistorySessions({
            profileId: selectedProfileId,
            projectId: target.projectId,
            workspaceId: target.workspaceId,
          }),
        ),
      )
      if (refreshGenRef.current !== generation || !enabledRef.current) return
      // 仅对本次实际成功的项目执行替换，避免网络或进程查询失败清空既有本地历史。
      const fulfilledProjectIds = new Set<string>()
      for (let index = 0; index < settled.length; index += 1) {
        if (settled[index]?.status === 'fulfilled') {
          fulfilledProjectIds.add(targets[index]!.projectId)
        }
      }
      if (fulfilledProjectIds.size === 0) return
      const incoming = collectMergedHistory(settled)
      setHistory(prev =>
        mergeHistoryLists(prev, incoming, {
          profileId: selectedProfileId,
          projectIds: fulfilledProjectIds,
        }),
      )
    } catch {
      // 远端历史查询失败时保留已加载的本地历史条目，避免侧栏闪烁清空。
    } finally {
      if (refreshGenRef.current === generation) setLoadingHistory(false)
    }
  }, [enabled, hostReady, selectedProfileId, setHistory, setLoadingHistory])

  useEffect(() => {
    if (!enabled || (navigationView !== 'acp' && activeView !== 'acp')) return
    const syncKey = `${selectedProfileId}|${targetKey}`
    const now = Date.now()
    // 短时间内反复切换原生/ACP 视图复用近期拉取结果，避免无谓触发多项目 listSessions。
    if (
      lastAutoSyncRef.current !== null &&
      lastAutoSyncRef.current.key === syncKey &&
      now - lastAutoSyncRef.current.at < 12_000
    ) {
      return
    }
    lastAutoSyncRef.current = { key: syncKey, at: now }
    void refreshHistory()
  }, [
    enabled,
    navigationView,
    activeView,
    selectedProfileId,
    selectedProjectId,
    targetKey,
    refreshHistory,
  ])

  return refreshHistory
}

/** 同步后台 ACP 状态、本机引擎探测、模型/模式目录与当前工作区历史会话列表。 */
export function useAcpStatusSync(input: {
  readonly hostReady: boolean
  readonly enabled: boolean
  readonly selectedProfileId: string
  readonly navigationView: string
  readonly activeView: string
  readonly selectedProjectId: string | undefined
  readonly historyTargets: readonly {
    readonly projectId: string
    readonly workspaceId: string | null
  }[]
  readonly setEnabledState: Dispatch<SetStateAction<boolean>>
  readonly setProfiles: Dispatch<SetStateAction<readonly AcpEngineProfile[]>>
  readonly setProbes: Dispatch<SetStateAction<Record<string, AcpProbeResult>>>
  readonly setCatalogs: Dispatch<SetStateAction<Record<string, AcpProfileCatalog>>>
  readonly setSelectedProfileId: Dispatch<SetStateAction<string>>
  readonly sessionStore: AcpSessionStore
  readonly setSessionOrder: Dispatch<SetStateAction<readonly string[]>>
  readonly setActiveSessionId: Dispatch<SetStateAction<string | null>>
  readonly setHistory: Dispatch<SetStateAction<readonly AcpHistorySessionItem[]>>
  readonly setLoadingHistory: Dispatch<SetStateAction<boolean>>
  readonly setProbingProfileId: Dispatch<SetStateAction<string | null>>
  readonly hydrateQuotas?: (quotas: readonly AcpAccountQuotaSnapshot[] | undefined) => void
  readonly setError: Dispatch<SetStateAction<string | null>>
}) {
  const {
    hostReady,
    enabled,
    navigationView,
    activeView,
    setEnabledState,
    setProfiles,
    setProbes,
    setCatalogs,
    setSelectedProfileId,
    sessionStore,
    setSessionOrder,
    setActiveSessionId,
    setHistory,
    setProbingProfileId,
    hydrateQuotas,
    setError,
  } = input
  const pendingAutoProbeIdRef = useRef<string | null>(null)
  const inAcpViewRef = useRef(navigationView === 'acp' || activeView === 'acp')
  inAcpViewRef.current = navigationView === 'acp' || activeView === 'acp'

  const probeProfile = useCallback(
    async (profileId: string): Promise<AcpProbeResult | null> => {
      if (pendingAutoProbeIdRef.current === profileId) pendingAutoProbeIdRef.current = null
      setProbingProfileId(profileId)
      try {
        const result = await probeAcpEngine(profileId)
        setProbes(prev => ({ ...prev, [result.profileId]: result }))
        const catalog = catalogFromProbe(result)
        if (catalog) {
          setCatalogs(prev => mergeCatalogMap(prev, [catalog]))
        }
        return result
      } catch (cause) {
        setError(formatAcpError(cause, '探测 ACP 引擎失败'))
        return null
      } finally {
        setProbingProfileId(current => (current === profileId ? null : current))
      }
    },
    [setCatalogs, setError, setProbes, setProbingProfileId],
  )

  const refreshStatus = useCallback(async () => {
    if (!hostReady) return
    try {
      const data = await fetchAcpStatus()
      const nextEnabled = typeof data.enabled === 'boolean' ? data.enabled : true
      setEnabledState(nextEnabled)
      setProfiles(data.profiles)
      setProbes(prev => {
        const next = { ...prev }
        for (const item of data.probes) next[item.profileId] = item
        return next
      })
      setCatalogs(prev => mergeCatalogMap(prev, collectStatusCatalogs(data)))
      hydrateQuotas?.(data.quotas)
      setSelectedProfileId(current => pickSelectedProfileId(current, data.profiles))
      const nextOrder = data.sessions.map(item => item.id)
      const activeIds = new Set(nextOrder)
      sessionStore.replaceAll(prev => {
        const next: Record<string, AcpLiveSessionState> = {}
        for (const item of data.sessions) {
          next[item.id] = prev[item.id]
            ? { ...prev[item.id]!, summary: item }
            : createInitialAcpSessionState(item)
        }
        return next
      })
      sessionStore.setOrder(nextOrder)
      if (data.history !== undefined) {
        const localItems = data.history
        setHistory(prev => (nextEnabled ? mergeHistoryLists(prev, localItems) : []))
      } else if (!nextEnabled) {
        setHistory([])
      }
      setSessionOrder(nextOrder)
      setActiveSessionId(current => (current && activeIds.has(current) ? current : null))
      // 仅在用户实际进入 ACP 视图时再按需拉起首次探测，避免开机常驻外部 ACP 进程。
      if (nextEnabled && data.profiles.length > 0 && data.probes.length === 0) {
        const firstId = data.profiles[0]!.id
        if (inAcpViewRef.current) void probeProfile(firstId)
        else pendingAutoProbeIdRef.current = firstId
      } else {
        pendingAutoProbeIdRef.current = null
      }
    } catch (cause) {
      setError(formatAcpError(cause, '读取 ACP 状态失败'))
    }
  }, [
    hostReady,
    hydrateQuotas,
    probeProfile,
    sessionStore,
    setActiveSessionId,
    setCatalogs,
    setEnabledState,
    setError,
    setHistory,
    setProbes,
    setProfiles,
    setSelectedProfileId,
    setSessionOrder,
  ])

  useEffect(() => {
    if (hostReady) void refreshStatus()
  }, [hostReady, refreshStatus])

  useEffect(() => {
    if (!hostReady || !enabled) return
    if (navigationView !== 'acp' && activeView !== 'acp') return
    const targetId = pendingAutoProbeIdRef.current
    if (!targetId) return
    pendingAutoProbeIdRef.current = null
    void probeProfile(targetId)
  }, [activeView, enabled, hostReady, navigationView, probeProfile])

  const refreshHistory = useAcpHistorySync(input)

  return useMemo(
    () => ({ probeProfile, refreshStatus, refreshHistory }),
    [probeProfile, refreshHistory, refreshStatus],
  )
}

/** 同步内置 ACP 界面插件的装卸状态，并封装后台全局启停开关切换。 */
export function useAcpEnableToggle(input: {
  readonly enabled: boolean
  readonly sessionOrder: readonly string[]
  readonly refreshStatus: () => Promise<void>
  readonly onRemoveWorkTab: (tabId: string) => void
  readonly setEnabledState: Dispatch<SetStateAction<boolean>>
  readonly setTogglingEnabled: Dispatch<SetStateAction<boolean>>
  readonly sessionStore: AcpSessionStore
  readonly setSessionOrder: Dispatch<SetStateAction<readonly string[]>>
  readonly setActiveSessionId: Dispatch<SetStateAction<string | null>>
  readonly setHistory: Dispatch<SetStateAction<readonly AcpHistorySessionItem[]>>
  readonly setError: Dispatch<SetStateAction<string | null>>
}) {
  const {
    enabled,
    sessionOrder,
    refreshStatus,
    onRemoveWorkTab,
    setEnabledState,
    setTogglingEnabled,
    sessionStore,
    setSessionOrder,
    setActiveSessionId,
    setHistory,
    setError,
  } = input
  const uiRuntime = useUiRuntime()

  useEffect(() => {
    void syncBuiltinUiPlugin(uiRuntime, 'mydsh.acp-ui', enabled).catch(cause => {
      setError(formatAcpError(cause, '切换 ACP 模式界面状态失败'))
    })
  }, [enabled, setError, uiRuntime])

  return useCallback(
    async (nextEnabled: boolean): Promise<boolean> => {
      setTogglingEnabled(true)
      setError(null)
      try {
        const applied = await setAcpEnabled(nextEnabled)
        setEnabledState(applied)
        if (!applied) {
          for (const id of sessionOrder) onRemoveWorkTab(`acp:${id}`)
          sessionStore.setOrder([])
          sessionStore.replaceAll(() => ({}))
          setSessionOrder([])
          setActiveSessionId(null)
          setHistory([])
        } else {
          void refreshStatus()
        }
        return true
      } catch (cause) {
        setError(
          formatAcpError(cause, nextEnabled ? '启用 ACP 外部代理失败' : '停用 ACP 外部代理失败'),
        )
        return false
      } finally {
        setTogglingEnabled(false)
      }
    },
    [
      onRemoveWorkTab,
      refreshStatus,
      sessionOrder,
      sessionStore,
      setActiveSessionId,
      setEnabledState,
      setError,
      setHistory,
      setSessionOrder,
      setTogglingEnabled,
    ],
  )
}
