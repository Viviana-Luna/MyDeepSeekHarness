/**
 * ACP 模式常驻状态 Provider：持有引擎配置、启用开关、探测与模型/模式目录缓存、历史列表、
 * 活动 ACP 会话与流式订阅，并向 `WorkspaceTabsProvider` 发布 `acpGroup` 以接入顶栏工作标签与双栏分屏。
 * 运行在 renderer；卸载或运行时断开时自动释放所有 `followRemote` 订阅。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { projectContainsPath } from '../../domain/project.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { shallowEqual, useWorkspaceSelector } from '../../hooks/useWorkspaceSelector.ts'
import type { WorkspaceSnapshot } from '../../models/workspace/store.ts'
import { useWorkspaceTabs } from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import { AcpSessionStore, type AcpLiveSessionMeta } from './acp-session-store.ts'
import {
  resolveAcpModelEfforts,
  type AcpEngineProfile,
  type AcpHistorySessionItem,
  type AcpImageAttachment,
  type AcpInteractionAnswerItem,
  type AcpLiveSessionState,
  type AcpProbeResult,
  type AcpProfileCatalog,
  type AcpQueueAction,
  type AcpToolDomain,
  type SaveAcpProfileRequest,
} from './acp-types.ts'
import { AcpProfileModal } from './AcpProfileModal.tsx'
import {
  useAcpSessionActions,
  useAcpTurnActions,
  type StartNewAcpSessionOptions,
} from './useAcpActions.ts'
import {
  useAcpEnableToggle,
  useAcpSessionSubscriptions,
  useAcpStatusSync,
  usePublishAcpWorkTabs,
} from './useAcpRuntimeSync.tsx'

/** ACP 上下文向侧栏、空态工作区、插件面板和对话面板暴露的操作与只读快照。 */
export interface AcpContextValue {
  readonly enabled: boolean
  readonly togglingEnabled: boolean
  readonly profiles: readonly AcpEngineProfile[]
  readonly probes: Readonly<Record<string, AcpProbeResult>>
  readonly catalogs: Readonly<Record<string, AcpProfileCatalog>>
  readonly selectedProfileId: string
  readonly draftProjectId: string | null
  readonly draftModelId: string | null
  readonly draftThoughtLevelId: string | null
  readonly draftModeId: string | null
  readonly draftTurbo: boolean
  readonly history: readonly AcpHistorySessionItem[]
  readonly loadingHistory: boolean
  readonly sessionOrder: readonly string[]
  readonly activeSessionId: string | null
  readonly busy: boolean
  readonly probingProfileId: string | null
  readonly error: string | null
  readonly profileModalOpen: boolean
  readonly editingProfile: AcpEngineProfile | null
  clearError(): void
  setEnabled(enabled: boolean): Promise<boolean>
  selectProfile(profileId: string): void
  setDraftModelId(modelId: string | null): void
  setDraftThoughtLevelId(thoughtLevelId: string | null): void
  setDraftModeId(modeId: string | null): void
  setDraftTurbo(enabled: boolean): void
  openNewDraft(projectId?: string): void
  openProfileModal(profile: AcpEngineProfile | null): void
  closeProfileModal(): void
  refreshStatus(): Promise<void>
  probeProfile(profileId: string): Promise<AcpProbeResult | null>
  saveProfile(request: SaveAcpProfileRequest): Promise<boolean>
  removeProfile(id: string, revision: number): Promise<boolean>
  refreshHistory(): Promise<void>
  startNewSession(input?: StartNewAcpSessionOptions | readonly AcpToolDomain[]): Promise<boolean>
  openHistorySession(item: AcpHistorySessionItem): Promise<void>
  selectSession(sessionId: string | null): void
  closeSession(sessionId: string): Promise<void>
  deleteSession(target: {
    readonly profileId: string
    readonly sessionId: string | null
    readonly remoteSessionId: string | null
  }): Promise<boolean>
  sendPrompt(
    sessionId: string,
    text: string,
    images?: readonly AcpImageAttachment[],
    steer?: boolean,
  ): Promise<boolean>
  updateQueue(input: {
    readonly sessionId: string
    readonly itemId: string
    readonly action: AcpQueueAction
    readonly text?: string | null
  }): Promise<boolean>
  cancelTurn(sessionId: string): Promise<void>
  answerPermission(sessionId: string, requestId: string, optionId: string | null): Promise<void>
  answerInteraction(input: {
    readonly sessionId: string
    readonly interactionId: string
    readonly cancelled: boolean
    readonly answers: readonly AcpInteractionAnswerItem[]
  }): Promise<void>
  changeModel(sessionId: string, modelId: string): Promise<void>
  changeThoughtLevel(sessionId: string, thoughtLevelId: string): Promise<void>
  changeModelSelection(
    sessionId: string,
    modelId: string,
    thoughtLevelId?: string | null,
  ): Promise<void>
  changeMode(sessionId: string, modeId: string): Promise<void>
  changeTurbo(sessionId: string, enabled: boolean): Promise<void>
}

