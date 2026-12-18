/**
 * ACP 协议级登录、取消登录与退出登录状态 Hook：统一驱动设置页、空态工作区、输入区告警
 * 与会话内重登卡片，处理登录取消清理、登出后会话同步以及失效历史会话自动恢复。
 * 运行在 renderer；卸载时自动中止所有在途认证请求，并保持对外动作引用稳定以免触发顶层重渲染。
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { catalogFromProbe, mergeCatalogMap } from './acp-catalog-merge.ts'
import { authenticateAcpEngine, logoutAcpEngine } from './acp-client.ts'
import type { AcpSessionStore } from './acp-session-store.ts'
import {
  formatAcpError,
  type AcpAuthResult,
  type AcpHistorySessionItem,
  type AcpLogoutResult,
  type AcpProbeResult,
  type AcpProfileCatalog,
} from './acp-types.ts'

/** 发起 ACP 协议登录时的可选参数。 */
export interface AuthenticateAcpOptions {
  readonly methodId?: string | null
  readonly sessionId?: string | null
  readonly forceLogoutFirst?: boolean
}

/** 构造 ACP 认证动作 Hook 所需的状态读写依赖。 */
export interface UseAcpAuthActionsInput {
  readonly probes: Readonly<Record<string, AcpProbeResult>>
  readonly sessionStore: AcpSessionStore
  readonly sessionOrderRef: { current: readonly string[] }
  readonly setProbes: Dispatch<SetStateAction<Record<string, AcpProbeResult>>>
  readonly setCatalogs: Dispatch<SetStateAction<Record<string, AcpProfileCatalog>>>
  readonly setSessionOrder: Dispatch<SetStateAction<readonly string[]>>
  readonly setActiveSessionId: Dispatch<SetStateAction<string | null>>
  readonly setError: Dispatch<SetStateAction<string | null>>
  readonly refreshStatus: () => Promise<void>
  readonly openHistorySession: (item: AcpHistorySessionItem) => Promise<void>
  readonly onRemoveWorkTab: (tabId: string) => void
}

function isAbortLikeError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (error instanceof Error && /已取消|aborted/iu.test(error.message)) return true
  return false
}

function removeProfileSessionsFromClient(profileId: string, deps: UseAcpAuthActionsInput): void {
  const removedIds = Object.values(deps.sessionStore.getAll())
    .filter(entry => entry.summary.profileId === profileId)
    .map(entry => entry.summary.id)
  if (removedIds.length === 0) return
  const removedSet = new Set(removedIds)
  const nextOrder = deps.sessionOrderRef.current.filter(id => !removedSet.has(id))
  deps.sessionOrderRef.current = nextOrder
  deps.sessionStore.setOrder(nextOrder)
  for (const id of removedIds) {
    deps.sessionStore.updateSession(id, () => undefined)
    deps.onRemoveWorkTab(`acp:${id}`)
  }
  deps.setSessionOrder(prev => prev.filter(id => !removedSet.has(id)))
  deps.setActiveSessionId(current =>
    current !== null && removedSet.has(current) ? (nextOrder.at(-1) ?? null) : current,
  )
}

function applyProbeAndCatalog(
  profileId: string,
  probe: AcpProbeResult,
  deps: UseAcpAuthActionsInput,
): void {
  deps.setProbes(prev => ({ ...prev, [profileId]: probe }))
  const catalog = catalogFromProbe(probe)
  if (catalog) deps.setCatalogs(prev => mergeCatalogMap(prev, [catalog]))
}

async function recoverErroredAcpSession(
  sessionId: string | null | undefined,
  deps: UseAcpAuthActionsInput,
): Promise<void> {
  if (!sessionId) return
  const summary = deps.sessionStore.getSession(sessionId)?.summary
  if (!summary || summary.status !== 'error' || !summary.remoteSessionId) return
  // 登录恢复后自动重拉因鉴权失败断开的历史会话，避免用户手动关闭后再打开。
  const nextOrder = deps.sessionOrderRef.current.filter(id => id !== sessionId)
  deps.sessionOrderRef.current = nextOrder
  deps.sessionStore.setOrder(nextOrder)
  deps.sessionStore.updateSession(sessionId, () => undefined)
  deps.setSessionOrder(prev => prev.filter(id => id !== sessionId))
  deps.onRemoveWorkTab(`acp:${sessionId}`)
  await deps.openHistorySession({
    remoteSessionId: summary.remoteSessionId,
    profileId: summary.profileId,
    projectId: summary.projectId,
    workspaceId: summary.workspaceId,
    cwd: summary.cwd,
    title: summary.title,
    source: 'local',
    updatedAt: summary.updatedAt,
  })
}

