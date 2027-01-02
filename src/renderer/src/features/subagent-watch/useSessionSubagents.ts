/**
 * 当前会话子代理统一聚合与控制 Hook：运行在 renderer。
 * 自动跟随当前聚焦的原生或 ACP 会话，统一汇聚原生子代理、跨引擎编排子代理与 ACP 内部子代理，
 * 为右边栏「子代理」页签图标运行提示与列表面板共享同一份轮询与停止控制，避免重复 IPC 拉取。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { NativeSubagentSummary } from '../../../../shared/multi-agent.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { useOptionalAcp, useOptionalAcpSession } from '../acp/AcpProvider.tsx'
import type { AcpSessionSummary, AcpTimelineItem } from '../acp/acp-types.ts'
import { useOptionalOrchestration } from '../orchestration/OrchestrationProvider.tsx'
import {
  extractAcpSubagentTasks,
  nativeSummaryToUnified,
  orchestratedRunToUnified,
  type UnifiedSubagentSummary,
} from './subagent-extractor.ts'

const NATIVE_POLL_MS = 2_000
const noopSubscribe = () => () => undefined

/** 当前活动会话的子代理聚合状态与操作契约。 */
export interface ActiveSessionSubagentsState {
  readonly mode: 'native' | 'acp'
  readonly sessionId: string | null
  readonly projectId: string | null
  readonly items: readonly UnifiedSubagentSummary[]
  readonly runningCount: number
  readonly canCancelAcpTurn: boolean
  readonly refreshing: boolean
  refresh(): Promise<void>
  stopSubagent(item: UnifiedSubagentSummary): Promise<void>
}

function useSafeWorkspaceSnapshot() {
  const store = useWorkspaceStore()
  const subscribe = typeof store.subscribe === 'function' ? store.subscribe : noopSubscribe
  const getSnapshot = useCallback(() => store.getSnapshot?.() ?? null, [store])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** 轮询并缓存指定原生父会话名下的全部原生子代理摘要（静默空闲态仅按需拉取一次）。 */
export function useNativeSubagentSummaries(
  sessionId: string | null | undefined,
  sessionRunning: boolean,
  panelVisible = false,
): {
  readonly items: readonly NativeSubagentSummary[]
  readonly refreshing: boolean
  readonly refresh: () => Promise<void>
} {
  const [items, setItems] = useState<readonly NativeSubagentSummary[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const requestSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
    }
  }, [])

  const refresh = useCallback(async () => {
    const api = window.dshDesktop?.orchestration
    if (!sessionId || typeof api?.listNativeSubagents !== 'function') {
      requestSeqRef.current += 1
      setItems([])
      setRefreshing(false)
      return
    }
    const seq = ++requestSeqRef.current
    setRefreshing(true)
    try {
      const next = await api.listNativeSubagents(sessionId)
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setItems(Array.isArray(next) ? next : [])
    } catch {
      // 静默忽略瞬时 IPC 抖动，避免干扰右边栏渲染。
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setRefreshing(false)
      }
    }
  }, [sessionId])

  useEffect(() => {
    requestSeqRef.current += 1
    if (!sessionId) {
      setItems([])
      setRefreshing(false)
      return
    }
    void refresh()
  }, [refresh, sessionId])

  const hasRunning = items.some(item => item.status === 'running')
  useEffect(() => {
    if (!sessionId || (!sessionRunning && !hasRunning && !panelVisible)) return
    const timer = window.setInterval(() => {
      void refresh()
    }, NATIVE_POLL_MS)
    return () => {
      window.clearInterval(timer)
    }
  }, [hasRunning, panelVisible, refresh, sessionId, sessionRunning])

  return { items, refreshing, refresh }
}

