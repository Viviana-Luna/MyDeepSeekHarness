/**
 * 工作台 Store 状态核心引擎：负责快照发布与动画帧合批通知、标签列表与缓存对账、
 * 后台会话分屏派生快照、Host 断连重置以及单会话瞬态资源清理。
 * 运行在 renderer；拥有 `notificationFrame` 动画帧句柄，由快照发布与 dispose() 统一取消。
 */

import { EMPTY_DESKTOP_QUEUE_SNAPSHOT } from '../../../../shared/session-live.ts'
import { isWorkProject, WORK_PROJECT_ID } from '../../domain/project.ts'
import {
  permissionSelectionFrom,
  sessionModelsWithSelection,
} from '../../domain/session-controls.ts'
import { persistSessionTabsRaw, serializePersistedSessionTabs } from '../../domain/session-tabs.ts'
import { clearSessionImagePreviewCache } from '../../features/conversation/session-image-cache.ts'
import { findSessionOwnerSpace } from './spaces.ts'
import {
  buildPendingInteractionsBySession,
  clearPendingEffortState,
  listPendingInteractionsFor,
} from './store-projections.ts'
import {
  EMPTY_COMMAND_DIRECTORY_STATE,
  type SessionCommandDirectoryState,
  type SessionCommandExecutionState,
  type WorkspaceMutableState,
  type WorkspaceSnapshot,
  type WorkspaceStoreRuntime,
} from './store-types.ts'

function saveOutgoingSessionView(state: WorkspaceMutableState, previous: WorkspaceSnapshot): void {
  if (previous.selectedSessionId === null) return
  state.sessionViews.set(previous.selectedSessionId, {
    activeView: previous.activeView,
    sessionModels: previous.sessionModels,
    sessionModelsError: previous.sessionModelsError,
    loadingSessionModels: previous.loadingSessionModels,
    selectingSessionModel: previous.selectingSessionModel,
    switchingPermissionPreset: previous.switchingPermissionPreset,
  })
}

function hydrateIncomingSessionHistory(
  state: WorkspaceMutableState,
  previous: WorkspaceSnapshot,
  next: WorkspaceSnapshot,
): void {
  if (next.selectedSessionId === previous.selectedSessionId) return
  const cached =
    next.selectedSessionId === null ? undefined : state.sessionHistories.get(next.selectedSessionId)
  Object.assign(next, cached ?? { history: null, liveEvents: [], historyHasMore: false })
  next.loadingHistory = next.selectedSessionId !== null && cached === undefined
  next.loadingOlderHistory = false
  next.historyError = null
}

function pruneRemovedSessionMemories(
  state: WorkspaceMutableState,
  validSessionIds: ReadonlySet<string>,
): void {
  if (state.lastWorkSessionId !== null && !validSessionIds.has(state.lastWorkSessionId)) {
    state.lastWorkSessionId = null
  }
  for (const [projectId, rememberedId] of state.lastProjectSessionIds) {
    if (!validSessionIds.has(rememberedId)) state.lastProjectSessionIds.delete(projectId)
  }
  for (const sessionId of state.sessionRightSelections.keys()) {
    if (!validSessionIds.has(sessionId)) state.sessionRightSelections.delete(sessionId)
  }
  for (const sessionId of state.sessionRightSelectionRevisions.keys()) {
    if (!validSessionIds.has(sessionId)) state.sessionRightSelectionRevisions.delete(sessionId)
  }
  for (const sessionId of state.sessionIslandCollaborations.keys()) {
    if (!validSessionIds.has(sessionId)) state.sessionIslandCollaborations.delete(sessionId)
  }
}

function reconcileOpenedSessionIds(
  state: WorkspaceMutableState,
  previous: WorkspaceSnapshot,
  next: WorkspaceSnapshot,
  patch: Partial<WorkspaceSnapshot>,
): readonly string[] {
  const needsReconcile =
    patch.sessions !== undefined ||
    patch.openedSessionIds !== undefined ||
    next.selectedSessionId !== previous.selectedSessionId
  if (!needsReconcile) return previous.openedSessionIds

  const validSessionIds = new Set(next.sessions.map(session => session.sessionId))
  const reconciled = (patch.openedSessionIds ?? previous.openedSessionIds).filter(sessionId =>
    validSessionIds.has(sessionId),
  )
  if (
    next.selectedSessionId !== null &&
    next.selectedSessionId !== previous.selectedSessionId &&
    validSessionIds.has(next.selectedSessionId)
  ) {
    state.sessionTabsInitialized = true
    if (!reconciled.includes(next.selectedSessionId)) {
      reconciled.push(next.selectedSessionId)
    }
  }
  if (patch.sessions !== undefined) {
    pruneRemovedSessionMemories(state, validSessionIds)
  }
  const unchanged =
    reconciled.length === previous.openedSessionIds.length &&
    reconciled.every((sessionId, index) => sessionId === previous.openedSessionIds[index])
  return unchanged ? previous.openedSessionIds : reconciled
}

