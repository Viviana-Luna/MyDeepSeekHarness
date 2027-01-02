/**
 * 工作台 Host 生命周期与会话列表基线同步模块：
 * 负责订阅桌面桥事件、卸载释放资源，以及串行拉取并合并 Session、Workspace 与项目列表基线。
 * 运行在 renderer；拥有桌面桥取消订阅列表，卸载时由 disposeStore() 统一释放。
 */

import type { DesktopManagedProject } from '../../../../shared/projects.ts'
import { EMPTY_DESKTOP_QUEUE_SNAPSHOT } from '../../../../shared/session-live.ts'
import {
  parseDesktopWorkspaceListResult,
  type DesktopWorkspaceView,
} from '../../../../shared/workspace-capabilities.ts'
import {
  deriveProjects,
  deriveWorkspaceSpaces,
  parseDesktopProjects,
  sessionsForProject,
  type ProjectSummary,
} from '../../domain/project.ts'
import { persistPinnedSessionIds, reconcilePinnedSessionIds } from '../../domain/session-pins.ts'
import { resolveRestoredSessionTabs } from '../../domain/session-tabs.ts'
import { parseSessionList, type SessionSummary } from '../../domain/session.ts'
import { clearSessionImagePreviewCache } from '../../features/conversation/session-image-cache.ts'
import type { DesktopProjectDescriptor } from '../../platform/contracts.ts'
import {
  isWorkSpaceSelected,
  parseManagedProjectsResult,
  parseWorkWorkspacePath,
  resolveSingleProjectId,
} from './spaces.ts'
import {
  getCommandDirectoryState,
  getCommandExecutionState,
  resetHostCapabilities,
} from './store-engine.ts'
import {
  extractProjectionSeq,
  formatStoreError,
  persistSelectedProjectId,
  readRememberedProjectId,
  reorderItemsByIds,
} from './store-helpers.ts'
import { buildRightLayoutPatch, buildViewTransitionPatch } from './store-layout.ts'
import {
  adoptModelSelectionProjection,
  adoptPermissionProjection,
  adoptPluginProjectionBaseline,
  attachSessionProjections,
  buildSessionControlsPatchForRead,
  listPendingInteractionsFor,
} from './store-projections.ts'
import type {
  WorkspaceCapability,
  WorkspaceMutableState,
  WorkspaceStoreRuntime,
} from './store-types.ts'

/** 先订阅桌面桥全部状态与帧事件，再读取初始配置并触发首轮会话基线加载。 */
export async function initializeStore(runtime: WorkspaceStoreRuntime): Promise<void> {
  const { state, bridge, hooks } = runtime
  if (state.snapshot.initialized) return
  state.disposers.push(
    bridge.host.onStatusChanged(status => {
      if (status.kind !== 'ready') {
        resetHostCapabilities(runtime)
        runtime.commit({
          hostStatus: status,
          sessionModels: null,
          loadingSessionModels: false,
          selectingSessionModel: false,
          sessionModelsError: null,
        })
        return
      }
      const reconnecting = state.snapshot.hostStatus?.kind !== 'ready'
      runtime.commit({ hostStatus: status })
      if (reconnecting && state.snapshot.initialized) void hooks.refreshSessions()
    }),
    bridge.settings.onChanged(settings => {
      if (settings.projectSortMode === 'manual') {
        state.pendingManualSortModeSync = false
        state.confirmedProjectSortMode = null
      }
      runtime.commit({ settings })
    }),
    bridge.settings.onOpenRequested(() => {
      runtime.commit({ settingsOpen: true })
    }),
  )
  if (bridge.host.onSessionFrame !== undefined) {
    state.disposers.push(
      bridge.host.onSessionFrame(frame => {
        hooks.acceptSessionFrame(frame)
      }),
    )
  }
  if (bridge.host.onHostFrame !== undefined) {
    state.disposers.push(
      bridge.host.onHostFrame(frame => {
        hooks.acceptHostFrame(frame)
      }),
    )
  }
  try {
    const [hostStatus, settings] = await Promise.all([bridge.host.status(), bridge.settings.read()])
    runtime.commit({ initialized: true, hostStatus, settings })
    await hooks.refreshSessions()
  } catch (error) {
    runtime.commit({ initialized: true, error: formatStoreError(error) })
  }
}

