/**
 * ACP 会话与引擎操作 Hook：将远端调用与状态更新逻辑从 `AcpProvider` 拆出以保持组件短小清晰。
 * 运行在 renderer；仅调用 `acp-client.ts` 与传入的状态写入器，不独立持有订阅资源。
 */
import { useCallback, useMemo, type Dispatch, type SetStateAction } from 'react'
import {
  closeAcpSession,
  deleteAcpSession,
  openAcpHistorySession,
  removeAcpEngineProfile,
  saveAcpEngineProfile,
} from './acp-client.ts'
import { catalogFromSummary, mergeCatalogMap } from './acp-catalog-merge.ts'
import { createInitialAcpSessionState } from './acp-reducer.ts'
import {
  launchAndRegisterAcpSession,
  normalizeStartOptions,
  type StartNewAcpSessionOptions,
} from './acp-session-launch.ts'
import type { AcpSessionStore } from './acp-session-store.ts'
import { resolveAdjacentItemAfterClose } from '../workspace-tabs/tab-order.ts'
import {
  formatAcpError,
  isAcpAuthErrorMessage,
  type AcpEngineProfile,
  type AcpHistorySessionItem,
  type AcpProbeResult,
  type AcpProfileCatalog,
  type AcpSessionSummary,
  type AcpToolDomain,
  type SaveAcpProfileRequest,
} from './acp-types.ts'

export { useAcpTurnActions } from './useAcpTurnActions.ts'
export type { StartNewAcpSessionOptions } from './acp-session-launch.ts'

/** 传给 `useAcpSessionActions` 的状态回调与上下文依赖。 */
export interface AcpActionDeps {
  readonly profiles: readonly AcpEngineProfile[]
  readonly selectedProfileId: string
  readonly draftModelId: string | null
  readonly draftThoughtLevelId: string | null
  readonly draftModeId: string | null
  readonly draftTurbo: boolean
  readonly sessionOrderRef: { current: readonly string[] }
  readonly sessionStore: AcpSessionStore
  readonly resolveActiveProject: (preferredProjectId?: string) => {
    readonly projectId: string
    readonly workspaceId: string | null
  } | null
  readonly resolveHistoryTarget?: (
    item: Pick<AcpHistorySessionItem, 'projectId' | 'workspaceId' | 'cwd'>,
  ) => {
    readonly projectId: string
    readonly workspaceId: string | null
  }
  readonly refreshStatus: () => Promise<void>
  readonly probeProfile: (profileId: string) => Promise<AcpProbeResult | null>
  readonly setSelectedProfileId: Dispatch<SetStateAction<string>>
  readonly setDraftProjectId: Dispatch<SetStateAction<string | null>>
  readonly setDraftTurbo: Dispatch<SetStateAction<boolean>>
  readonly setCatalogs: Dispatch<SetStateAction<Record<string, AcpProfileCatalog>>>
  readonly setSessionOrder: Dispatch<SetStateAction<readonly string[]>>
  readonly setHistory: Dispatch<SetStateAction<readonly AcpHistorySessionItem[]>>
  readonly setActiveSessionId: Dispatch<SetStateAction<string | null>>
  readonly setBusy: Dispatch<SetStateAction<boolean>>
  readonly setError: Dispatch<SetStateAction<string | null>>
  readonly onActivateAcpView: () => void
  readonly onRemoveWorkTab: (tabId: string) => void
  readonly onOpenExplicitDraft?: (projectId: string | null) => void
}

function useRegisterOpenedSession(deps: AcpActionDeps) {
  const {
    sessionOrderRef,
    sessionStore,
    setSessionOrder,
    setActiveSessionId,
    setCatalogs,
    onActivateAcpView,
  } = deps
  return useCallback(
    (summary: AcpSessionSummary) => {
      sessionStore.updateSession(summary.id, current =>
        current ? { ...current, summary, unread: false } : createInitialAcpSessionState(summary),
      )
      const catalog = catalogFromSummary(summary)
      if (catalog) {
        setCatalogs(prev => mergeCatalogMap(prev, [catalog]))
      }
      if (!sessionOrderRef.current.includes(summary.id)) {
        const nextOrder = [...sessionOrderRef.current, summary.id]
        sessionOrderRef.current = nextOrder
        sessionStore.setOrder(nextOrder)
      }
      setSessionOrder(prev => (prev.includes(summary.id) ? prev : [...prev, summary.id]))
      setActiveSessionId(summary.id)
      onActivateAcpView()
    },
    [
      onActivateAcpView,
      sessionOrderRef,
      sessionStore,
      setActiveSessionId,
      setCatalogs,
      setSessionOrder,
    ],
  )
}

