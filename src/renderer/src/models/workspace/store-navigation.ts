/**
 * 工作台空间与会话选择控制器：负责工作空间、代码项目与原生会话的选择定位、
 * Work 空间入口、置顶偏好、ACP 所属项目对齐以及活跃时间记录。
 * 运行在 renderer；仅通过受控运行时读写本地存储与触发加载，不持有持久连接。
 */

import { EMPTY_DESKTOP_QUEUE_SNAPSHOT } from '../../../../shared/session-live.ts'
import {
  WORK_PROJECT_ID,
  normalizeProjectPath,
  projectContainsPath,
  sessionsForProject,
  type ProjectSummary,
} from '../../domain/project.ts'
import {
  persistProjectActivityTimestamps,
  recordProjectActivityTimestamp,
} from '../../domain/project-order.ts'
import { persistPinnedSessionIds, togglePinnedSessionId } from '../../domain/session-pins.ts'
import type { SessionSummary } from '../../domain/session.ts'
import {
  applyActivePathToProjects,
  findSessionOwnerSpace,
  findWorkspaceSpace,
  isWorkSpaceSelected,
  persistActiveProjectPaths,
  spaceSelectionTarget,
} from './spaces.ts'
import { getCommandDirectoryState, getCommandExecutionState } from './store-engine.ts'
import { persistSelectedProjectId } from './store-helpers.ts'
import { buildRightLayoutPatch, buildViewTransitionPatch, isChatView } from './store-layout.ts'
import { listPendingInteractionsFor, resolveCurrentPermission } from './store-projections.ts'
import type {
  WorkspaceMutableState,
  WorkspaceSnapshot,
  WorkspaceStoreRuntime,
} from './store-types.ts'
import type { WorkspaceView } from './view.ts'

/** 返回当前筛选命中的代码项目摘要（不含 Work 空间）。 */
export function getFocusedProject(snapshot: WorkspaceSnapshot): ProjectSummary | undefined {
  if (snapshot.selectedProjectId === null) return undefined
  return snapshot.projects.find(item => item.id === snapshot.selectedProjectId)
}

/** 返回当前生效的工作空间摘要（依次回退：Work 空间、聚焦代码项目、ACP 所属项目、新建草稿项目）。 */
export function getSelectedProject(snapshot: WorkspaceSnapshot): ProjectSummary | undefined {
  if (isWorkSpaceSelected(snapshot.selectedProjectId)) {
    return snapshot.workProject ?? undefined
  }
  const focused = getFocusedProject(snapshot)
  if (focused !== undefined) return focused
  if (snapshot.activeView === 'acp' && snapshot.activeAcpProjectId !== null) {
    const acpOwner = snapshot.projects.find(project => project.id === snapshot.activeAcpProjectId)
    if (acpOwner !== undefined) return acpOwner
  }
  if (snapshot.newSessionProjectId === WORK_PROJECT_ID) {
    return snapshot.workProject ?? undefined
  }
  if (snapshot.newSessionProjectId !== null) {
    return snapshot.projects.find(project => project.id === snapshot.newSessionProjectId)
  }
  return undefined
}

/** 返回当前选中的原生会话摘要。 */
export function getSelectedSession(snapshot: WorkspaceSnapshot): SessionSummary | undefined {
  return snapshot.sessions.find(item => item.sessionId === snapshot.selectedSessionId)
}

/** 返回当前聚焦项目或 Work 空间下的可见原生会话列表。 */
export function getFocusedSessions(snapshot: WorkspaceSnapshot): SessionSummary[] {
  if (isWorkSpaceSelected(snapshot.selectedProjectId)) {
    return sessionsForProject(snapshot.sessions, snapshot.workProject ?? undefined)
  }
  const project = getFocusedProject(snapshot)
  return project === undefined ? [] : sessionsForProject(snapshot.sessions, project)
}

/** 解析代码项目切换目标：优先精确匹配、当前项目、上次记住的代码项目或首个可用项目。 */
export function resolveCodeProject(
  state: WorkspaceMutableState,
  projectId?: string | null,
): ProjectSummary | undefined {
  const { projects, selectedProjectId } = state.snapshot
  if (projectId !== undefined && projectId !== null && projectId !== '') {
    const exact = projects.find(item => item.id === projectId)
    if (exact !== undefined) return exact
  }
  if (!isWorkSpaceSelected(selectedProjectId)) {
    const current = projects.find(item => item.id === selectedProjectId)
    if (current !== undefined) return current
  }
  if (state.lastCodeProjectId !== null) {
    const remembered = projects.find(item => item.id === state.lastCodeProjectId)
    if (remembered !== undefined) return remembered
  }
  return projects[0]
}