/** 释放全部桌面桥订阅、动画帧、临时缓存与图片预览内存。 */
export function disposeStore(runtime: WorkspaceStoreRuntime): void {
  const { state } = runtime
  state.openedPlanReviews.clear()
  runtime.commit({ planPreview: null })
  state.sessionsRefreshRequested = false
  state.historyGeneration += 1
  state.sessionsGeneration += 1
  resetHostCapabilities(runtime)
  state.temporaryPanelRestore = null
  state.sessionRightSelectionRevisions.clear()
  state.sessionIslandCollaborations.clear()
  state.lastWorkSessionId = null
  state.lastCodeProjectId = null
  state.lastChatView = state.sessionHomeModeId
  state.autoSwitchedFromWorkToProjectId = null
  state.lastSpaceChatModes.clear()
  state.lastProjectSessionIds.clear()
  state.sessionHistories.clear()
  state.observedSessionCounts.clear()
  state.fileSources.clear()
  state.pagingSessions.clear()
  state.historyErrors.clear()
  state.sessionViews.clear()
  state.sessionModelsRequests.clear()
  state.sessionEffortGenerations.clear()
  state.pendingEffortSelections.clear()
  state.confirmedEffortBaselines.clear()
  state.scopedSnapshots.clear()
  state.conversationScrollPositions.clear()
  clearSessionImagePreviewCache()
  for (const dispose of state.disposers.splice(0)) dispose()
}

function resolveEffectiveManagedProjects(
  state: WorkspaceMutableState,
  managedProjects: readonly DesktopManagedProject[] | null,
  orderSeqAtStart: number,
): readonly DesktopManagedProject[] | null {
  let raw = managedProjects
  if (raw === null && state.managedProjectsSupported && state.snapshot.managedProjects.length > 0) {
    raw = state.snapshot.managedProjects
  }
  const hasPendingManualOrder =
    state.confirmedProjectOrderIds !== null || state.projectOrderRequestSeq !== orderSeqAtStart
  if (raw !== null && hasPendingManualOrder && state.snapshot.projectManualOrder.length > 0) {
    // 刷新期间若有手动调序在途或刚发起，保留本地最新顺序，防止旧刷新倒推界面。
    return reorderItemsByIds(raw, state.snapshot.projectManualOrder)
  }
  return raw
}

function mergeHostSessionOverlays(
  state: WorkspaceMutableState,
  listedSessions: readonly SessionSummary[],
  afterRevision: number,
): SessionSummary[] {
  const sessions = new Map(listedSessions.map(session => [session.sessionId, session]))
  for (const [sessionId, overlay] of state.hostSessionOverlays) {
    if (overlay.revision <= afterRevision) continue
    const current = sessions.get(sessionId) ?? overlay.added
    if (current === undefined) continue
    const running = overlay.detached === true ? false : (overlay.running ?? current.running)
    sessions.set(sessionId, {
      ...current,
      running,
      ...(running ? { blank: false } : {}),
    })
  }
  for (const session of sessions.values()) {
    adoptPluginProjectionBaseline(state, session.sessionId, session.projections)
    const listSeq = extractProjectionSeq(session.projections)
    // 在插件投影合并抬高 asOfSeq 前，按列表自身真实水位吸收模型与权限基线。
    adoptModelSelectionProjection(state, session.sessionId, {
      value: session.projections,
      seq: listSeq,
      fromSummary: true,
      minRevision: afterRevision,
    })
    adoptPermissionProjection(state, session.sessionId, {
      value: session.projections,
      seq: listSeq,
      fromSummary: true,
    })
    const projectedTitle = session.projections?.values?.title
    if (typeof projectedTitle === 'string' && projectedTitle !== '') {
      const current = state.sessionTitleProjections.get(session.sessionId)
      if (current === undefined || listSeq >= current.seq) {
        state.sessionTitleProjections.set(session.sessionId, {
          seq: listSeq,
          title: projectedTitle,
        })
      }
    }
  }
  return [...sessions.values()]
    .map(session => attachSessionProjections(state, session))
    .toSorted((left, right) => right.updatedAt - left.updatedAt)
}

