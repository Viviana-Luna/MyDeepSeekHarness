/**
 * 工作台会话标签操作、欢迎草稿态回退与视图切换路由模块：
 * 负责顶栏会话标签重排与同组邻近关闭、空会话欢迎态复用，以及 Work/文件模式隔离和视图切换。
 * 运行在 renderer；通过受控运行时与导航状态协作，不持有持久连接。
 */

import { EMPTY_DESKTOP_QUEUE_SNAPSHOT } from '../../../../shared/session-live.ts'
import { normalizeSessionEvents } from '../../../../shared/session-projection.ts'
import {
  WORK_PROJECT_ID,
  isWorkProject,
  sessionsForProject,
  type ProjectSummary,
} from '../../domain/project.ts'
import { isUntitledBlankSession, type SessionSummary } from '../../domain/session.ts'
import { resolveAdjacentItemAfterClose } from '../../features/workspace-tabs/tab-order.ts'
import { findWorkspaceSpace, isWorkSpaceSelected } from './spaces.ts'
import { isConversationActivityEvent, persistSelectedProjectId } from './store-helpers.ts'
import {
  buildRightLayoutPatch,
  buildViewTransitionPatch,
  closePlanPreview,
  isChatView,
  supportsNavigationView,
} from './store-layout.ts'
import {
  rememberCurrentSpaceSession,
  rememberSpaceChatMode,
  resolveCodeProject,
  resolveRememberedNativeSession,
  resolveSessionSpaceId,
  selectSessionWithConversation,
} from './store-navigation.ts'
import {
  EMPTY_COMMAND_DIRECTORY_STATE,
  type WorkspaceMutableState,
  type WorkspaceSnapshot,
  type WorkspaceStoreRuntime,
} from './store-types.ts'
import type { WorkspaceView } from './view.ts'

/** 调整顶栏已打开会话标签的排列下标。 */
export function moveSessionTab(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  targetIndex: number,
): void {
  const openedSessionIds = [...runtime.getSnapshot().openedSessionIds]
  const index = openedSessionIds.indexOf(sessionId)
  if (
    index < 0 ||
    !Number.isInteger(targetIndex) ||
    targetIndex < 0 ||
    targetIndex >= openedSessionIds.length ||
    targetIndex === index
  ) {
    return
  }
  openedSessionIds.splice(index, 1)
  openedSessionIds.splice(targetIndex, 0, sessionId)
  runtime.commit({ openedSessionIds })
}

/** 判断会话标签是否包含运行、排队或历史对话活动，用于在关闭标签时跳过纯空白占位会话。 */
export function hasSessionTabActivity(
  runtime: WorkspaceStoreRuntime,
  candidate: SessionSummary,
): boolean {
  const snapshot = runtime.getSnapshot()
  if (candidate.running || snapshot.awaitingResponseSessionIds.includes(candidate.sessionId)) {
    return true
  }
  if (snapshot.selectedSessionId === candidate.sessionId && snapshot.sendingMessage) {
    return true
  }
  const view = runtime.sessionSnapshot(candidate.sessionId)
  if ((view.sessionQueue?.items?.length ?? 0) > 0) return true
  if ((view.liveEvents ?? []).some(isConversationActivityEvent)) return true
  return normalizeSessionEvents(view.history).some(isConversationActivityEvent)
}

/** 关闭指定会话标签；前台关闭时仅在同工作空间邻近会话间回退，绝不跨项目跳转。 */
export function closeSessionTab(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  closeFocused = false,
): void {
  const { state } = runtime
  const snapshot = state.snapshot
  if (!snapshot.openedSessionIds.includes(sessionId)) return
  const closedSession = snapshot.sessions.find(item => item.sessionId === sessionId)
  const closedSpaceId = resolveSessionSpaceId(snapshot, closedSession)
  const openedSessionIds = snapshot.openedSessionIds.filter(id => id !== sessionId)

  const inConversationSurface = ['conversation', 'trajectory', state.sessionHomeModeId].includes(
    snapshot.activeView,
  )
  if (snapshot.selectedSessionId !== sessionId || (!closeFocused && !inConversationSurface)) {
    runtime.commit({ openedSessionIds })
    return
  }

  // 仅在当前项目（或 Work 空间）内按左右顺序寻找同组邻近正式会话，防止跨项目跳走。
  const sameSpaceBefore = snapshot.openedSessionIds.filter(id => {
    const candidate = snapshot.sessions.find(item => item.sessionId === id)
    if (candidate === undefined) return false
    if (
      id !== sessionId &&
      isUntitledBlankSession(candidate) &&
      !hasSessionTabActivity(runtime, candidate)
    ) {
      return false
    }
    return resolveSessionSpaceId(snapshot, candidate) === closedSpaceId
  })
  const adjacentId = resolveAdjacentItemAfterClose(
    sameSpaceBefore,
    sameSpaceBefore.indexOf(sessionId),
  )
  const adjacent =
    adjacentId === undefined
      ? undefined
      : snapshot.sessions.find(item => item.sessionId === adjacentId)
  if (adjacent !== undefined) {
    selectSessionWithConversation(runtime, {
      session: adjacent,
      selectedProjectId: closedSpaceId,
      openedSessionIds,
      targetMode: state.sessionHomeModeId,
    })
    return
  }

  if (closedSpaceId === WORK_PROJECT_ID) state.lastWorkSessionId = null
  else if (closedSpaceId !== null) state.lastProjectSessionIds.delete(closedSpaceId)

  const welcomeOptions =
    closedSession?.blank === true
      ? { openedSessionIds, excludeSessionId: sessionId }
      : { openedSessionIds }
  enterNewSessionWelcome(runtime, closedSpaceId, welcomeOptions)
}