/** 聚合 ACP 会话名下的内部子代理与跨引擎编排子代理摘要。 */
export function useAcpSubagentSummaries(
  sessionId: string | null | undefined,
  summary: AcpSessionSummary | undefined,
  timeline: readonly AcpTimelineItem[] | undefined,
): readonly UnifiedSubagentSummary[] {
  const orchestration = useOptionalOrchestration()
  const acpTasks = useMemo(() => extractAcpSubagentTasks(timeline, summary), [summary, timeline])
  const orchestratedRuns = useMemo(() => {
    if (!sessionId || !orchestration) return []
    const direct = orchestration.runsForParent(sessionId)
    const bridged = orchestration.runsForParent(`acp-bridge:${sessionId}`)
    const merged = [...direct]
    for (const run of bridged) {
      if (!merged.some(item => item.runId === run.runId)) merged.push(run)
    }
    return merged.map(run => orchestratedRunToUnified(run, summary?.projectId))
  }, [orchestration, sessionId, summary?.projectId])

  return useMemo(() => {
    const combined = [...orchestratedRuns, ...acpTasks]
    const active = combined
      .filter(item => item.status === 'running')
      .toSorted((left, right) => right.startedAt - left.startedAt)
    const settled = combined
      .filter(item => item.status !== 'running')
      .toSorted((left, right) => right.startedAt - left.startedAt)
    return [...active, ...settled]
  }, [acpTasks, orchestratedRuns])
}

/** 构造原生会话下的统一子代理列表（原生子代理 + 跨引擎编排子代理）。 */
export function mergeNativeAndOrchestratedSubagents(
  nativeItems: readonly NativeSubagentSummary[],
  orchestratedRuns: ReturnType<
    NonNullable<ReturnType<typeof useOptionalOrchestration>>['runsForParent']
  >,
  projectId?: string,
): readonly UnifiedSubagentSummary[] {
  const nativeUnified = nativeItems.map(item => nativeSummaryToUnified(item, projectId))
  const seenChildIds = new Set(nativeItems.map(item => item.childSessionId))
  const orchUnified = orchestratedRuns
    .filter(run => !run.childSessionId || !seenChildIds.has(run.childSessionId))
    .map(run => orchestratedRunToUnified(run, projectId))
  const combined = [...nativeUnified, ...orchUnified]
  const active = combined
    .filter(item => item.status === 'running')
    .toSorted((left, right) => right.startedAt - left.startedAt)
  const settled = combined
    .filter(item => item.status !== 'running')
    .toSorted((left, right) => right.startedAt - left.startedAt)
  return [...active, ...settled]
}

interface ActiveWatchSourceHint {
  readonly source: 'native-child' | 'orchestrated' | 'acp-tool'
  readonly acpSessionId?: string | undefined
}

function resolveSubagentSessionTarget(
  snapshot: ReturnType<typeof useSafeWorkspaceSnapshot>,
  acp: ReturnType<typeof useOptionalAcp>,
  activeWatchSource: ActiveWatchSourceHint | null | undefined,
): {
  readonly isAcpMode: boolean
  readonly acpSessionId: string | null
  readonly nativeSessionId: string | null
  readonly nativeRunning: boolean
  readonly panelVisible: boolean
} {
  const viewingAcpSubagent =
    snapshot?.activeView === 'subagent-watch' &&
    activeWatchSource?.source === 'acp-tool' &&
    Boolean(activeWatchSource.acpSessionId)
  const isAcpMode =
    acp !== null &&
    (viewingAcpSubagent || (snapshot?.activeView === 'acp' && acp.activeSessionId !== null))
  const acpSessionId = viewingAcpSubagent
    ? (activeWatchSource?.acpSessionId ?? null)
    : (acp?.activeSessionId ?? null)
  const nativeSessionId = isAcpMode ? null : (snapshot?.selectedSessionId ?? null)
  const nativeSession = (snapshot?.sessions ?? []).find(item => item.sessionId === nativeSessionId)
  const nativeRunning =
    nativeSession?.running === true ||
    (nativeSessionId !== null &&
      (snapshot?.awaitingResponseSessionIds ?? []).includes(nativeSessionId))
  const panelVisible =
    snapshot?.activeRightIslandId === 'subagents' && snapshot?.informationCollapsed !== true
  return { isAcpMode, acpSessionId, nativeSessionId, nativeRunning, panelVisible }
}