function mergeHostWorkspaceOverlays(
  state: WorkspaceMutableState,
  listedWorkspaces: readonly DesktopWorkspaceView[],
  afterRevision: number,
): DesktopWorkspaceView[] {
  let workspaces = [...listedWorkspaces]
  for (const { revision, frame } of state.workspaceFrames) {
    if (revision <= afterRevision) continue
    if (frame.type === 'host/workspace-changed') {
      const index = workspaces.findIndex(item => item.workspaceId === frame.workspace.workspaceId)
      if (index === -1) workspaces.push(frame.workspace)
      else workspaces[index] = frame.workspace
      continue
    }
    if (frame.type === 'host/workspace-removed') {
      workspaces = workspaces.filter(item => item.workspaceId !== frame.workspaceId)
      continue
    }
    const byId = new Map(workspaces.map(item => [item.workspaceId, item]))
    workspaces = frame.workspaceIds.flatMap(workspaceId => {
      const workspace = byId.get(workspaceId)
      return workspace === undefined ? [] : [workspace]
    })
    for (const workspace of byId.values()) {
      if (!frame.workspaceIds.includes(workspace.workspaceId)) workspaces.push(workspace)
    }
  }
  return workspaces
}

function resolvePostRefreshSelection(
  state: WorkspaceMutableState,
  input: {
    readonly sessions: readonly SessionSummary[]
    readonly focusedSessions: readonly SessionSummary[]
    readonly orphanSessions: readonly SessionSummary[]
    readonly selectedProjectId: string | null
  },
) {
  const snapshot = state.snapshot
  let newSessionProjectId =
    snapshot.newSessionProjectId !== null &&
    snapshot.newSessionProjectId === input.selectedProjectId
      ? snapshot.newSessionProjectId
      : null
  const hadSessionTabsInitialized = state.sessionTabsInitialized

  if (!state.sessionTabsRestored) {
    const restored = resolveRestoredSessionTabs({
      persisted: state.persistedSessionTabs,
      sessions: input.sessions,
      focusedSessions: input.focusedSessions,
      orphanSessions: input.orphanSessions,
      selectedProjectId: input.selectedProjectId,
      currentSelectedSessionId: snapshot.selectedSessionId,
      currentOpenedSessionIds: snapshot.openedSessionIds,
      newSessionProjectId,
      sessionTabsInitialized: hadSessionTabsInitialized,
    })
    state.sessionTabsRestored = true
    state.persistedSessionTabs = null
    newSessionProjectId = restored.newSessionProjectId
    if (
      restored.selectedSessionId !== null ||
      restored.openedSessionIds.length > 0 ||
      newSessionProjectId !== null
    ) {
      state.sessionTabsInitialized = true
    }
    return {
      selectedSessionId: restored.selectedSessionId,
      newSessionProjectId,
      restoredOpenedSessionIds: restored.openedSessionIds,
      hadSessionTabsInitialized,
    }
  }

  const stillInFocused = input.focusedSessions.some(
    session => session.sessionId === snapshot.selectedSessionId,
  )
  const stillOrphan =
    snapshot.selectedSessionId !== null &&
    input.orphanSessions.some(session => session.sessionId === snapshot.selectedSessionId)
  let selectedSessionId: string | null = null
  if (newSessionProjectId === null) {
    if (stillInFocused || stillOrphan) {
      selectedSessionId = snapshot.selectedSessionId
    } else if (snapshot.selectedSessionId !== null || !hadSessionTabsInitialized) {
      selectedSessionId = input.focusedSessions[0]?.sessionId ?? null
    }
  }
  return {
    selectedSessionId,
    newSessionProjectId,
    restoredOpenedSessionIds: undefined,
    hadSessionTabsInitialized,
  }
}

