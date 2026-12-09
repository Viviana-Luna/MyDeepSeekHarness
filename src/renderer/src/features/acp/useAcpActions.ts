/**
 * ACP 会话与引擎操作 Hook：将远端调用与状态更新逻辑从 `AcpProvider` 拆出以保持组件短小清晰。
 * 运行在 renderer；仅调用 `acp-client.ts` 与传入的状态写入器，不独立持有订阅资源。
 */
import { useCallback, useMemo, type Dispatch, type SetStateAction } from 'react'
import {
  closeAcpSession,
  createAcpSession,
  deleteAcpSession,
  openAcpHistorySession,
  removeAcpEngineProfile,
  saveAcpEngineProfile,
  selectAcpMode,
  selectAcpModel,
  selectAcpThoughtLevel,
  sendAcpPrompt,
  setAcpTurbo,
} from './acp-client.ts'
import { catalogFromSummary, mergeCatalogMap } from './acp-catalog-merge.ts'
import { createInitialAcpSessionState } from './acp-reducer.ts'
import type { AcpSessionStore } from './acp-session-store.ts'
import {
  formatAcpError,
  resolveAcpModelEfforts,
  type AcpEngineProfile,
  type AcpHistorySessionItem,
  type AcpImageAttachment,
  type AcpProbeResult,
  type AcpProfileCatalog,
  type AcpSessionSummary,
  type AcpToolDomain,
  type SaveAcpProfileRequest,
} from './acp-types.ts'

export { useAcpTurnActions } from './useAcpTurnActions.ts'

/** 创建新 ACP 会话时的可选覆盖参数（支持空态首条消息直发并携带草稿所选模型、推理强度与权限模式）。 */
export interface StartNewAcpSessionOptions {
  readonly projectId?: string | undefined
  readonly workspaceId?: string | null | undefined
  readonly profileId?: string | undefined
  readonly enabledDomains?: readonly AcpToolDomain[] | undefined
  readonly modelId?: string | null | undefined
  readonly thoughtLevelId?: string | null | undefined
  readonly modeId?: string | null | undefined
  readonly turbo?: boolean | undefined
  readonly initialPrompt?: string | undefined
  readonly initialImages?: readonly AcpImageAttachment[] | undefined
}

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
}

function normalizeStartOptions(
  input?: StartNewAcpSessionOptions | readonly AcpToolDomain[],
): StartNewAcpSessionOptions {
  if (!input) return {}
  return Array.isArray(input)
    ? { enabledDomains: input as readonly AcpToolDomain[] }
    : (input as StartNewAcpSessionOptions)
}

