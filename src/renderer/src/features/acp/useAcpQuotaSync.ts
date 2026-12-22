/**
 * ACP 账号额度同步 Hook：负责缓存水合、进入 ACP 视图按需拉取、手动强制刷新与轮次完成后的静默节流刷新。
 * 运行在 renderer；卸载或停用 ACP 时自动中止在途请求并清理状态。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchAcpAccountQuota } from './acp-client.ts'
import type { AcpSessionStore } from './acp-session-store.ts'
import {
  isAcpAccountQuotaSupported,
  type AcpAccountQuotaSnapshot,
  type AcpEngineProfile,
  type AcpProbeResult,
} from './acp-types.ts'

const AUTO_REFRESH_TTL_MS = 60_000
const TURN_SETTLE_THROTTLE_MS = 30_000

function useAutoQuotaRefresh(input: {
  readonly hostReady: boolean
  readonly enabled: boolean
  readonly inAcpView: boolean
  readonly activeProfile: AcpEngineProfile | undefined
  readonly activeProbe: AcpProbeResult | undefined
  readonly quotasRef: { current: Record<string, AcpAccountQuotaSnapshot> }
  readonly refreshQuota: (
    profileId?: string,
    force?: boolean,
  ) => Promise<AcpAccountQuotaSnapshot | null>
}): void {
  const { hostReady, enabled, inAcpView, activeProfile, activeProbe, quotasRef, refreshQuota } =
    input
  useEffect(() => {
    if (!hostReady || !enabled || !inAcpView || !activeProfile) return
    if (!isAcpAccountQuotaSupported(activeProfile)) return
    if (activeProbe && (activeProbe.missingExecutable || activeProbe.authRequired)) return
    const existing = quotasRef.current[activeProfile.id]
    if (
      existing &&
      existing.error === null &&
      Date.now() - existing.fetchedAt < AUTO_REFRESH_TTL_MS
    ) {
      return
    }
    void refreshQuota(activeProfile.id, false)
  }, [activeProbe, activeProfile, enabled, hostReady, inAcpView, quotasRef, refreshQuota])
}

function useTurnSettleQuotaRefresh(input: {
  readonly hostReady: boolean
  readonly enabled: boolean
  readonly sessionStore: AcpSessionStore
  readonly activeSessionId: string | null
  readonly refreshQuota: (
    profileId?: string,
    force?: boolean,
  ) => Promise<AcpAccountQuotaSnapshot | null>
}): void {
  const { hostReady, enabled, sessionStore, activeSessionId, refreshQuota } = input
  const lastTurnRefreshRef = useRef(0)
  useEffect(() => {
    if (!hostReady || !enabled || !activeSessionId) return
    let wasRunning = sessionStore.getSession(activeSessionId)?.summary.status === 'running'
    return sessionStore.subscribeSession(activeSessionId, () => {
      const current = sessionStore.getSession(activeSessionId)
      const isRunning = current?.summary.status === 'running'
      if (wasRunning && !isRunning && current) {
        const now = Date.now()
        if (now - lastTurnRefreshRef.current >= TURN_SETTLE_THROTTLE_MS) {
          lastTurnRefreshRef.current = now
          void refreshQuota(current.summary.profileId, true)
        }
      }
      wasRunning = isRunning
    })
  }, [activeSessionId, enabled, hostReady, refreshQuota, sessionStore])
}

function mergeQuotaSnapshots(
  previous: Record<string, AcpAccountQuotaSnapshot>,
  incoming: readonly AcpAccountQuotaSnapshot[] | undefined,
): Record<string, AcpAccountQuotaSnapshot> {
  if (!incoming || incoming.length === 0) return previous
  const next = { ...previous }
  let changed = false
  for (const item of incoming) {
    const existing = next[item.profileId]
    if (!existing || item.fetchedAt >= existing.fetchedAt) {
      next[item.profileId] = item
      changed = true
    }
  }
  return changed ? next : previous
}

/** 管理各 ACP 引擎的账号额度快照、加载态以及自动/手动刷新调度。 */
export function useAcpQuotaSync(input: {
  readonly hostReady: boolean
  readonly enabled: boolean
  readonly inAcpView: boolean
  readonly activeProfile: AcpEngineProfile | undefined
  readonly activeProbe: AcpProbeResult | undefined
  readonly sessionStore: AcpSessionStore
  readonly activeSessionId: string | null
}) {
  const {
    hostReady,
    enabled,
    inAcpView,
    activeProfile,
    activeProbe,
    sessionStore,
    activeSessionId,
  } = input
  const [quotas, setQuotas] = useState<Record<string, AcpAccountQuotaSnapshot>>({})
  const [loadingQuotaProfileId, setLoadingQuotaProfileId] = useState<string | null>(null)
  const quotasRef = useRef(quotas)
  quotasRef.current = quotas
  const inflightRef = useRef(new Map<string, Promise<AcpAccountQuotaSnapshot | null>>())
  const abortRef = useRef<AbortController | null>(null)

  const hydrateQuotas = useCallback((incoming: readonly AcpAccountQuotaSnapshot[] | undefined) => {
    if (!incoming || incoming.length === 0) return
    setQuotas(previous => mergeQuotaSnapshots(previous, incoming))
  }, [])

  const refreshQuota = useCallback(
    async (profileId?: string, force = false): Promise<AcpAccountQuotaSnapshot | null> => {
      const targetId = profileId ?? activeProfile?.id
      if (!hostReady || !enabled || !targetId) return null
      const existing = inflightRef.current.get(targetId)
      if (existing) return existing
      const controller = new AbortController()
      abortRef.current = controller
      setLoadingQuotaProfileId(targetId)
      const task = fetchAcpAccountQuota(targetId, force, controller.signal)
        .then(snapshot => {
          if (!snapshot || typeof snapshot.profileId !== 'string') return null
          setQuotas(previous => ({ ...previous, [snapshot.profileId]: snapshot }))
          return snapshot
        })
        .catch(() => null)
        .finally(() => {
          if (inflightRef.current.get(targetId) === task) inflightRef.current.delete(targetId)
          setLoadingQuotaProfileId(current => (current === targetId ? null : current))
        })
      inflightRef.current.set(targetId, task)
      return task
    },
    [activeProfile?.id, enabled, hostReady],
  )

  useEffect(() => {
    if (!enabled) {
      abortRef.current?.abort()
      setQuotas({})
      setLoadingQuotaProfileId(null)
    }
  }, [enabled])
  useEffect(() => () => abortRef.current?.abort(), [])
  useAutoQuotaRefresh({
    hostReady,
    enabled,
    inAcpView,
    activeProfile,
    activeProbe,
    quotasRef,
    refreshQuota,
  })
  useTurnSettleQuotaRefresh({ hostReady, enabled, sessionStore, activeSessionId, refreshQuota })

  return { quotas, loadingQuotaProfileId, hydrateQuotas, refreshQuota }
}