async function fetchSessionBaselines(runtime: WorkspaceStoreRuntime) {
  const { bridge } = runtime
  const [sessionValue, workspaceBaseline, workInfo, managedProjects] = await Promise.all([
    bridge.host.call('listSessions', {}),
    bridge.host
      .call('listWorkspaces', {})
      .then(value => ({
        kind: 'available' as const,
        value: parseDesktopWorkspaceListResult(value),
      }))
      .catch(() => ({ kind: 'legacy' as const })),
    bridge.host.call('mydshWork.info', {}).catch(() => null),
    bridge.host
      .call('listManagedProjects', {})
      .then(parseManagedProjectsResult)
      .catch(() => null),
  ])
  return { sessionValue, workspaceBaseline, workInfo, managedProjects }
}

function deriveSpacesFromBaselines(
  state: WorkspaceMutableState,
  input: {
    readonly workspaceAvailable: boolean
    readonly sessions: readonly SessionSummary[]
    readonly workspaces: readonly DesktopWorkspaceView[]
    readonly effectiveManagedProjects: readonly DesktopManagedProject[] | null
    readonly registered: readonly DesktopProjectDescriptor[]
    readonly workWorkspacePath: string | null
  },
) {
  if (input.workspaceAvailable) {
    return deriveWorkspaceSpaces({
      sessions: input.sessions,
      workspaces: input.workspaces,
      ...(input.effectiveManagedProjects === null
        ? {}
        : { managedProjects: input.effectiveManagedProjects }),
      activePathsByProject: state.snapshot.activePathsByProject,
      registeredProjects: input.registered,
      workWorkspacePath: input.workWorkspacePath,
    })
  }
  return {
    projects: deriveProjects(input.sessions, input.registered, input.workWorkspacePath),
    workProject: deriveWorkspaceSpaces({
      sessions: input.sessions,
      workspaces: [],
      registeredProjects: input.registered,
      workWorkspacePath: input.workWorkspacePath,
    }).workProject,
    orphanSessions: input.sessions.filter(session => session.cwd === undefined),
  }
}

interface RefreshedBaselineBundle {
  readonly sessions: readonly SessionSummary[]
  readonly archivedSessions: readonly SessionSummary[]
  readonly archiveIds: readonly string[]
  readonly archiveCapability: 'available' | 'unavailable'
  readonly workspaces: readonly DesktopWorkspaceView[]
  readonly workspaceCapability: WorkspaceCapability
  readonly effectiveManaged: readonly DesktopManagedProject[] | null
  readonly projects: readonly ProjectSummary[]
  readonly workProject: ProjectSummary | null
  readonly orphanSessions: readonly SessionSummary[]
  readonly workWorkspacePath: string | null
  readonly pinnedSessionIds: readonly string[]
}