async function executeAcpAuthenticate(input: {
  readonly profileId: string
  readonly options: AuthenticateAcpOptions | undefined
  readonly controller: AbortController
  readonly depsRef: { readonly current: UseAcpAuthActionsInput }
}): Promise<AcpAuthResult | null> {
  const { profileId, options, controller, depsRef } = input
  const deps = depsRef.current
  try {
    const currentProbe = deps.probes[profileId]
    if (options?.forceLogoutFirst && currentProbe?.available && currentProbe.supportsLogout) {
      const out = await logoutAcpEngine(profileId, controller.signal)
      removeProfileSessionsFromClient(profileId, depsRef.current)
      applyProbeAndCatalog(profileId, out.probe, depsRef.current)
    }
    const result = await authenticateAcpEngine(
      profileId,
      options?.methodId ?? null,
      controller.signal,
    )
    const latest = depsRef.current
    applyProbeAndCatalog(profileId, result.probe, latest)
    if (result.authenticated) {
      latest.setError(null)
      await recoverErroredAcpSession(options?.sessionId, latest)
      void latest.refreshStatus()
    } else if (result.probe.error) {
      latest.setError(result.probe.error)
    }
    return result
  } catch (cause) {
    if (!isAbortLikeError(cause, controller.signal)) {
      depsRef.current.setError(formatAcpError(cause, 'ACP 登录失败'))
    }
    return null
  }
}

/** 构造 ACP 登录、取消登录与退出登录动作及其进行中状态。 */
export function useAcpAuthActions(deps: UseAcpAuthActionsInput) {
  const [authenticatingProfileId, setAuthenticatingProfileId] = useState<string | null>(null)
  const [loggingOutProfileId, setLoggingOutProfileId] = useState<string | null>(null)
  const authControllersRef = useRef(new Map<string, AbortController>())
  const depsRef = useRef(deps)
  depsRef.current = deps

  useEffect(
    () => () => {
      for (const controller of authControllersRef.current.values()) {
        controller.abort(new Error('ACP 视图已卸载'))
      }
      authControllersRef.current.clear()
    },
    [],
  )

  const cancelAuthentication = useCallback((profileId: string) => {
    const controller = authControllersRef.current.get(profileId)
    if (!controller) return
    authControllersRef.current.delete(profileId)
    controller.abort(new Error('已取消 ACP 登录'))
    setAuthenticatingProfileId(current => (current === profileId ? null : current))
  }, [])

  const logoutProfile = useCallback(
    async (profileId: string): Promise<AcpLogoutResult | null> => {
      cancelAuthentication(profileId)
      setLoggingOutProfileId(profileId)
      depsRef.current.setError(null)
      try {
        const result = await logoutAcpEngine(profileId)
        removeProfileSessionsFromClient(profileId, depsRef.current)
        applyProbeAndCatalog(profileId, result.probe, depsRef.current)
        return result
      } catch (cause) {
        depsRef.current.setError(formatAcpError(cause, 'ACP 退出登录失败'))
        return null
      } finally {
        setLoggingOutProfileId(current => (current === profileId ? null : current))
      }
    },
    [cancelAuthentication],
  )

  const authenticateProfile = useCallback(
    async (profileId: string, options?: AuthenticateAcpOptions): Promise<AcpAuthResult | null> => {
      if (authControllersRef.current.has(profileId)) return null
      const controller = new AbortController()
      authControllersRef.current.set(profileId, controller)
      setAuthenticatingProfileId(profileId)
      depsRef.current.setError(null)
      try {
        return await executeAcpAuthenticate({ profileId, options, controller, depsRef })
      } finally {
        if (authControllersRef.current.get(profileId) === controller) {
          authControllersRef.current.delete(profileId)
        }
        setAuthenticatingProfileId(current => (current === profileId ? null : current))
      }
    },
    [],
  )

  return {
    authenticatingProfileId,
    loggingOutProfileId,
    authenticateProfile,
    cancelAuthentication,
    logoutProfile,
  }
}