/** 解析指定会话归属的工作空间标识；无归属时沿用当前选中空间标识。 */
export function resolveSessionSpaceId(
  snapshot: WorkspaceSnapshot,
  session: SessionSummary | undefined,
): string | null {
  if (session === undefined) return snapshot.selectedProjectId
  const owner = findSessionOwnerSpace({
    session,
    projects: snapshot.projects,
    workProject: snapshot.workProject,
    sessions: snapshot.sessions,
  })
  const target = spaceSelectionTarget(owner)
  if (target.mode === 'work') return WORK_PROJECT_ID
  return target.projectId ?? snapshot.selectedProjectId
}

/** 记录指定项目的最近活跃时间戳并持久化到本地存储。 */
export function touchProjectActivity(
  runtime: WorkspaceStoreRuntime,
  projectId: string | null | undefined,
  timestamp = Date.now(),
): void {
  const current = runtime.getSnapshot().projectActivityTimestamps
  const next = recordProjectActivityTimestamp(current, projectId, timestamp)
  if (next === current) return
  persistProjectActivityTimestamps(runtime.storage, next)
  runtime.commit({ projectActivityTimestamps: next })
}

/** 记住某个空间最近停留的对话视图形态（ACP / 对话 / 轨迹），供切回时无感恢复。 */
export function rememberSpaceChatMode(
  state: WorkspaceMutableState,
  options?: {
    readonly spaceId?: string | null
    readonly mode?: WorkspaceView
    readonly hasNativeSession?: boolean
  },
): void {
  const spaceId =
    options?.spaceId === undefined ? state.snapshot.selectedProjectId : options.spaceId
  if (spaceId === null) return
  const mode = options?.mode ?? state.snapshot.activeView
  const hasNativeSession = options?.hasNativeSession ?? state.snapshot.selectedSessionId !== null
  if (mode === 'acp') {
    state.lastSpaceChatModes.set(spaceId, 'acp')
    return
  }
  if ((mode === state.sessionHomeModeId || mode === 'trajectory') && hasNativeSession) {
    state.lastSpaceChatModes.set(spaceId, mode)
  }
}

/** 记录当前空间的最近选中会话与最近代码项目标识。 */
export function rememberCurrentSpaceSession(state: WorkspaceMutableState): void {
  const { selectedProjectId, selectedSessionId } = state.snapshot
  if (isWorkSpaceSelected(selectedProjectId)) {
    if (selectedSessionId !== null) state.lastWorkSessionId = selectedSessionId
    return
  }
  if (selectedProjectId !== null) {
    state.lastCodeProjectId = selectedProjectId
    if (selectedSessionId !== null) {
      state.lastProjectSessionIds.set(selectedProjectId, selectedSessionId)
    }
  }
}

/** 查找目标空间记忆的原生会话，找不到时回退到该空间最后一个已打开标签。 */
export function resolveRememberedNativeSession(
  state: WorkspaceMutableState,
  spaceId: string | null,
): SessionSummary | undefined {
  const snapshot = state.snapshot
  const space = findWorkspaceSpace({
    projects: snapshot.projects,
    workProject: snapshot.workProject,
    projectId: spaceId,
  })
  const available = sessionsForProject(snapshot.sessions, space)
  if (available.length === 0) return undefined

  let preferredId: string | null = null
  if (isWorkSpaceSelected(spaceId)) {
    preferredId = state.lastWorkSessionId
  } else if (spaceId !== null) {
    preferredId = state.lastProjectSessionIds.get(spaceId) ?? null
  }
  if (preferredId !== null) {
    const remembered = available.find(session => session.sessionId === preferredId)
    if (remembered !== undefined) return remembered
  }
  const openedId = snapshot.openedSessionIds.findLast(id =>
    available.some(session => session.sessionId === id),
  )
  return openedId === undefined
    ? undefined
    : available.find(session => session.sessionId === openedId)
}