async function applyDraftPreferences(
  initialSummary: AcpSessionSummary,
  preferences: {
    readonly modelId: string | null
    readonly thoughtLevelId: string | null
    readonly modeId: string | null
    readonly turbo: boolean
  },
): Promise<AcpSessionSummary> {
  let summary = initialSummary
  const { modelId, thoughtLevelId, modeId, turbo } = preferences
  if (
    modelId &&
    modelId !== summary.currentModelId &&
    summary.availableModels.some(item => item.id === modelId)
  ) {
    summary = await selectAcpModel(summary.id, modelId)
  }
  const activeModel = summary.availableModels.find(item => item.id === summary.currentModelId)
  const supportedEfforts = resolveAcpModelEfforts(activeModel, summary.availableThoughtLevels ?? [])
  if (
    thoughtLevelId &&
    thoughtLevelId !== summary.currentThoughtLevelId &&
    supportedEfforts.some(item => item.id === thoughtLevelId)
  ) {
    summary = await selectAcpThoughtLevel(summary.id, thoughtLevelId)
  }
  if (turbo) {
    summary = await setAcpTurbo(summary.id, true)
  } else if (
    modeId &&
    modeId !== summary.currentModeId &&
    summary.availableModes.some(item => item.id === modeId)
  ) {
    summary = await selectAcpMode(summary.id, modeId)
  }
  return summary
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
  const { profiles, sessionStore, setActiveSessionId, setBusy, setError, onActivateAcpView } = deps
  return useCallback(
    async (item: AcpHistorySessionItem) => {
      // 该历史会话若已在当前窗口打开，直接零延迟切到对应活动标签，避免多余的后台 IPC 与重载。
      const existing = Object.values(sessionStore.getAll()).find(
        entry =>
          entry.summary.profileId === item.profileId &&
          entry.summary.remoteSessionId === item.remoteSessionId &&
          entry.summary.status !== 'closed',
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
      setBusy(true)
      setError(null)
      try {
        const summary = await openAcpHistorySession({
          profileId: item.profileId,
          remoteSessionId: item.remoteSessionId,
          projectId: item.projectId,
          workspaceId: item.workspaceId,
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
      sessionStore,
      setActiveSessionId,
      setBusy,
      setError,
    ],
  )
}

async function dispatchInitialPrompt(
  sessionId: string,
  opts: StartNewAcpSessionOptions,
): Promise<void> {
  const prompt = opts.initialPrompt?.trim() ?? ''
  const initialImages = opts.initialImages ?? []
  if (prompt || initialImages.length > 0) {
    await sendAcpPrompt(sessionId, prompt, initialImages)
  }
}

async function launchAndRegisterAcpSession(params: {
  readonly project: { readonly projectId: string; readonly workspaceId: string | null }
  readonly profileId: string
  readonly domains: readonly AcpToolDomain[]
  readonly opts: StartNewAcpSessionOptions
  readonly draft: {
    readonly modelId: string | null
    readonly thoughtLevelId: string | null
    readonly modeId: string | null
    readonly turbo: boolean
  }
  readonly registerOpenedSession: (summary: AcpSessionSummary) => void
}): Promise<void> {
  const { project, profileId, domains, opts, draft, registerOpenedSession } = params
  let createdSessionId: string | null = null
  let registered = false
  try {
    const created = await createAcpSession({
      profileId,
      projectId: project.projectId,
      workspaceId: opts.workspaceId !== undefined ? opts.workspaceId : project.workspaceId,
      enabledDomains: domains,
    })
    createdSessionId = created.id
    const configured = await applyDraftPreferences(created, {
      modelId: opts.modelId !== undefined ? opts.modelId : draft.modelId,
      thoughtLevelId:
        opts.thoughtLevelId !== undefined ? opts.thoughtLevelId : draft.thoughtLevelId,
      modeId: opts.modeId !== undefined ? opts.modeId : draft.modeId,
      turbo: opts.turbo !== undefined ? opts.turbo : draft.turbo,
    })
    // 先提交首条消息（后端同步完成载荷与队列校验即返回），失败时不切换标签以免卸载空态页丢失草稿与附件。
    await dispatchInitialPrompt(configured.id, opts)
    registerOpenedSession(configured)
    registered = true
  } catch (cause) {
    // 偏好应用失败导致会话未注册到界面时主动回收后台会话，避免孤立子进程/租约泄漏。
    if (createdSessionId !== null && !registered) {
      void closeAcpSession(createdSessionId).catch(() => undefined)
    }
    throw cause
  }
}

function useAcpOpenActions(deps: AcpActionDeps) {
  const {
    profiles,
    selectedProfileId,
    draftModelId,
    draftThoughtLevelId,
    draftModeId,
    draftTurbo,
    resolveActiveProject,
    setDraftProjectId,
    setDraftTurbo,
    setActiveSessionId,
    setBusy,
    setError,
    onActivateAcpView,
  } = deps
  const registerOpenedSession = useRegisterOpenedSession(deps)
  const openHistorySession = useAcpHistoryOpenAction(deps, registerOpenedSession)

  const openNewDraft = useCallback(
    (projectId?: string) => {
      if (projectId !== undefined) setDraftProjectId(projectId)
      setDraftTurbo(false)
      setActiveSessionId(null)
      setError(null)
      onActivateAcpView()
    },
    [onActivateAcpView, setActiveSessionId, setDraftProjectId, setDraftTurbo, setError],
  )

  const startNewSession = useCallback(
    async (input?: StartNewAcpSessionOptions | readonly AcpToolDomain[]): Promise<boolean> => {
      const opts = normalizeStartOptions(input)
      const project = resolveActiveProject(opts.projectId)
      if (!project) {
        setError('请先在左上角打开或选择一个项目工作区，再启动 ACP 会话')
        return false
      }
      const profileId = opts.profileId ?? selectedProfileId
      const profile = profiles.find(item => item.id === profileId)
      const domains = opts.enabledDomains ?? profile?.defaultDomains ?? ['database', 'ssh']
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
        setError(formatAcpError(cause, '创建 ACP 会话失败'))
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
      profiles,
      registerOpenedSession,
      resolveActiveProject,
      selectedProfileId,
      setBusy,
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
        const nextOrder = sessionOrderRef.current.filter(id => id !== sessionId)
        const sameProjectOrder = closedProjectId
          ? nextOrder.filter(id => allBefore[id]?.summary.projectId === closedProjectId)
          : nextOrder
        sessionOrderRef.current = nextOrder
        sessionStore.setOrder(nextOrder)
        sessionStore.updateSession(sessionId, () => undefined)
        setSessionOrder(prev => prev.filter(id => id !== sessionId))
        setActiveSessionId(current =>
          current !== sessionId ? current : (sameProjectOrder.at(-1) ?? null),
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