function useAcpHistoryOpenAction(
  deps: AcpActionDeps,
  registerOpenedSession: (summary: AcpSessionSummary) => void,
) {
  const {
    profiles,
    sessionStore,
    resolveHistoryTarget,
    setActiveSessionId,
    setBusy,
    setError,
    onActivateAcpView,
  } = deps
  return useCallback(
    async (item: AcpHistorySessionItem) => {
      // 该历史会话若已在当前窗口处于健康打开态，直接零延迟切到对应标签；若之前因报错断开则允许重新拉起。
      const existing = Object.values(sessionStore.getAll()).find(
        entry =>
          entry.summary.profileId === item.profileId &&
          entry.summary.remoteSessionId === item.remoteSessionId &&
          entry.summary.status !== 'closed' &&
          entry.summary.status !== 'error',
      )
      if (existing) {
        const targetId = existing.summary.id
        setActiveSessionId(targetId)
        if (existing.unread) {
          sessionStore.updateSession(targetId, current =>
            current && current.unread ? { ...current, unread: false } : current,
          )
        }
        onActivateAcpView()
        return
      }
      const profile = profiles.find(entry => entry.id === item.profileId)
      const resolvedTarget = resolveHistoryTarget
        ? resolveHistoryTarget(item)
        : { projectId: item.projectId, workspaceId: item.workspaceId }
      setBusy(true)
      setError(null)
      try {
        const summary = await openAcpHistorySession({
          profileId: item.profileId,
          remoteSessionId: item.remoteSessionId,
          projectId: resolvedTarget.projectId,
          workspaceId: resolvedTarget.workspaceId,
          title: item.title,
          enabledDomains: profile?.defaultDomains ?? ['database', 'ssh'],
          updatedAt: item.updatedAt,
        })
        registerOpenedSession(summary)
      } catch (cause) {
        setError(formatAcpError(cause, '恢复 ACP 历史会话失败'))
      } finally {
        setBusy(false)
      }
    },
    [
      onActivateAcpView,
      profiles,
      registerOpenedSession,
      resolveHistoryTarget,
      sessionStore,
      setActiveSessionId,
      setBusy,
      setError,
    ],
  )
}

function useStartNewAcpSessionAction(
  deps: AcpActionDeps,
  registerOpenedSession: (summary: AcpSessionSummary) => void,
) {
  const {
    profiles,
    selectedProfileId,
    draftModelId,
    draftThoughtLevelId,
    draftModeId,
    draftTurbo,
    resolveActiveProject,
    probeProfile,
    setBusy,
    setError,
  } = deps
  return useCallback(
    async (input?: StartNewAcpSessionOptions | readonly AcpToolDomain[]): Promise<boolean> => {
      const opts = normalizeStartOptions(input)
      const project = resolveActiveProject(opts.projectId)
      if (!project) {
        setError('请先在左上角打开或选择一个项目工作区，再启动 ACP 会话')
        return false
      }
      const profileId = opts.profileId ?? selectedProfileId
      const domains = opts.enabledDomains ??
        profiles.find(item => item.id === profileId)?.defaultDomains ?? ['database', 'ssh']
      setBusy(true)
      setError(null)
      try {
        await launchAndRegisterAcpSession({
          project,
          profileId,
          domains,
          opts,
          draft: {
            modelId: draftModelId,
            thoughtLevelId: draftThoughtLevelId,
            modeId: draftModeId,
            turbo: draftTurbo,
          },
          registerOpenedSession,
        })
        return true
      } catch (cause) {
        const message = formatAcpError(cause, '创建 ACP 会话失败')
        setError(message)
        if (isAcpAuthErrorMessage(message)) void probeProfile(profileId)
        return false
      } finally {
        setBusy(false)
      }
    },
    [
      draftModeId,
      draftModelId,
      draftThoughtLevelId,
      draftTurbo,
      probeProfile,
      profiles,
      registerOpenedSession,
      resolveActiveProject,
      selectedProfileId,
      setBusy,
      setError,
    ],
  )
}

function useAcpOpenActions(deps: AcpActionDeps) {
  const {
    resolveActiveProject,
    setDraftProjectId,
    setDraftTurbo,
    setActiveSessionId,
    setError,
    onActivateAcpView,
    onOpenExplicitDraft,
  } = deps
  const registerOpenedSession = useRegisterOpenedSession(deps)
  const openHistorySession = useAcpHistoryOpenAction(deps, registerOpenedSession)
  const startNewSession = useStartNewAcpSessionAction(deps, registerOpenedSession)
  const openNewDraft = useCallback(
    (projectId?: string) => {
      onOpenExplicitDraft?.(projectId ?? resolveActiveProject()?.projectId ?? null)
      if (projectId !== undefined) setDraftProjectId(projectId)
      setDraftTurbo(false)
      setActiveSessionId(null)
      setError(null)
      onActivateAcpView()
    },
    [
      onActivateAcpView,
      onOpenExplicitDraft,
      resolveActiveProject,
      setActiveSessionId,
      setDraftProjectId,
      setDraftTurbo,
      setError,
    ],
  )
  return { openNewDraft, startNewSession, openHistorySession }
}