function alignProjectActivePathForSession(
  runtime: WorkspaceStoreRuntime,
  selectedProjectId: string | null,
  session: SessionSummary,
): {
  readonly projects?: readonly ProjectSummary[]
  readonly activePathsByProject?: Readonly<Record<string, string>>
} {
  if (selectedProjectId === null || selectedProjectId === WORK_PROJECT_ID || !session.cwd) {
    return {}
  }
  const snapshot = runtime.getSnapshot()
  const targetProject = snapshot.projects.find(item => item.id === selectedProjectId)
  if (
    targetProject === undefined ||
    !projectContainsPath(targetProject, session.cwd) ||
    normalizeProjectPath(targetProject.cwd) === normalizeProjectPath(session.cwd)
  ) {
    return {}
  }
  const activePathsByProject = {
    ...snapshot.activePathsByProject,
    [selectedProjectId]: session.cwd,
  }
  persistActiveProjectPaths(runtime.storage, activePathsByProject)
  return {
    projects: applyActivePathToProjects(snapshot.projects, selectedProjectId, session.cwd),
    activePathsByProject,
  }
}

/** 切换焦点会话并进入对应对话视图，恢复其右侧浮岛、队列与命令状态，并按需拉取历史页。 */
export function selectSessionWithConversation(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly session: SessionSummary
    readonly selectedProjectId: string | null
    readonly openedSessionIds?: readonly string[] | undefined
    readonly targetMode?: WorkspaceView | undefined
  },
): void {
  const { state, storage } = runtime
  const { session, selectedProjectId, openedSessionIds, targetMode } = options
  const snapshot = state.snapshot
  state.projectSelectionRestored = true
  if (selectedProjectId !== snapshot.selectedProjectId) {
    persistSelectedProjectId(storage, selectedProjectId)
  }
  if (selectedProjectId !== null && selectedProjectId !== WORK_PROJECT_ID) {
    touchProjectActivity(runtime, selectedProjectId)
  }
  const pathPatch = alignProjectActivePathForSession(runtime, selectedProjectId, session)
  const resolvedMode = targetMode ?? state.sessionHomeModeId
  state.autoSwitchedFromWorkToProjectId = null
  state.autoSwitchedFromWorkEmpty = false
  if (isChatView(state, resolvedMode)) {
    state.lastChatView = resolvedMode
    rememberSpaceChatMode(state, {
      spaceId: selectedProjectId,
      mode: resolvedMode,
      hasNativeSession: true,
    })
  }

  // 若目标会话此前在非对话视图被关闭标签但仍为焦点，复用或重选时须重新加入顶栏。
  const baseOpened = openedSessionIds ?? snapshot.openedSessionIds
  const nextOpened = baseOpened.includes(session.sessionId)
    ? baseOpened
    : [...baseOpened, session.sessionId]

  runtime.commit({
    openedSessionIds: nextOpened,
    ...pathPatch,
    selectedProjectId,
    fileModeWorkExplicit: false,
    selectedSessionId: session.sessionId,
    newSessionProjectId: null,
    newSessionDraft: '',
    sendingMessage: state.promptSubmittingSessionIds.has(session.sessionId),
    sessionCommandDirectory: getCommandDirectoryState(state, session.sessionId),
    sessionCommandExecution: getCommandExecutionState(state, session.sessionId),
    sessionQueue: state.sessionQueues.get(session.sessionId) ?? EMPTY_DESKTOP_QUEUE_SNAPSHOT,
    pendingInteractions: listPendingInteractionsFor(state, session.sessionId),
    liveEvents: [],
    sessionModels: null,
    sessionPermission: resolveCurrentPermission(state, session.sessionId),
    loadingSessionModels: false,
    selectingSessionModel: false,
    switchingPermissionPreset: false,
    sessionModelsError: null,
    historyHasMore: false,
    loadingOlderHistory: false,
    navigationView: snapshot.navigationView,
    ...buildViewTransitionPatch(state, resolvedMode),
    ...buildRightLayoutPatch(state, session.sessionId),
    error: null,
  })
  void runtime.hooks.loadSessionCommandDirectory(session.sessionId)
  void runtime.hooks.loadSession(session)
}