function resolveWelcomeTargetProject(
  state: WorkspaceMutableState,
  preferredProjectId?: string | null,
): { readonly inWorkMode: boolean; readonly targetProject: ProjectSummary | undefined } {
  const snapshot = state.snapshot
  const inWorkMode =
    preferredProjectId === WORK_PROJECT_ID ||
    (preferredProjectId === undefined && isWorkSpaceSelected(snapshot.selectedProjectId))
  if (inWorkMode) {
    return { inWorkMode: true, targetProject: snapshot.workProject ?? undefined }
  }
  const found = findWorkspaceSpace({
    projects: snapshot.projects,
    workProject: snapshot.workProject,
    projectId: preferredProjectId ?? snapshot.selectedProjectId,
  })
  return { inWorkMode: false, targetProject: found ?? resolveCodeProject(state) }
}

function commitBlankWelcomeState(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly baseOpened: readonly string[]
    readonly newSessionProjectId: string | null
    readonly preservedDraft: string
    readonly targetMode: WorkspaceView
  },
): void {
  const { state, storage } = runtime
  const snapshot = state.snapshot
  if (options.newSessionProjectId !== null && !isWorkSpaceSelected(options.newSessionProjectId)) {
    state.lastCodeProjectId = options.newSessionProjectId
  }
  state.historyGeneration += 1
  runtime.commit({
    openedSessionIds: options.baseOpened,
    selectedProjectId: options.newSessionProjectId ?? snapshot.selectedProjectId,
    fileModeWorkExplicit: false,
    selectedSessionId: null,
    newSessionProjectId: options.newSessionProjectId,
    newSessionDraft: options.preservedDraft,
    sendingMessage: false,
    sessionCommandDirectory: EMPTY_COMMAND_DIRECTORY_STATE,
    sessionCommandExecution: null,
    sessionQueue: EMPTY_DESKTOP_QUEUE_SNAPSHOT,
    pendingInteractions: [],
    history: null,
    liveEvents: [],
    sessionModels: null,
    sessionPermission: null,
    loadingSessionModels: false,
    selectingSessionModel: false,
    switchingPermissionPreset: false,
    sessionModelsError: null,
    loadingHistory: false,
    loadingOlderHistory: false,
    historyHasMore: false,
    historyError: null,
    navigationView: options.targetMode,
    ...buildViewTransitionPatch(state, options.targetMode),
    ...buildRightLayoutPatch(state, null),
    error: null,
  })
  if (options.newSessionProjectId !== null) {
    persistSelectedProjectId(storage, options.newSessionProjectId)
  }
}

/**
 * 原地回到目标工作空间的欢迎新聊天界面：若已有未命名空会话则直接复用以保留完整控件，
 * 否则落入该工作区的新会话草稿态。
 */