const PLACEHOLDER_ACP_TITLES = new Set(['新 ACP 会话', '未命名 ACP 会话'])

function toLocalHistoryEntry(summary: AcpSessionSummary): AcpHistorySessionItem | null {
  const trimmedTitle = summary.title.trim()
  if (!summary.remoteSessionId || !trimmedTitle || PLACEHOLDER_ACP_TITLES.has(trimmedTitle)) {
    return null
  }
  return {
    remoteSessionId: summary.remoteSessionId,
    profileId: summary.profileId,
    projectId: summary.projectId,
    workspaceId: summary.workspaceId,
    cwd: summary.cwd,
    ...(summary.currentModelId ? { modelId: summary.currentModelId } : {}),
    ...(summary.currentModelId ? { thoughtLevelId: summary.currentThoughtLevelId ?? null } : {}),
    title: trimmedTitle,
    source: 'local',
    updatedAt: summary.updatedAt,
  }
}

function upsertLocalHistoryEntry(
  previous: readonly AcpHistorySessionItem[],
  incoming: AcpHistorySessionItem,
): readonly AcpHistorySessionItem[] {
  const filtered = previous.filter(
    item =>
      !(item.profileId === incoming.profileId && item.remoteSessionId === incoming.remoteSessionId),
  )
  return [incoming, ...filtered].toSorted((left, right) => right.updatedAt - left.updatedAt)
}

function useAcpSelectCloseActions(deps: AcpActionDeps) {
  const {
    sessionOrderRef,
    sessionStore,
    setSessionOrder,
    setHistory,
    setActiveSessionId,
    setBusy,
    setError,
    onRemoveWorkTab,
  } = deps

  const selectSession = useCallback(
    (sessionId: string | null) => {
      setActiveSessionId(sessionId)
      if (!sessionId) return
      sessionStore.updateSession(sessionId, entry =>
        entry && entry.unread ? { ...entry, unread: false } : entry,
      )
    },
    [sessionStore, setActiveSessionId],
  )

  const closeSession = useCallback(
    async (sessionId: string) => {
      setBusy(true)
      try {
        const allBefore = sessionStore.getAll()
        const closedSummary = allBefore[sessionId]?.summary
        const closedProjectId = closedSummary?.projectId
        await closeAcpSession(sessionId)
        const historyItem = closedSummary ? toLocalHistoryEntry(closedSummary) : null
        if (historyItem) {
          setHistory(prev => upsertLocalHistoryEntry(prev, historyItem))
        }
        const currentOrder = sessionOrderRef.current
        const sameProjectBefore = closedProjectId
          ? currentOrder.filter(id => allBefore[id]?.summary.projectId === closedProjectId)
          : currentOrder
        const closedIndex = sameProjectBefore.indexOf(sessionId)
        const adjacentSessionId = resolveAdjacentItemAfterClose(sameProjectBefore, closedIndex)
        const nextOrder = currentOrder.filter(id => id !== sessionId)
        sessionOrderRef.current = nextOrder
        sessionStore.setOrder(nextOrder)
        sessionStore.updateSession(sessionId, () => undefined)
        setSessionOrder(prev => prev.filter(id => id !== sessionId))
        setActiveSessionId(current =>
          current !== sessionId ? current : (adjacentSessionId ?? null),
        )
        onRemoveWorkTab(`acp:${sessionId}`)
      } catch (cause) {
        setError(formatAcpError(cause, '关闭 ACP 会话失败'))
      } finally {
        setBusy(false)
      }
    },
    [
      onRemoveWorkTab,
      sessionOrderRef,
      sessionStore,
      setActiveSessionId,
      setBusy,
      setError,
      setHistory,
      setSessionOrder,
    ],
  )

  return { selectSession, closeSession }
}