function pruneClosedSessionCaches(
  state: WorkspaceMutableState,
  openedSet: ReadonlySet<string>,
): void {
  for (const id of state.sessionHistories.keys()) {
    if (openedSet.has(id) || state.observedSessionCounts.has(id)) continue
    state.sessionHistories.delete(id)
    state.sessionViews.delete(id)
    state.sessionModelsRequests.delete(id)
    clearPendingEffortState(state, id)
    state.scopedSnapshots.delete(id)
    state.conversationScrollPositions.delete(id)
  }
  for (const id of state.sessionViews.keys()) {
    if (openedSet.has(id) || state.observedSessionCounts.has(id)) continue
    state.sessionViews.delete(id)
    state.sessionModelsRequests.delete(id)
    clearPendingEffortState(state, id)
    state.scopedSnapshots.delete(id)
  }
}

function notifySubscribers(state: WorkspaceMutableState, streaming: boolean): void {
  // 流式分片逐帧合并广播，用户交互与最终结算消息立即同步通知。
  if (streaming && typeof requestAnimationFrame === 'function') {
    state.notificationFrame ??= requestAnimationFrame(() => {
      state.notificationFrame = undefined
      for (const listener of state.listeners) listener()
    })
    return
  }
  if (state.notificationFrame !== undefined) {
    cancelAnimationFrame(state.notificationFrame)
  }
  state.notificationFrame = undefined
  for (const listener of state.listeners) listener()
}

/** 统一合并快照补丁、同步会话标签与缓存清理，并按流式策略通知所有订阅者。 */
export function publishSnapshot(
  runtime: WorkspaceStoreRuntime,
  patch: Partial<WorkspaceSnapshot>,
  streaming = false,
): void {
  const { state, storage } = runtime
  const previous = state.snapshot
  saveOutgoingSessionView(state, previous)

  const next: WorkspaceSnapshot = {
    ...previous,
    ...patch,
    lastCodeProjectId: state.lastCodeProjectId,
  }
  hydrateIncomingSessionHistory(state, previous, next)

  const openedSessionIds = reconcileOpenedSessionIds(state, previous, next, patch)
  const needsOpenedSet =
    openedSessionIds !== previous.openedSessionIds ||
    next.unreadSessionIds.length > 0 ||
    next.selectedSessionId !== previous.selectedSessionId
  const openedSet = needsOpenedSet ? new Set(openedSessionIds) : null
  const unreadSessionIds =
    next.unreadSessionIds.length === 0
      ? next.unreadSessionIds
      : next.unreadSessionIds.filter(
          id => (openedSet?.has(id) ?? false) && id !== next.selectedSessionId,
        )

  state.snapshot = { ...next, openedSessionIds, unreadSessionIds }
  if (next.selectedSessionId !== null && next.history !== null && !next.loadingHistory) {
    state.sessionHistories.set(next.selectedSessionId, {
      history: next.history,
      liveEvents: next.liveEvents,
      historyHasMore: next.historyHasMore,
    })
  }
  if (openedSessionIds !== previous.openedSessionIds && openedSet !== null) {
    pruneClosedSessionCaches(state, openedSet)
  }

  // 仅在首轮恢复完成后、非流式路径且标签/选中/会话列表发生变化时尝试写回存储。
  const tabsMayHaveChanged =
    openedSessionIds !== previous.openedSessionIds ||
    next.selectedSessionId !== previous.selectedSessionId ||
    patch.sessions !== undefined
  if (state.sessionTabsRestored && !streaming && tabsMayHaveChanged) {
    const serialized = serializePersistedSessionTabs({
      openedSessionIds,
      selectedSessionId: next.selectedSessionId,
      sessions: next.sessions,
    })
    state.lastPersistedSessionTabsRaw = persistSessionTabsRaw(
      storage,
      serialized,
      state.lastPersistedSessionTabsRaw,
    )
  }

  notifySubscribers(state, streaming)
}