export function enterNewSessionWelcome(
  runtime: WorkspaceStoreRuntime,
  preferredProjectId?: string | null,
  options?: {
    readonly openedSessionIds?: readonly string[]
    readonly excludeSessionId?: string
  },
): void {
  const { state } = runtime
  const snapshot = state.snapshot
  const baseOpened = options?.openedSessionIds ?? snapshot.openedSessionIds
  const { inWorkMode, targetProject } = resolveWelcomeTargetProject(state, preferredProjectId)
  const targetMode = state.sessionHomeModeId
  state.autoSwitchedFromWorkToProjectId = null
  state.autoSwitchedFromWorkEmpty = false
  state.lastChatView = targetMode
  if (targetProject !== undefined) {
    const spaceId = isWorkProject(targetProject) ? WORK_PROJECT_ID : targetProject.id
    state.lastSpaceChatModes.delete(spaceId)
  }

  // 仅复用未自定义标题的空白新会话，避免将刚关闭的命名会话复活回顶栏。
  const blankSession =
    targetProject === undefined
      ? undefined
      : sessionsForProject(snapshot.sessions, targetProject).find(
          session =>
            isUntitledBlankSession(session) && session.sessionId !== options?.excludeSessionId,
        )
  if (blankSession !== undefined && targetProject !== undefined) {
    const openedSessionIds = baseOpened.includes(blankSession.sessionId)
      ? baseOpened
      : [...baseOpened, blankSession.sessionId]
    const nextProjectId = isWorkProject(targetProject) ? WORK_PROJECT_ID : targetProject.id
    selectSessionWithConversation(runtime, {
      session: blankSession,
      selectedProjectId: nextProjectId,
      openedSessionIds,
      targetMode,
    })
    return
  }

  const fallbackProjectId = inWorkMode ? WORK_PROJECT_ID : null
  const newSessionProjectId = targetProject?.id ?? fallbackProjectId
  const preservedDraft =
    newSessionProjectId !== null && newSessionProjectId === snapshot.newSessionProjectId
      ? snapshot.newSessionDraft
      : ''
  commitBlankWelcomeState(runtime, {
    baseOpened,
    newSessionProjectId,
    preservedDraft,
    targetMode,
  })
}

function resolveWorkIsolationPatch(
  runtime: WorkspaceStoreRuntime,
  view: WorkspaceView,
  syncNavigation: boolean,
): {
  readonly projectPatch: Partial<WorkspaceSnapshot>
  readonly effectiveProjectId: string | null
} {
  const { state, storage } = runtime
  const snapshot = state.snapshot
  let projectPatch: Partial<WorkspaceSnapshot> = {}
  let effectiveProjectId = snapshot.selectedProjectId

  if (syncNavigation && view !== 'files' && snapshot.fileModeWorkExplicit) {
    projectPatch = { ...projectPatch, fileModeWorkExplicit: false }
  }
  // 进入文件模式时，除非用户显式点选 Work，否则绝不被动暴露 ~/.mydsh/work。
  const isolateInFiles =
    view === 'files' &&
    isWorkSpaceSelected(snapshot.selectedProjectId) &&
    !snapshot.fileModeWorkExplicit
  const isolateInChanges =
    syncNavigation && view === 'changes' && isWorkSpaceSelected(snapshot.selectedProjectId)
  if (!isolateInFiles && !isolateInChanges) {
    return { projectPatch, effectiveProjectId }
  }

  const codeProject = resolveCodeProject(state)
  if (codeProject !== undefined) {
    rememberCurrentSpaceSession(state)
    rememberSpaceChatMode(state)
    state.autoSwitchedFromWorkToProjectId = codeProject.id
    state.autoSwitchedFromWorkEmpty = false
    state.projectSelectionRestored = true
    persistSelectedProjectId(storage, codeProject.id)
    projectPatch = { ...projectPatch, selectedProjectId: codeProject.id }
    effectiveProjectId = codeProject.id
  } else if (isolateInFiles) {
    rememberCurrentSpaceSession(state)
    rememberSpaceChatMode(state)
    state.autoSwitchedFromWorkToProjectId = null
    state.autoSwitchedFromWorkEmpty = true
    projectPatch = { ...projectPatch, selectedProjectId: null }
    effectiveProjectId = null
  }
  return { projectPatch, effectiveProjectId }
}

function resolveWorkRestorePatch(
  runtime: WorkspaceStoreRuntime,
  restoringChat: boolean,
  currentPatch: Partial<WorkspaceSnapshot>,
  currentProjectId: string | null,
): {
  readonly projectPatch: Partial<WorkspaceSnapshot>
  readonly effectiveProjectId: string | null
  readonly restoredWorkSpace: boolean
} {
  const { state, storage } = runtime
  const snapshot = state.snapshot
  const fromCode =
    state.autoSwitchedFromWorkToProjectId !== null &&
    snapshot.selectedProjectId === state.autoSwitchedFromWorkToProjectId
  const fromEmpty = state.autoSwitchedFromWorkEmpty && snapshot.selectedProjectId === null
  if (!restoringChat || (!fromCode && !fromEmpty)) {
    return {
      projectPatch: currentPatch,
      effectiveProjectId: currentProjectId,
      restoredWorkSpace: false,
    }
  }
  state.autoSwitchedFromWorkToProjectId = null
  state.autoSwitchedFromWorkEmpty = false
  persistSelectedProjectId(storage, WORK_PROJECT_ID)
  return {
    projectPatch: {
      ...currentPatch,
      selectedProjectId: WORK_PROJECT_ID,
      fileModeWorkExplicit: false,
    },
    effectiveProjectId: WORK_PROJECT_ID,
    restoredWorkSpace: true,
  }
}