/** 切换工作空间并按需定位到其记忆会话、首个可用会话或新建会话草稿态。 */
export function transitionSpaceSelection(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly targetHomeMode: WorkspaceView
    readonly selectedProjectId: string | null
    readonly targetSpace: ProjectSummary | undefined
    readonly preferredSessionId?: string | null | undefined
    readonly startNewSession?: boolean | undefined
    readonly openedSessionIds?: readonly string[] | undefined
  },
): void {
  const { state } = runtime
  const snapshot = state.snapshot
  const availableSessions = sessionsForProject(snapshot.sessions, options.targetSpace)
  const remembered =
    options.preferredSessionId !== undefined && options.preferredSessionId !== null
      ? availableSessions.find(item => item.sessionId === options.preferredSessionId)
      : undefined
  const targetProjectId = options.targetSpace?.id ?? options.selectedProjectId
  const startingNew = options.startNewSession === true && targetProjectId !== null
  const selectedSession = startingNew ? undefined : (remembered ?? availableSessions[0])
  const sessionChanged = startingNew || selectedSession?.sessionId !== snapshot.selectedSessionId
  const leavingSession = selectedSession === undefined && snapshot.selectedSessionId !== null

  const baseOpened = options.openedSessionIds ?? snapshot.openedSessionIds
  let nextOpened = options.openedSessionIds
  if (selectedSession !== undefined && !baseOpened.includes(selectedSession.sessionId)) {
    nextOpened = [...baseOpened, selectedSession.sessionId]
  }
  const sessionId = selectedSession?.sessionId ?? null
  const resetSessionPatch =
    sessionChanged || leavingSession
      ? {
          history: null,
          liveEvents: [],
          sessionModels: null,
          sessionPermission: resolveCurrentPermission(state, sessionId),
          loadingSessionModels: false,
          selectingSessionModel: false,
          switchingPermissionPreset: false,
          sessionModelsError: null,
          historyHasMore: false,
          loadingOlderHistory: false,
          historyError: null,
        }
      : {}

  runtime.commit({
    ...(nextOpened === undefined ? {} : { openedSessionIds: nextOpened }),
    selectedProjectId: options.selectedProjectId,
    fileModeWorkExplicit: false,
    selectedSessionId: sessionId,
    newSessionProjectId:
      selectedSession === undefined && targetProjectId !== null ? targetProjectId : null,
    newSessionDraft: '',
    sendingMessage: sessionId !== null && state.promptSubmittingSessionIds.has(sessionId),
    sessionCommandDirectory: getCommandDirectoryState(state, sessionId),
    sessionCommandExecution: getCommandExecutionState(state, sessionId),
    sessionQueue:
      sessionId === null
        ? EMPTY_DESKTOP_QUEUE_SNAPSHOT
        : (state.sessionQueues.get(sessionId) ?? EMPTY_DESKTOP_QUEUE_SNAPSHOT),
    pendingInteractions: listPendingInteractionsFor(state, sessionId),
    ...resetSessionPatch,
    ...(selectedSession === undefined ? { loadingHistory: false } : {}),
    navigationView: options.targetHomeMode,
    ...buildViewTransitionPatch(state, options.targetHomeMode),
    ...buildRightLayoutPatch(state, sessionId),
    error: null,
  })
  if (selectedSession !== undefined && (sessionChanged || state.snapshot.history === null)) {
    void runtime.hooks.loadSessionCommandDirectory(selectedSession.sessionId)
    void runtime.hooks.loadSession(selectedSession)
  }
}