function buildRefreshedBundle(
  runtime: WorkspaceStoreRuntime,
  fetched: Awaited<ReturnType<typeof fetchSessionBaselines>>,
  registered: readonly DesktopProjectDescriptor[],
  meta: { readonly baselineRevision: number; readonly orderSeqAtStart: number },
): RefreshedBaselineBundle {
  const { state, storage } = runtime
  const archiveFrame = state.latestArchivedSessionsFrame
  const useNewerArchiveFrame =
    archiveFrame !== null && archiveFrame.revision > meta.baselineRevision
  let archiveIds: readonly string[] = state.snapshot.archivedSessionIds
  if (useNewerArchiveFrame) archiveIds = archiveFrame.archivedSessionIds
  else if (fetched.workspaceBaseline.kind === 'available') {
    archiveIds = fetched.workspaceBaseline.value.archivedSessionIds
  }
  const archivedSet = new Set(archiveIds)
  const allSessions = mergeHostSessionOverlays(
    state,
    parseSessionList(fetched.sessionValue).items,
    meta.baselineRevision,
  )
  const sessions = allSessions.filter(session => !archivedSet.has(session.sessionId))
  const archivedSessions = allSessions.filter(session => archivedSet.has(session.sessionId))
  const workspaces =
    fetched.workspaceBaseline.kind === 'available'
      ? mergeHostWorkspaceOverlays(
          state,
          fetched.workspaceBaseline.value.items,
          meta.baselineRevision,
        )
      : []
  const pinnedSessionIds = reconcilePinnedSessionIds(
    state.snapshot.pinnedSessionIds,
    sessions.map(session => session.sessionId),
  )
  if (pinnedSessionIds.length !== state.snapshot.pinnedSessionIds.length) {
    persistPinnedSessionIds(storage, pinnedSessionIds)
  }
  const workWorkspacePath =
    parseWorkWorkspacePath(fetched.workInfo) ?? state.snapshot.workWorkspacePath
  if (fetched.managedProjects !== null) state.managedProjectsSupported = true
  const effectiveManaged = resolveEffectiveManagedProjects(
    state,
    fetched.managedProjects,
    meta.orderSeqAtStart,
  )
  const derived = deriveSpacesFromBaselines(state, {
    workspaceAvailable: fetched.workspaceBaseline.kind === 'available',
    sessions,
    workspaces,
    effectiveManagedProjects: effectiveManaged,
    registered,
    workWorkspacePath,
  })
  return {
    sessions,
    archivedSessions,
    archiveIds,
    archiveCapability:
      useNewerArchiveFrame || fetched.workspaceBaseline.kind === 'available'
        ? 'available'
        : 'unavailable',
    workspaces,
    workspaceCapability: fetched.workspaceBaseline.kind,
    effectiveManaged,
    projects: [...derived.projects],
    workProject: derived.workProject,
    orphanSessions: derived.orphanSessions,
    workWorkspacePath,
    pinnedSessionIds,
  }
}

async function hydrateAfterRefresh(
  runtime: WorkspaceStoreRuntime,
  sessions: readonly SessionSummary[],
  selectedId: string | null,
  sessionChanged: boolean,
): Promise<void> {
  const { state, hooks } = runtime
  if (selectedId !== null) {
    const target = sessions.find(item => item.sessionId === selectedId)
    if (target !== undefined) {
      void hooks.loadSessionCommandDirectory(target.sessionId)
      if (sessionChanged || state.snapshot.history === null) await hooks.loadSession(target)
    }
    return
  }
  runtime.commit({
    history: null,
    liveEvents: [],
    sessionModels: null,
    sessionPermission: null,
    loadingSessionModels: false,
    selectingSessionModel: false,
    switchingPermissionPreset: false,
    sessionModelsError: null,
    sessionQueue: EMPTY_DESKTOP_QUEUE_SNAPSHOT,
    pendingInteractions: [],
    loadingHistory: false,
    loadingOlderHistory: false,
    historyHasMore: false,
  })
}