/** 读取指定会话的斜杠命令与 Skill 目录缓存状态。 */
export function getCommandDirectoryState(
  state: WorkspaceMutableState,
  sessionId: string | null,
): SessionCommandDirectoryState {
  if (sessionId === null) return EMPTY_COMMAND_DIRECTORY_STATE
  return state.commandDirectories.get(sessionId) ?? EMPTY_COMMAND_DIRECTORY_STATE
}

/** 读取指定会话当前主动提交的斜杠命令执行状态。 */
export function getCommandExecutionState(
  state: WorkspaceMutableState,
  sessionId: string | null,
): SessionCommandExecutionState | null {
  if (sessionId === null) return null
  return state.commandExecutions.get(sessionId) ?? null
}

/** 写入单会话斜杠命令目录状态；若为当前焦点会话则同步广播快照。 */
export function setCommandDirectoryState(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  directoryState: SessionCommandDirectoryState,
): void {
  runtime.state.commandDirectories.set(sessionId, directoryState)
  if (runtime.getSnapshot().selectedSessionId === sessionId) {
    runtime.commit({ sessionCommandDirectory: directoryState })
  }
}

/** 写入或清空单会话斜杠命令执行状态；若为当前焦点会话则同步广播快照。 */
export function setCommandExecutionState(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  executionState: SessionCommandExecutionState | null,
): void {
  if (executionState === null) runtime.state.commandExecutions.delete(sessionId)
  else runtime.state.commandExecutions.set(sessionId, executionState)
  if (runtime.getSnapshot().selectedSessionId === sessionId) {
    runtime.commit({ sessionCommandExecution: executionState })
  }
}

/** 令单个会话的斜杠命令目录失效并推进其请求代次，保留旧数据标记为 stale。 */
export function invalidateCommandDirectory(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
): void {
  const { state } = runtime
  state.commandDirectoryRequests.delete(sessionId)
  state.commandDirectoryGenerations.set(sessionId, ++state.nextCommandDirectoryGeneration)
  const current = state.commandDirectories.get(sessionId)
  const next: SessionCommandDirectoryState =
    current?.value === null || current === undefined
      ? EMPTY_COMMAND_DIRECTORY_STATE
      : {
          status: 'stale',
          value: current.value,
          error: null,
          commandError: current.commandError,
          skillError: current.skillError,
        }
  setCommandDirectoryState(runtime, sessionId, next)
}

/** 令全部已知会话的斜杠命令目录失效，用于命令集合变更或核心重连。 */
export function invalidateAllCommandDirectories(runtime: WorkspaceStoreRuntime): void {
  const { state } = runtime
  const sessionIds = new Set([
    ...state.commandDirectories.keys(),
    ...state.commandDirectoryGenerations.keys(),
  ])
  for (const sessionId of sessionIds) {
    invalidateCommandDirectory(runtime, sessionId)
  }
  const selectedId = state.snapshot.selectedSessionId
  if (selectedId !== null && !state.commandDirectories.has(selectedId)) {
    runtime.commit({ sessionCommandDirectory: EMPTY_COMMAND_DIRECTORY_STATE })
  }
}

/** 生成增删某会话等待首响应标记后的新数组。 */
export function buildAwaitingResponseIds(
  snapshot: WorkspaceSnapshot,
  sessionId: string,
  awaiting: boolean,
): string[] {
  const ids = new Set(snapshot.awaitingResponseSessionIds)
  if (awaiting) ids.add(sessionId)
  else ids.delete(sessionId)
  return [...ids]
}

/** 更新某会话的 prompt 正在提交标记，并同步焦点会话的 `sendingMessage` 状态。 */
export function setPromptSubmitting(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  submitting: boolean,
): void {
  const { state } = runtime
  if (submitting) state.promptSubmittingSessionIds.add(sessionId)
  else state.promptSubmittingSessionIds.delete(sessionId)
  const selectedId = state.snapshot.selectedSessionId
  runtime.commit({
    sendingMessage: selectedId !== null && state.promptSubmittingSessionIds.has(selectedId),
  })
}

/** 仅当指定会话处于当前焦点时写入全局错误文案，避免后台会话污染当前输入框错误条。 */
export function setSessionScopedError(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  message: string,
): void {
  if (runtime.getSnapshot().selectedSessionId === sessionId) {
    runtime.commit({ error: message })
  }
}

/**
 * 为分屏或后台标签派生单会话隔离快照；命中当前焦点会话时直接返回主快照。
 * 按主快照引用做单层缓存，保证同帧内多次读取保持引用稳定。
 */