/** 进入无项目「工作」空间；若当前或记忆视图为 ACP 则留在 ACP 视图不误触原生会话加载。 */
export function enterWorkMode(runtime: WorkspaceStoreRuntime, startNewSession = false): void {
  const { state, storage } = runtime
  const snapshot = state.snapshot
  const alreadyWork = isWorkSpaceSelected(snapshot.selectedProjectId)
  if (!alreadyWork) {
    rememberCurrentSpaceSession(state)
    rememberSpaceChatMode(state)
  }
  state.autoSwitchedFromWorkToProjectId = null
  state.autoSwitchedFromWorkEmpty = false
  state.projectSelectionRestored = true
  persistSelectedProjectId(storage, WORK_PROJECT_ID)

  const rememberedMode = state.lastSpaceChatModes.get(WORK_PROJECT_ID)
  const currentlyAcp = snapshot.activeView === 'acp' || snapshot.navigationView === 'acp'
  if (
    !startNewSession &&
    (rememberedMode === 'acp' || (rememberedMode === undefined && currentlyAcp))
  ) {
    state.lastChatView = 'acp'
    state.lastSpaceChatModes.set(WORK_PROJECT_ID, 'acp')
    runtime.commit({
      selectedProjectId: WORK_PROJECT_ID,
      fileModeWorkExplicit: false,
      ...buildViewTransitionPatch(state, 'acp'),
      error: null,
    })
    return
  }

  if (!startNewSession && alreadyWork) {
    if (snapshot.fileModeWorkExplicit) runtime.commit({ fileModeWorkExplicit: false })
    if (
      snapshot.activeView !== state.sessionHomeModeId ||
      snapshot.navigationView !== state.sessionHomeModeId
    ) {
      runtime.hooks.setView(state.sessionHomeModeId, { syncNavigation: true })
    }
    return
  }

  const targetHomeMode =
    !startNewSession && rememberedMode === 'trajectory' ? 'trajectory' : state.sessionHomeModeId
  state.lastChatView = targetHomeMode
  transitionSpaceSelection(runtime, {
    targetHomeMode,
    selectedProjectId: WORK_PROJECT_ID,
    targetSpace: snapshot.workProject ?? undefined,
    preferredSessionId: state.lastWorkSessionId,
    startNewSession,
  })
}

/** 仅在文件模式主动点选 Work 时显式开放 Work 目录浏览，停留在文件视图且不持久化该显式标记。 */
export function openWorkInFilesMode(runtime: WorkspaceStoreRuntime): void {
  const { state, storage } = runtime
  if (!isWorkSpaceSelected(state.snapshot.selectedProjectId)) {
    rememberCurrentSpaceSession(state)
    rememberSpaceChatMode(state)
  }
  state.autoSwitchedFromWorkToProjectId = null
  state.autoSwitchedFromWorkEmpty = false
  state.projectSelectionRestored = true
  persistSelectedProjectId(storage, WORK_PROJECT_ID)
  runtime.commit({
    selectedProjectId: WORK_PROJECT_ID,
    fileModeWorkExplicit: true,
    navigationView: 'files',
    ...buildViewTransitionPatch(state, 'files'),
    error: null,
  })
}

/** 切换聚焦代码项目或进入 Work 空间，保持 ACP/对话形态记忆与单一工作区不变量。 */
export function selectProject(
  runtime: WorkspaceStoreRuntime,
  projectId: string | null,
  startNewSession = false,
): void {
  if (projectId === WORK_PROJECT_ID) {
    enterWorkMode(runtime, startNewSession)
    return
  }
  const { state, storage } = runtime
  const snapshot = state.snapshot
  const project = resolveCodeProject(state, projectId)
  const selectedProjectId = project?.id ?? null
  state.autoSwitchedFromWorkToProjectId = null
  state.autoSwitchedFromWorkEmpty = false
  state.projectSelectionRestored = true
  persistSelectedProjectId(storage, selectedProjectId)
  if (selectedProjectId !== null && selectedProjectId !== WORK_PROJECT_ID) {
    touchProjectActivity(runtime, selectedProjectId)
  }

  const switchingSpaces = selectedProjectId !== snapshot.selectedProjectId
  if (switchingSpaces) {
    rememberCurrentSpaceSession(state)
    rememberSpaceChatMode(state)
  }
  const rememberedMode =
    selectedProjectId === null ? undefined : state.lastSpaceChatModes.get(selectedProjectId)
  const currentlyAcp = snapshot.activeView === 'acp' || snapshot.navigationView === 'acp'
  if (
    !startNewSession &&
    (rememberedMode === 'acp' || (rememberedMode === undefined && currentlyAcp))
  ) {
    if (selectedProjectId !== null) {
      state.lastCodeProjectId = selectedProjectId
      state.lastSpaceChatModes.set(selectedProjectId, 'acp')
    }
    state.lastChatView = 'acp'
    runtime.commit({
      selectedProjectId,
      fileModeWorkExplicit: false,
      ...buildViewTransitionPatch(state, 'acp'),
      error: null,
    })
    return
  }

  if (
    !startNewSession &&
    selectedProjectId === snapshot.selectedProjectId &&
    snapshot.activeView === state.sessionHomeModeId
  ) {
    if (selectedProjectId !== null) state.lastCodeProjectId = selectedProjectId
    if (snapshot.fileModeWorkExplicit) runtime.commit({ fileModeWorkExplicit: false })
    if (snapshot.navigationView !== state.sessionHomeModeId) {
      runtime.hooks.setView(state.sessionHomeModeId, { syncNavigation: true })
    }
    return
  }

  if (!switchingSpaces) {
    rememberCurrentSpaceSession(state)
    rememberSpaceChatMode(state)
  }
  if (selectedProjectId !== null) state.lastCodeProjectId = selectedProjectId
  const preferredSessionId =
    selectedProjectId === null ? null : (state.lastProjectSessionIds.get(selectedProjectId) ?? null)
  const targetHomeMode =
    !startNewSession && rememberedMode === 'trajectory' ? 'trajectory' : state.sessionHomeModeId
  state.lastChatView = targetHomeMode
  transitionSpaceSelection(runtime, {
    targetHomeMode,
    selectedProjectId,
    targetSpace: project,
    preferredSessionId,
    startNewSession,
  })
}