async function commitAndHydrateRefresh(
  runtime: WorkspaceStoreRuntime,
  bundle: RefreshedBaselineBundle,
): Promise<void> {
  const { state, storage } = runtime
  const remembered = state.projectSelectionRestored ? null : readRememberedProjectId(storage)
  const selectedProjectId = resolveSingleProjectId({
    projects: bundle.projects,
    currentProjectId: state.snapshot.selectedProjectId,
    rememberedProjectId: remembered,
    restored: state.projectSelectionRestored,
  })
  state.projectSelectionRestored = true
  const inWorkMode = isWorkSpaceSelected(selectedProjectId)
  if (!inWorkMode && selectedProjectId !== null) state.lastCodeProjectId = selectedProjectId
  const project = inWorkMode
    ? (bundle.workProject ?? undefined)
    : (bundle.projects.find(item => item.id === selectedProjectId) ?? undefined)
  const focusedSessions = sessionsForProject(bundle.sessions, project)
  const selection = resolvePostRefreshSelection(state, {
    sessions: bundle.sessions,
    focusedSessions,
    orphanSessions: bundle.orphanSessions,
    selectedProjectId,
  })

  const selectedId = selection.selectedSessionId
  const sessionChanged = selectedId !== state.snapshot.selectedSessionId
  const targetHomeMode = state.sessionHomeModeId
  const preserveCurrentView =
    selection.hadSessionTabsInitialized &&
    state.snapshot.activeView !== targetHomeMode &&
    state.snapshot.activeView !== 'trajectory'

  runtime.commit({
    sessions: bundle.sessions,
    projects: bundle.projects,
    managedProjects: bundle.effectiveManaged ?? [],
    workWorkspacePath: bundle.workWorkspacePath,
    workProject: bundle.workProject,
    orphanSessions: bundle.orphanSessions,
    workspaces: bundle.workspaces,
    workspaceCapability: bundle.workspaceCapability,
    pinnedSessionIds: bundle.pinnedSessionIds,
    archivedSessionIds: [...bundle.archiveIds],
    archivedSessions: bundle.archivedSessions,
    sessionArchiveCapability: bundle.archiveCapability,
    selectedProjectId,
    selectedSessionId: selectedId,
    ...(selection.restoredOpenedSessionIds === undefined
      ? {}
      : { openedSessionIds: selection.restoredOpenedSessionIds }),
    newSessionProjectId: selection.newSessionProjectId,
    newSessionDraft: selection.newSessionProjectId === null ? '' : state.snapshot.newSessionDraft,
    sendingMessage: selectedId !== null && state.promptSubmittingSessionIds.has(selectedId),
    sessionCommandDirectory: getCommandDirectoryState(state, selectedId),
    sessionCommandExecution: getCommandExecutionState(state, selectedId),
    ...buildSessionControlsPatchForRead(state, selectedId, sessionChanged),
    sessionQueue:
      selectedId === null
        ? EMPTY_DESKTOP_QUEUE_SNAPSHOT
        : (state.sessionQueues.get(selectedId) ?? EMPTY_DESKTOP_QUEUE_SNAPSHOT),
    pendingInteractions: listPendingInteractionsFor(state, selectedId),
    loadingSessions: false,
    ...(sessionChanged
      ? {
          ...(preserveCurrentView ? {} : buildViewTransitionPatch(state, targetHomeMode)),
          ...buildRightLayoutPatch(state, selectedId),
        }
      : {}),
  })
  persistSelectedProjectId(storage, selectedProjectId)
  await hydrateAfterRefresh(runtime, bundle.sessions, selectedId, sessionChanged)
}

async function readSessionsOnce(runtime: WorkspaceStoreRuntime): Promise<void> {
  const { state, bridge } = runtime
  const generation = ++state.sessionsGeneration
  const baselineRevision = state.hostFrameRevision
  const orderSeqAtStart = state.projectOrderRequestSeq
  runtime.commit({ loadingSessions: true, error: null })
  try {
    const fetched = await fetchSessionBaselines(runtime)
    if (generation !== state.sessionsGeneration) return
    // 主进程在 listSessions 完成后才更新受信任项目注册表，因此必须随后读取。
    const registered =
      bridge.projects === undefined
        ? []
        : parseDesktopProjects(await bridge.projects.list().catch(() => []))
    if (generation !== state.sessionsGeneration) return
    const bundle = buildRefreshedBundle(runtime, fetched, registered, {
      baselineRevision,
      orderSeqAtStart,
    })
    await commitAndHydrateRefresh(runtime, bundle)
  } catch (error) {
    if (generation !== state.sessionsGeneration) return
    runtime.commit({ loadingSessions: false, error: formatStoreError(error) })
  }
}

/**
 * 串行合批刷新会话与工作区基线；同一时间最多执行一次读取，期间新请求合并至末尾复读一次。
 */
export function refreshSessions(runtime: WorkspaceStoreRuntime): Promise<void> {
  const { state } = runtime
  state.sessionsRefreshRequested = true
  if (state.sessionsRefresh !== undefined) return state.sessionsRefresh

  const drain = async (): Promise<void> => {
    if (!state.sessionsRefreshRequested) return
    state.sessionsRefreshRequested = false
    await readSessionsOnce(runtime)
    if (state.sessionsRefreshRequested) await drain()
  }
  const refresh = Promise.resolve()
    .then(drain)
    .finally(() => {
      if (state.sessionsRefresh === refresh) state.sessionsRefresh = undefined
    })
  state.sessionsRefresh = refresh
  return refresh
}