export function buildScopedSessionSnapshot(
  state: WorkspaceMutableState,
  sessionId: string,
): WorkspaceSnapshot {
  const root = state.snapshot
  if (sessionId === root.selectedSessionId) return root
  const cached = state.scopedSnapshots.get(sessionId)
  if (cached?.root === root) return cached.value

  const prior = state.sessionViews.get(sessionId)
  const controls = state.sessionControlProjections.get(sessionId)
  const history = state.sessionHistories.get(sessionId)
  const session = root.sessions.find(item => item.sessionId === sessionId)
  const owner =
    session === undefined
      ? undefined
      : findSessionOwnerSpace({
          session,
          projects: root.projects,
          workProject: root.workProject,
          sessions: root.sessions,
        })
  const selectedProjectId = isWorkProject(owner)
    ? WORK_PROJECT_ID
    : (owner?.id ?? root.selectedProjectId)
  const effectiveModel = state.pendingEffortSelections.get(sessionId) ?? controls?.model ?? null
  const sessionModels = prior?.sessionModels
    ? sessionModelsWithSelection(prior.sessionModels, effectiveModel)
    : null

  const value: WorkspaceSnapshot = {
    ...root,
    selectedSessionId: sessionId,
    selectedProjectId,
    activeView: 'conversation',
    history: history?.history ?? null,
    liveEvents: history?.liveEvents ?? [],
    historyHasMore: history?.historyHasMore ?? false,
    loadingHistory: history === undefined,
    loadingOlderHistory: state.pagingSessions.has(sessionId),
    historyError: state.historyErrors.get(sessionId) ?? null,
    sessionModels,
    sessionModelsError: prior?.sessionModelsError ?? null,
    sessionPermission: permissionSelectionFrom(
      controls?.permission ?? null,
      root.permissionCatalog,
    ),
    sendingMessage: state.promptSubmittingSessionIds.has(sessionId),
    loadingSessionModels: prior?.loadingSessionModels ?? false,
    selectingSessionModel: prior?.selectingSessionModel ?? false,
    switchingPermissionPreset: prior?.switchingPermissionPreset ?? false,
    sessionCommandDirectory: getCommandDirectoryState(state, sessionId),
    sessionCommandExecution: getCommandExecutionState(state, sessionId),
    sessionQueue: state.sessionQueues.get(sessionId) ?? EMPTY_DESKTOP_QUEUE_SNAPSHOT,
    pendingInteractions: listPendingInteractionsFor(state, sessionId),
    newSessionProjectId: null,
    newSessionDraft: '',
  }
  state.scopedSnapshots.set(sessionId, { root, value })
  return value
}

/** 清空指定会话的瞬态缓存、草稿与附件，并返回同步清理快照所需的补丁。 */
export function deleteSessionTransientState(
  state: WorkspaceMutableState,
  sessionId: string,
): Partial<WorkspaceSnapshot> {
  state.sessionControlProjections.delete(sessionId)
  clearPendingEffortState(state, sessionId)
  state.sessionRightSelections.delete(sessionId)
  state.sessionRightSelectionRevisions.delete(sessionId)
  state.sessionIslandCollaborations.delete(sessionId)
  state.sessionQueues.delete(sessionId)
  state.sessionInteractions.delete(sessionId)
  state.commandDirectories.delete(sessionId)
  state.commandDirectoryRequests.delete(sessionId)
  state.commandDirectoryGenerations.delete(sessionId)
  state.commandExecutions.delete(sessionId)
  state.commandExecutionGenerations.delete(sessionId)
  state.promptSubmissionGenerations.delete(sessionId)
  state.promptSubmittingSessionIds.delete(sessionId)
  state.pendingPromptTurns.delete(sessionId)

  const snapshot = state.snapshot
  const sessionDrafts = { ...snapshot.sessionDrafts }
  delete sessionDrafts[sessionId]
  const sessionAttachments = { ...snapshot.sessionAttachments }
  delete sessionAttachments[sessionId]
  const sessionFiles = { ...snapshot.sessionFiles }
  for (const file of sessionFiles[sessionId] ?? []) state.fileSources.delete(file.id)
  delete sessionFiles[sessionId]
  const sessionFolders = { ...snapshot.sessionFolders }
  delete sessionFolders[sessionId]
  const optimisticUserMessages = { ...snapshot.optimisticUserMessages }
  delete optimisticUserMessages[sessionId]
  clearSessionImagePreviewCache(sessionId)

  const selected = snapshot.selectedSessionId === sessionId
  const selectedId = snapshot.selectedSessionId
  return {
    sessionFiles,
    sessionFolders,
    sessionDrafts,
    sessionAttachments,
    optimisticUserMessages,
    sendingMessage: selectedId !== null && state.promptSubmittingSessionIds.has(selectedId),
    awaitingResponseSessionIds: buildAwaitingResponseIds(snapshot, sessionId, false),
    archivingSessionIds: snapshot.archivingSessionIds.filter(id => id !== sessionId),
    pendingInteractionsBySession: buildPendingInteractionsBySession(state),
    ...(selected
      ? {
          sessionQueue: EMPTY_DESKTOP_QUEUE_SNAPSHOT,
          pendingInteractions: [],
          sessionCommandDirectory: EMPTY_COMMAND_DIRECTORY_STATE,
          sessionCommandExecution: null,
        }
      : {}),
  }
}