function useAcpProfileActions(deps: AcpActionDeps) {
  const { profiles, refreshStatus, probeProfile, setSelectedProfileId, setBusy, setError } = deps

  const saveProfile = useCallback(
    async (request: SaveAcpProfileRequest): Promise<boolean> => {
      const before = request.id ? profiles.find(item => item.id === request.id) : undefined
      setBusy(true)
      setError(null)
      try {
        const saved = await saveAcpEngineProfile(request)
        await refreshStatus()
        if (!saved.disabled) setSelectedProfileId(saved.id)
        const launchChanged =
          !before ||
          before.command !== saved.command ||
          before.sandbox !== saved.sandbox ||
          before.args.join('\0') !== saved.args.join('\0')
        if (launchChanged && !saved.disabled) void probeProfile(saved.id)
        return true
      } catch (cause) {
        setError(formatAcpError(cause, '保存 ACP 引擎配置失败'))
        return false
      } finally {
        setBusy(false)
      }
    },
    [probeProfile, profiles, refreshStatus, setBusy, setError, setSelectedProfileId],
  )

  const removeProfile = useCallback(
    async (id: string, revision: number): Promise<boolean> => {
      setBusy(true)
      setError(null)
      try {
        await removeAcpEngineProfile(id, revision)
        await refreshStatus()
        return true
      } catch (cause) {
        setError(formatAcpError(cause, '删除 ACP 引擎配置失败'))
        return false
      } finally {
        setBusy(false)
      }
    },
    [refreshStatus, setBusy, setError],
  )

  return { saveProfile, removeProfile }
}

function resolveFallbackAcpActiveId(
  current: string | null,
  removedIds: ReadonlySet<string>,
  nextOrder: readonly string[],
  allBefore: ReturnType<AcpActionDeps['sessionStore']['getAll']>,
): string | null {
  if (current === null || !removedIds.has(current)) return current
  const currentProjectId = allBefore[current]?.summary.projectId
  const candidates = currentProjectId
    ? nextOrder.filter(id => allBefore[id]?.summary.projectId === currentProjectId)
    : nextOrder
  return candidates.at(-1) ?? null
}

function useAcpDeleteAction(deps: AcpActionDeps) {
  const {
    sessionOrderRef,
    sessionStore,
    setSessionOrder,
    setHistory,
    setActiveSessionId,
    setBusy,
    setError,
    onRemoveWorkTab,
  } = deps

  return useCallback(
    async (target: {
      readonly profileId: string
      readonly sessionId: string | null
      readonly remoteSessionId: string | null
    }): Promise<boolean> => {
      setBusy(true)
      setError(null)
      try {
        await deleteAcpSession(target)
        const removedIds = new Set<string>()
        if (target.sessionId) removedIds.add(target.sessionId)
        for (const [id, entry] of Object.entries(sessionStore.getAll())) {
          if (
            target.remoteSessionId &&
            entry.summary.profileId === target.profileId &&
            entry.summary.remoteSessionId === target.remoteSessionId
          ) {
            removedIds.add(id)
          }
        }
        if (removedIds.size > 0) {
          const allBefore = sessionStore.getAll()
          const nextOrder = sessionOrderRef.current.filter(id => !removedIds.has(id))
          sessionOrderRef.current = nextOrder
          sessionStore.setOrder(nextOrder)
          sessionStore.replaceAll(prev => {
            const next = { ...prev }
            for (const id of removedIds) delete next[id]
            return next
          })
          setSessionOrder(prev => prev.filter(id => !removedIds.has(id)))
          setActiveSessionId(current =>
            resolveFallbackAcpActiveId(current, removedIds, nextOrder, allBefore),
          )
          for (const id of removedIds) onRemoveWorkTab(`acp:${id}`)
        }
        if (target.remoteSessionId) {
          setHistory(prev =>
            prev.filter(
              item =>
                !(
                  item.profileId === target.profileId &&
                  item.remoteSessionId === target.remoteSessionId
                ),
            ),
          )
        }
        return true
      } catch (cause) {
        setError(formatAcpError(cause, '删除 ACP 会话失败'))
        return false
      } finally {
        setBusy(false)
      }
    },
    [
      onRemoveWorkTab,
      sessionOrderRef,
      sessionStore,
      setActiveSessionId,
      setBusy,
      setError,
      setHistory,
      setSessionOrder,
    ],
  )
}

/** 构造 ACP 会话启停、删除与引擎配置变更等交互动作。 */
export function useAcpSessionActions(deps: AcpActionDeps) {
  const { openNewDraft, startNewSession, openHistorySession } = useAcpOpenActions(deps)
  const { selectSession, closeSession } = useAcpSelectCloseActions(deps)
  const deleteSession = useAcpDeleteAction(deps)
  const { saveProfile, removeProfile } = useAcpProfileActions(deps)
  return useMemo(
    () => ({
      openNewDraft,
      startNewSession,
      openHistorySession,
      selectSession,
      closeSession,
      deleteSession,
      saveProfile,
      removeProfile,
    }),
    [
      openNewDraft,
      startNewSession,
      openHistorySession,
      selectSession,
      closeSession,
      deleteSession,
      saveProfile,
      removeProfile,
    ],
  )
}