function activateSessionRecord(runtime: WorkspaceStoreRuntime, session: SessionSummary): void {
  const { state } = runtime
  const snapshot = state.snapshot
  const owner = findSessionOwnerSpace({
    session,
    projects: snapshot.projects,
    workProject: snapshot.workProject,
    sessions: snapshot.sessions,
  })
  const target = spaceSelectionTarget(owner)
  rememberCurrentSpaceSession(state)
  if (target.mode === 'work') {
    state.lastWorkSessionId = session.sessionId
    selectSessionWithConversation(runtime, {
      session,
      selectedProjectId: WORK_PROJECT_ID,
      targetMode: state.sessionHomeModeId,
    })
    return
  }
  const nextProjectId = target.projectId ?? snapshot.selectedProjectId
  if (nextProjectId !== null && nextProjectId !== WORK_PROJECT_ID) {
    state.lastCodeProjectId = nextProjectId
    state.lastProjectSessionIds.set(nextProjectId, session.sessionId)
  }
  selectSessionWithConversation(runtime, {
    session,
    selectedProjectId: nextProjectId,
    targetMode: state.sessionHomeModeId,
  })
}

/** 选中指定原生会话并切换到其归属工作空间与对话视图。 */
export function selectSession(runtime: WorkspaceStoreRuntime, sessionId: string): void {
  const { state } = runtime
  state.autoSwitchedFromWorkToProjectId = null
  state.autoSwitchedFromWorkEmpty = false
  if (sessionId === state.snapshot.selectedSessionId) {
    runtime.hooks.setView(state.sessionHomeModeId, { restoreChatView: false })
    return
  }
  const session = state.snapshot.sessions.find(item => item.sessionId === sessionId)
  if (session !== undefined) activateSessionRecord(runtime, session)
}

/** 激活已打开的顶部会话标签并回到对话视图。 */
export function selectSessionTab(runtime: WorkspaceStoreRuntime, sessionId: string): void {
  const { state } = runtime
  const snapshot = state.snapshot
  if (!snapshot.openedSessionIds.includes(sessionId)) return
  const session = snapshot.sessions.find(item => item.sessionId === sessionId)
  if (session === undefined) return
  if (sessionId === snapshot.selectedSessionId) {
    state.autoSwitchedFromWorkToProjectId = null
    state.autoSwitchedFromWorkEmpty = false
    runtime.hooks.setView(state.sessionHomeModeId, { restoreChatView: false })
    return
  }
  activateSessionRecord(runtime, session)
}

/** 切换指定原生会话的本地置顶状态并持久化。 */
export function togglePinnedSession(runtime: WorkspaceStoreRuntime, sessionId: string): void {
  const snapshot = runtime.getSnapshot()
  if (!snapshot.sessions.some(session => session.sessionId === sessionId)) return
  const pinnedSessionIds = persistPinnedSessionIds(
    runtime.storage,
    togglePinnedSessionId(snapshot.pinnedSessionIds, sessionId),
  )
  runtime.commit({ pinnedSessionIds })
}

/** 同步当前活动 ACP 会话归属的项目标识，供右侧栏与文件工作区对齐。 */
export function setActiveAcpProjectId(
  runtime: WorkspaceStoreRuntime,
  projectId: string | null,
): void {
  const normalized = projectId && projectId !== 'unassigned' ? projectId : null
  if (runtime.getSnapshot().activeAcpProjectId === normalized) return
  runtime.commit({ activeAcpProjectId: normalized })
}