function resetHostGenerationsAndCaches(state: WorkspaceMutableState): void {
  state.hostGeneration += 1
  state.sessionsGeneration += 1
  state.projectOrderRequestSeq += 1
  state.confirmedProjectOrderIds = null
  state.projectOrderWriteTail = Promise.resolve()
  state.sessionControlProjections.clear()
  state.sessionModelsRequests.clear()
  state.sessionEffortGenerations.clear()
  state.pendingEffortSelections.clear()
  state.confirmedEffortBaselines.clear()
  for (const [id, view] of state.sessionViews) {
    state.sessionViews.set(id, {
      ...view,
      sessionModels: null,
      sessionModelsError: null,
      loadingSessionModels: false,
      selectingSessionModel: false,
      switchingPermissionPreset: false,
    })
  }
  state.permissionCatalogGeneration += 1
  state.latestArchivedSessionsFrame = null
  state.workspaceFrames.length = 0
  state.sessionQueues.clear()
  state.sessionInteractions.clear()
  state.sessionTitleProjections.clear()
  state.pluginProjections.clear()
}

/**
 * 在运行核心断连、流重置或销毁时重置全部核心相关能力与在途请求代次，
 * 保留本地草稿与会话标题防闪烁，并将已上传文件标记为需重试上传。
 */
export function resetHostCapabilities(runtime: WorkspaceStoreRuntime): void {
  const { state } = runtime
  resetHostGenerationsAndCaches(state)
  invalidateAllCommandDirectories(runtime)

  const executionSessionIds = new Set([
    ...state.commandExecutions.keys(),
    ...state.commandExecutionGenerations.keys(),
  ])
  for (const sessionId of executionSessionIds) {
    state.commandExecutionGenerations.set(sessionId, ++state.nextCommandExecutionGeneration)
    setCommandExecutionState(runtime, sessionId, null)
  }

  const promptSessionIds = new Set([
    ...state.promptSubmittingSessionIds,
    ...state.promptSubmissionGenerations.keys(),
  ])
  for (const sessionId of promptSessionIds) {
    state.promptSubmissionGenerations.set(sessionId, ++state.nextPromptSubmissionGeneration)
  }
  state.promptSubmittingSessionIds.clear()
  state.pendingPromptTurns.clear()

  const snapshot = state.snapshot
  const sanitizedSessions = []
  for (const session of snapshot.sessions) {
    const title = session.projections?.values?.title
    sanitizedSessions.push({
      ...session,
      projections: {
        ...session.projections,
        // 重连清理控制投影时仅保留标题防侧栏闪烁，不残留旧模型或权限副本。
        values: typeof title === 'string' && title !== '' ? { title } : {},
        omitted: 0,
      },
    })
  }
  runtime.commit({
    sessionFiles: Object.fromEntries(
      Object.entries(snapshot.sessionFiles).map(([id, files]) => [
        id,
        files.map(file => ({
          ...file,
          status: 'error' as const,
          error: '运行核心已重连，请重试上传附件',
        })),
      ]),
    ),
    sendingMessage: false,
    sessions: sanitizedSessions,
    awaitingResponseSessionIds: [],
    sessionQueue: EMPTY_DESKTOP_QUEUE_SNAPSHOT,
    pendingInteractions: [],
    pendingInteractionsBySession: {},
    sessionPermission: null,
    permissionCatalog: null,
    loadingPermissionCatalog: false,
    permissionCatalogError: null,
    switchingPermissionPreset: false,
    sessionModels: null,
    sessionModelsError: null,
    loadingSessionModels: false,
    selectingSessionModel: false,
    queueUpdatingIds: [],
    loadingSessions: false,
    workspaces: [],
    managedProjects: [],
    workspaceCapability: 'checking',
    archivedSessionIds: [],
    archivedSessions: [],
    archivingSessionIds: [],
    sessionArchiveCapability: 'checking',
  })
}