async function stopUnifiedSubagent(options: {
  readonly item: UnifiedSubagentSummary
  readonly orchestration: ReturnType<typeof useOptionalOrchestration>
  readonly acp: ReturnType<typeof useOptionalAcp>
  readonly refreshNative: () => Promise<void>
}): Promise<void> {
  const { item, orchestration, acp, refreshNative } = options
  if (item.source === 'orchestrated' && item.runId && orchestration) {
    await orchestration.cancelRun(item.runId)
    return
  }
  if (item.source === 'native-child' && item.parentSessionId && item.childSessionId) {
    await window.dshDesktop?.orchestration?.interruptNativeSubagent?.(
      item.parentSessionId,
      item.childSessionId,
    )
    await refreshNative()
    return
  }
  if (item.source === 'acp-tool' && item.acpSessionId && acp) {
    await acp.cancelTurn(item.acpSessionId)
  }
}

/** 跟随当前聚焦原生或 ACP 会话（含正在查看的子代理标签归属会话）聚合完整子代理列表。 */
export function useActiveSessionSubagents(
  activeWatchSource?: ActiveWatchSourceHint | null,
): ActiveSessionSubagentsState {
  const store = useWorkspaceStore()
  const snapshot = useSafeWorkspaceSnapshot()
  const acp = useOptionalAcp()
  const orchestration = useOptionalOrchestration()
  const target = resolveSubagentSessionTarget(snapshot, acp, activeWatchSource)
  const acpLiveSession = useOptionalAcpSession(target.isAcpMode ? target.acpSessionId : null)
  const nativeSubagents = useNativeSubagentSummaries(
    target.nativeSessionId,
    target.nativeRunning,
    target.panelVisible,
  )
  const nativeOrchestrated = useMemo(
    () =>
      target.nativeSessionId && orchestration
        ? orchestration.runsForParent(target.nativeSessionId)
        : [],
    [orchestration, target.nativeSessionId],
  )
  const selectedProjectId = store.selectedProject?.()?.id ?? snapshot?.selectedProjectId ?? null
  const nativeItems = useMemo(
    () =>
      mergeNativeAndOrchestratedSubagents(
        nativeSubagents.items,
        nativeOrchestrated,
        selectedProjectId ?? undefined,
      ),
    [nativeOrchestrated, nativeSubagents.items, selectedProjectId],
  )
  const acpItems = useAcpSubagentSummaries(
    target.isAcpMode ? target.acpSessionId : null,
    acpLiveSession?.summary,
    acpLiveSession?.timeline,
  )
  const items = target.isAcpMode ? acpItems : nativeItems
  const runningCount = useMemo(
    () => items.reduce((count, item) => count + (item.status === 'running' ? 1 : 0), 0),
    [items],
  )
  const canCancelAcpTurn = target.isAcpMode && acpLiveSession?.summary.status === 'running'
  const activeProjectId = target.isAcpMode
    ? (acpLiveSession?.summary.projectId ?? selectedProjectId)
    : selectedProjectId

  const refreshNative = nativeSubagents.refresh
  const refresh = useCallback(async () => {
    if (!target.isAcpMode) await refreshNative()
  }, [refreshNative, target.isAcpMode])

  const stopSubagent = useCallback(
    (item: UnifiedSubagentSummary) =>
      stopUnifiedSubagent({ item, orchestration, acp, refreshNative }),
    [acp, orchestration, refreshNative],
  )

  return useMemo(
    () => ({
      mode: target.isAcpMode ? 'acp' : 'native',
      sessionId: target.isAcpMode ? target.acpSessionId : target.nativeSessionId,
      projectId: activeProjectId,
      items,
      runningCount,
      canCancelAcpTurn,
      refreshing: target.isAcpMode ? false : nativeSubagents.refreshing,
      refresh,
      stopSubagent,
    }),
    [
      activeProjectId,
      canCancelAcpTurn,
      items,
      nativeSubagents.refreshing,
      refresh,
      runningCount,
      stopSubagent,
      target.acpSessionId,
      target.isAcpMode,
      target.nativeSessionId,
    ],
  )
}