function commitResolvedView(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly effectiveView: WorkspaceView
    readonly projectPatch: Partial<WorkspaceSnapshot>
    readonly navigationPatch: Partial<WorkspaceSnapshot>
  },
): void {
  const { state } = runtime
  const snapshot = state.snapshot
  const sessionId = snapshot.selectedSessionId
  if (sessionId !== null) {
    if (options.effectiveView === state.sessionHomeModeId) {
      const openedSessionIds = snapshot.openedSessionIds.includes(sessionId)
        ? snapshot.openedSessionIds
        : [...snapshot.openedSessionIds, sessionId]
      runtime.commit({
        openedSessionIds,
        ...options.projectPatch,
        ...buildViewTransitionPatch(state, options.effectiveView),
        ...options.navigationPatch,
        ...buildRightLayoutPatch(state, sessionId),
      })
      return
    }
    state.sessionIslandCollaborations.delete(sessionId)
  }
  runtime.commit({
    ...options.projectPatch,
    ...buildViewTransitionPatch(state, options.effectiveView),
    ...options.navigationPatch,
  })
}

/**
 * 切换中央工作区视图；默认不改变左侧导航模式，仅 `syncNavigation: true` 且模式受支持时联动侧栏。
 * 从 Work 空间进入文件/变更视图时自动隔离到最近代码项目，切回对话时无感恢复 Work 空间与会话。
 */
export function setView(
  runtime: WorkspaceStoreRuntime,
  view: WorkspaceView,
  options?: { readonly syncNavigation?: boolean; readonly restoreChatView?: boolean },
): void {
  const { state } = runtime
  const snapshot = state.snapshot
  const syncNavigation = options?.syncNavigation === true && supportsNavigationView(state, view)
  const wasChatView = isChatView(state, snapshot.activeView)
  if (wasChatView) {
    state.lastChatView = snapshot.activeView
    rememberSpaceChatMode(state, {
      spaceId: snapshot.selectedProjectId,
      mode: snapshot.activeView,
    })
    if (snapshot.activeView !== 'acp') rememberCurrentSpaceSession(state)
  }

  const isolated = resolveWorkIsolationPatch(runtime, view, syncNavigation)
  const restoringChat =
    view === state.sessionHomeModeId && !wasChatView && options?.restoreChatView !== false
  const { projectPatch, effectiveProjectId, restoredWorkSpace } = resolveWorkRestorePatch(
    runtime,
    restoringChat,
    isolated.projectPatch,
    isolated.effectiveProjectId,
  )

  const effectiveView =
    restoringChat && isChatView(state, state.lastChatView) ? state.lastChatView : view
  if (isChatView(state, effectiveView)) {
    state.lastChatView = effectiveView
    if (effectiveView === 'acp') {
      rememberSpaceChatMode(state, { spaceId: effectiveProjectId, mode: 'acp' })
    } else if (snapshot.selectedSessionId !== null) {
      rememberSpaceChatMode(state, {
        spaceId: effectiveProjectId,
        mode: effectiveView,
        hasNativeSession: true,
      })
    }
  }
  if (effectiveView !== state.sessionHomeModeId) closePlanPreview(runtime)

  const sessionInWork =
    snapshot.selectedSessionId !== null &&
    sessionsForProject(snapshot.sessions, snapshot.workProject ?? undefined).some(
      item => item.sessionId === snapshot.selectedSessionId,
    )
  const shouldRecoverNative =
    restoringChat &&
    effectiveView !== 'acp' &&
    ((snapshot.selectedSessionId === null && snapshot.newSessionProjectId === null) ||
      (restoredWorkSpace && !sessionInWork))
  if (shouldRecoverNative) {
    const recovered = resolveRememberedNativeSession(state, effectiveProjectId)
    if (recovered !== undefined) {
      selectSessionWithConversation(runtime, {
        session: recovered,
        selectedProjectId: effectiveProjectId,
        targetMode: effectiveView,
      })
      if (syncNavigation) runtime.commit({ navigationView: view })
      return
    }
  }

  commitResolvedView(runtime, {
    effectiveView,
    projectPatch,
    navigationPatch: syncNavigation ? { navigationView: view } : {},
  })
}

/** 直接更新左侧导航视图，供已加载模式变化后回退。 */
export function setNavigationView(runtime: WorkspaceStoreRuntime, view: WorkspaceView): void {
  if (runtime.getSnapshot().navigationView === view) return
  runtime.commit({ navigationView: view })
}