const AcpContext = createContext<AcpContextValue | null>(null)
const AcpSessionStoreContext = createContext<AcpSessionStore | null>(null)
const EMPTY_META_LIST: readonly AcpLiveSessionMeta[] = []
const noopUnsubscribe = (): void => undefined

function useAcpLocalState() {
  const [enabled, setEnabledState] = useState(true)
  const [togglingEnabled, setTogglingEnabled] = useState(false)
  const [profiles, setProfiles] = useState<readonly AcpEngineProfile[]>([])
  const [probes, setProbes] = useState<Record<string, AcpProbeResult>>({})
  const [catalogs, setCatalogs] = useState<Record<string, AcpProfileCatalog>>({})
  const [selectedProfileId, setSelectedProfileId] = useState('builtin-antigravity')
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null)
  const [draftModelId, setDraftModelId] = useState<string | null>(null)
  const [draftThoughtLevelId, setDraftThoughtLevelId] = useState<string | null>(null)
  const [draftModeId, setDraftModeId] = useState<string | null>(null)
  const [draftTurbo, setDraftTurbo] = useState(false)
  const [history, setHistory] = useState<readonly AcpHistorySessionItem[]>([])
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [sessionOrder, setSessionOrder] = useState<readonly string[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [probingProfileId, setProbingProfileId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [profileModalOpen, setProfileModalOpen] = useState(false)
  const [editingProfile, setEditingProfile] = useState<AcpEngineProfile | null>(null)

  const activeCatalog = catalogs[selectedProfileId]
  useEffect(() => {
    setDraftModelId(current => {
      const models = activeCatalog?.availableModels ?? []
      if (current && models.some(item => item.id === current)) return current
      return activeCatalog?.defaultModelId ?? models[0]?.id ?? null
    })
    setDraftModeId(current => {
      const modes = activeCatalog?.availableModes ?? []
      if (current && modes.some(item => item.id === current)) return current
      return activeCatalog?.defaultModeId ?? modes[0]?.id ?? null
    })
  }, [selectedProfileId, activeCatalog])

  useEffect(() => {
    setDraftThoughtLevelId(current => {
      const models = activeCatalog?.availableModels ?? []
      const targetModelId = draftModelId ?? activeCatalog?.defaultModelId ?? models[0]?.id ?? null
      const selectedModel = models.find(item => item.id === targetModelId)
      const efforts = resolveAcpModelEfforts(
        selectedModel,
        activeCatalog?.availableThoughtLevels ?? [],
      )
      if (efforts.length === 0) return null
      if (current && efforts.some(item => item.id === current)) return current
      const fallback = activeCatalog?.defaultThoughtLevelId
      if (fallback && efforts.some(item => item.id === fallback)) return fallback
      return efforts[0]?.id ?? null
    })
  }, [selectedProfileId, activeCatalog, draftModelId])

  const openProfileModal = useCallback((profile: AcpEngineProfile | null) => {
    setEditingProfile(profile)
    setProfileModalOpen(true)
  }, [])
  const closeProfileModal = useCallback(() => {
    setProfileModalOpen(false)
    setEditingProfile(null)
  }, [])
  const clearError = useCallback(() => setError(null), [])

  return {
    enabled,
    setEnabledState,
    togglingEnabled,
    setTogglingEnabled,
    profiles,
    setProfiles,
    probes,
    setProbes,
    catalogs,
    setCatalogs,
    selectedProfileId,
    setSelectedProfileId,
    draftProjectId,
    setDraftProjectId,
    draftModelId,
    setDraftModelId,
    draftThoughtLevelId,
    setDraftThoughtLevelId,
    draftModeId,
    setDraftModeId,
    draftTurbo,
    setDraftTurbo,
    history,
    setHistory,
    loadingHistory,
    setLoadingHistory,
    sessionOrder,
    setSessionOrder,
    activeSessionId,
    setActiveSessionId,
    busy,
    setBusy,
    probingProfileId,
    setProbingProfileId,
    error,
    setError,
    profileModalOpen,
    editingProfile,
    openProfileModal,
    closeProfileModal,
    clearError,
  }
}

function matchesProjectSummary(
  summary: AcpLiveSessionState['summary'],
  project: WorkspaceSnapshot['projects'][number],
): boolean {
  if (summary.cwd && projectContainsPath(project, summary.cwd)) {
    return true
  }
  return summary.projectId === project.id
}

function useAcpProjectScope(input: {
  readonly projects: WorkspaceSnapshot['projects']
  readonly workProject: WorkspaceSnapshot['workProject']
  readonly selectedProjectId: string | null
  readonly draftProjectId: string | null
  readonly activeSessionIdRef: { readonly current: string | null }
  readonly sessionStore: AcpSessionStore
  readonly setDraftProjectId: (id: string | null) => void
  readonly setActiveSessionId: (id: string | null) => void
}) {
  const {
    projects,
    workProject,
    selectedProjectId,
    draftProjectId,
    activeSessionIdRef,
    sessionStore,
    setDraftProjectId,
    setActiveSessionId,
  } = input
  const realProjects = useMemo(
    () => projects.filter(item => item.source === 'workspace' || Boolean(item.cwd)),
    [projects],
  )
  const availableSpaces = useMemo(
    () => (workProject ? [workProject, ...realProjects] : realProjects),
    [realProjects, workProject],
  )
  const focusedProject =
    selectedProjectId !== null
      ? availableSpaces.find(item => item.id === selectedProjectId)
      : undefined

  useEffect(() => {
    if (!focusedProject) return
    setDraftProjectId(focusedProject.id)
    const currentId = activeSessionIdRef.current
    if (!currentId) return
    const allSessions = sessionStore.getAll()
    const current = allSessions[currentId]
    if (current && matchesProjectSummary(current.summary, focusedProject)) return
    const sameProject = Object.values(allSessions).find(entry =>
      matchesProjectSummary(entry.summary, focusedProject),
    )
    setActiveSessionId(sameProject?.summary.id ?? null)
  }, [activeSessionIdRef, focusedProject, sessionStore, setActiveSessionId, setDraftProjectId])

  const resolveActiveProject = useCallback(
    (preferredProjectId?: string) => {
      const targetId = preferredProjectId ?? focusedProject?.id ?? draftProjectId
      const matched = targetId ? availableSpaces.find(item => item.id === targetId) : undefined
      const current = matched ?? focusedProject ?? realProjects[0] ?? workProject ?? undefined
      if (!current) return null
      const workspaceId = current.source === 'workspace' ? current.workspaceId : null
      return { projectId: current.id, workspaceId }
    },
    [availableSpaces, draftProjectId, focusedProject, realProjects, workProject],
  )

  const historyTargets = useMemo(() => {
    const list = focusedProject ? [focusedProject] : availableSpaces
    return list.map(item => ({
      projectId: item.id,
      workspaceId: item.source === 'workspace' ? item.workspaceId : null,
    }))
  }, [availableSpaces, focusedProject])

  return { focusedProject, resolveActiveProject, historyTargets }
}

function useAssembleAcpContextValue(input: {
  readonly state: ReturnType<typeof useAcpLocalState>
  readonly setEnabled: (enabled: boolean) => Promise<boolean>
  readonly sync: ReturnType<typeof useAcpStatusSync>
  readonly sessionActions: ReturnType<typeof useAcpSessionActions>
  readonly turnActions: ReturnType<typeof useAcpTurnActions>
}): AcpContextValue {
  const { state, setEnabled, sync, sessionActions, turnActions } = input
  return useMemo<AcpContextValue>(
    () => ({
      enabled: state.enabled,
      togglingEnabled: state.togglingEnabled,
      profiles: state.profiles,
      probes: state.probes,
      catalogs: state.catalogs,
      selectedProfileId: state.selectedProfileId,
      draftProjectId: state.draftProjectId,
      draftModelId: state.draftModelId,
      draftThoughtLevelId: state.draftThoughtLevelId,
      draftModeId: state.draftModeId,
      draftTurbo: state.draftTurbo,
      history: state.history,
      loadingHistory: state.loadingHistory,
      sessionOrder: state.sessionOrder,
      activeSessionId: state.activeSessionId,
      busy: state.busy,
      probingProfileId: state.probingProfileId,
      error: state.error,
      profileModalOpen: state.profileModalOpen,
      editingProfile: state.editingProfile,
      clearError: state.clearError,
      setEnabled,
      selectProfile: state.setSelectedProfileId,
      setDraftModelId: state.setDraftModelId,
      setDraftThoughtLevelId: state.setDraftThoughtLevelId,
      setDraftModeId: state.setDraftModeId,
      setDraftTurbo: state.setDraftTurbo,
      openProfileModal: state.openProfileModal,
      closeProfileModal: state.closeProfileModal,
      refreshStatus: sync.refreshStatus,
      probeProfile: sync.probeProfile,
      refreshHistory: sync.refreshHistory,
      ...sessionActions,
      ...turnActions,
    }),
    [
      state.enabled,
      state.togglingEnabled,
      state.profiles,
      state.probes,
      state.catalogs,
      state.selectedProfileId,
      state.draftProjectId,
      state.draftModelId,
      state.draftThoughtLevelId,
      state.draftModeId,
      state.draftTurbo,
      state.history,
      state.loadingHistory,
      state.sessionOrder,
      state.activeSessionId,
      state.busy,
      state.probingProfileId,
      state.error,
      state.profileModalOpen,
      state.editingProfile,
      state.clearError,
      state.setSelectedProfileId,
      state.setDraftModelId,
      state.setDraftThoughtLevelId,
      state.setDraftModeId,
      state.setDraftTurbo,
      state.openProfileModal,
      state.closeProfileModal,
      setEnabled,
      sync,
      sessionActions,
      turnActions,
    ],
  )
}

function useAcpProviderValue(): {
  readonly value: AcpContextValue
  readonly sessionStore: AcpSessionStore
} {
  const snapshot = useWorkspaceSelector(
    state => ({
      hostReady: state.hostStatus?.kind === 'ready',
      activeView: state.activeView,
      navigationView: state.navigationView,
      projects: state.projects,
      workProject: state.workProject,
      selectedProjectId: state.selectedProjectId,
    }),
    shallowEqual,
  )
  const store = useWorkspaceStore()
  const workTabs = useWorkspaceTabs()
  const hostReady = snapshot.hostReady
  const state = useAcpLocalState()
  const [sessionStore] = useState(() => new AcpSessionStore())
  const activeSessionIdRef = useRef(state.activeSessionId)
  activeSessionIdRef.current = state.activeSessionId
  const sessionOrderRef = useRef(state.sessionOrder)
  sessionOrderRef.current = state.sessionOrder
  const activeViewRef = useRef(snapshot.activeView)
  activeViewRef.current = snapshot.activeView

  useEffect(() => {
    sessionStore.setOrder(state.sessionOrder)
  }, [sessionStore, state.sessionOrder])

  // 全部项目模式下将当前活动 ACP 会话（或草稿）的项目归属同步到工作台主状态，避免右侧栏串台到原生会话所属项目。
  useEffect(() => {
    const syncActiveAcpProject = (): void => {
      const activeSummary = state.activeSessionId
        ? sessionStore.getSession(state.activeSessionId)?.summary
        : undefined
      const projectId =
        activeSummary?.projectId && activeSummary.projectId !== 'unassigned'
          ? activeSummary.projectId
          : state.draftProjectId
      store.setActiveAcpProjectId?.(projectId ?? null)
    }
    syncActiveAcpProject()
    return sessionStore.subscribeMeta(syncActiveAcpProject)
  }, [sessionStore, state.activeSessionId, state.draftProjectId, store])

  useEffect(() => {
    return () => {
      store.setActiveAcpProjectId?.(null)
    }
  }, [store])

  useAcpSessionSubscriptions({
    sessionOrder: state.sessionOrder,
    activeSessionIdRef,
    activeViewRef,
    sessionStore,
    setCatalogs: state.setCatalogs,
    setError: state.setError,
  })

  const { focusedProject, resolveActiveProject, historyTargets } = useAcpProjectScope({
    projects: snapshot.projects,
    workProject: snapshot.workProject,
    selectedProjectId: snapshot.selectedProjectId,
    draftProjectId: state.draftProjectId,
    activeSessionIdRef,
    sessionStore,
    setDraftProjectId: state.setDraftProjectId,
    setActiveSessionId: state.setActiveSessionId,
  })

  const sync = useAcpStatusSync({
    hostReady,
    enabled: state.enabled,
    selectedProfileId: state.selectedProfileId,
    navigationView: snapshot.navigationView,
    activeView: snapshot.activeView,
    selectedProjectId: focusedProject?.id,
    historyTargets,
    setEnabledState: state.setEnabledState,
    setProfiles: state.setProfiles,
    setProbes: state.setProbes,
    setCatalogs: state.setCatalogs,
    setSelectedProfileId: state.setSelectedProfileId,
    sessionStore,
    setSessionOrder: state.setSessionOrder,
    setActiveSessionId: state.setActiveSessionId,
    setHistory: state.setHistory,
    setLoadingHistory: state.setLoadingHistory,
    setProbingProfileId: state.setProbingProfileId,
    setError: state.setError,
  })

  const onActivateAcpView = useCallback(() => store.setView('acp'), [store])
  const removeWorkTab = workTabs?.removeTab
  const onRemoveWorkTab = useCallback((tabId: string) => removeWorkTab?.(tabId), [removeWorkTab])
  const setEnabled = useAcpEnableToggle({
    enabled: state.enabled,
    sessionOrder: state.sessionOrder,
    refreshStatus: sync.refreshStatus,
    onRemoveWorkTab,
    setEnabledState: state.setEnabledState,
    setTogglingEnabled: state.setTogglingEnabled,
    sessionStore,
    setSessionOrder: state.setSessionOrder,
    setActiveSessionId: state.setActiveSessionId,
    setHistory: state.setHistory,
    setError: state.setError,
  })

  const sessionActions = useAcpSessionActions({
    profiles: state.profiles,
    selectedProfileId: state.selectedProfileId,
    draftModelId: state.draftModelId,
    draftThoughtLevelId: state.draftThoughtLevelId,
    draftModeId: state.draftModeId,
    draftTurbo: state.draftTurbo,
    sessionOrderRef,
    sessionStore,
    resolveActiveProject,
    refreshStatus: sync.refreshStatus,
    probeProfile: sync.probeProfile,
    setSelectedProfileId: state.setSelectedProfileId,
    setDraftProjectId: state.setDraftProjectId,
    setDraftTurbo: state.setDraftTurbo,
    setCatalogs: state.setCatalogs,
    setSessionOrder: state.setSessionOrder,
    setHistory: state.setHistory,
    setActiveSessionId: state.setActiveSessionId,
    setBusy: state.setBusy,
    setError: state.setError,
    onActivateAcpView,
    onRemoveWorkTab,
  })
  const turnActions = useAcpTurnActions(sessionStore, state.setError)

  usePublishAcpWorkTabs({
    enabled: state.enabled,
    publishAcpGroup: workTabs?.publishAcpGroup,
    sessionStore,
    activeSessionId: state.activeSessionId,
    busy: state.busy,
    selectSession: sessionActions.selectSession,
    closeSession: sessionActions.closeSession,
    openNewDraft: sessionActions.openNewDraft,
  })

  const value = useAssembleAcpContextValue({ state, setEnabled, sync, sessionActions, turnActions })
  return { value, sessionStore }
}

/** 挂载于工作台顶层的 ACP 常驻业务 Provider。 */
export function AcpProvider({ children }: { readonly children: ReactNode }) {
  const { value, sessionStore } = useAcpProviderValue()
  return (
    <AcpSessionStoreContext.Provider value={sessionStore}>
      <AcpContext.Provider value={value}>
        {children}
        <AcpProfileModal />
      </AcpContext.Provider>
    </AcpSessionStoreContext.Provider>
  )
}

/** 读取当前窗口的 ACP 状态与操作入口。 */
export function useAcp(): AcpContextValue {
  const value = useContext(AcpContext)
  if (!value) throw new Error('ACP 组件必须在 AcpProvider 内渲染')
  return value
}

/** 在可能脱离 AcpProvider 的公共组件（如测试夹具）中安全读取 ACP 上下文。 */
export function useOptionalAcp(): AcpContextValue | null {
  return useContext(AcpContext)
}

/** 按需订阅单个活动 ACP 会话的完整时间轴与摘要；隐藏标签页暂停订阅，切回可见时立即同步最新快照。 */
export function useAcpSession(sessionId: string, active = true): AcpLiveSessionState | undefined {
  const sessionStore = useContext(AcpSessionStoreContext)
  if (!sessionStore) throw new Error('ACP 组件必须在 AcpProvider 内渲染')
  const subscribe = useCallback(
    (listener: () => void) =>
      active ? sessionStore.subscribeSession(sessionId, listener) : noopUnsubscribe,
    [active, sessionId, sessionStore],
  )
  const getSnapshot = useCallback(
    () => sessionStore.getSession(sessionId),
    [sessionId, sessionStore],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** 在可能脱离 AcpProvider 的组件（如右侧会话概览）中按需订阅指定活动 ACP 会话。 */
export function useOptionalAcpSession(sessionId: string | null): AcpLiveSessionState | undefined {
  const sessionStore = useContext(AcpSessionStoreContext)
  const subscribe = useCallback(
    (listener: () => void) =>
      sessionStore && sessionId !== null
        ? sessionStore.subscribeSession(sessionId, listener)
        : noopUnsubscribe,
    [sessionId, sessionStore],
  )
  const getSnapshot = useCallback(
    () => (sessionStore && sessionId !== null ? sessionStore.getSession(sessionId) : undefined),
    [sessionId, sessionStore],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** 在可能脱离 AcpProvider 的组件中订阅活动 ACP 会话的轻量元数据（正文流式更新期间不触发重渲染）。 */
export function useOptionalAcpLiveSessionsMeta(): readonly AcpLiveSessionMeta[] {
  const sessionStore = useContext(AcpSessionStoreContext)
  const subscribe = useCallback(
    (listener: () => void) =>
      sessionStore ? sessionStore.subscribeMeta(listener) : noopUnsubscribe,
    [sessionStore],
  )
  const getSnapshot = useCallback(
    () => (sessionStore ? sessionStore.getMetaList() : EMPTY_META_LIST),
    [sessionStore],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
