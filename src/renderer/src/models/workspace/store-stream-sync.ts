/**
 * 实时 Session 帧同步与分屏订阅引擎：负责分屏非焦点会话的独立 `session/follow` 订阅、
 * 实时流事件去重、分片结算以及权限/模型/队列/交互/标题增量投影落地。
 * 运行在 renderer；observeSession() 返回的释放函数由调用方在窗格卸载时调用。
 */

import { SessionFollowProjection } from '../../../../shared/session-follow.ts'
import {
  EMPTY_DESKTOP_QUEUE_SNAPSHOT,
  parseDesktopSessionFrame,
  type DesktopSessionFrame,
} from '../../../../shared/session-live.ts'
import {
  normalizeSessionEvents,
  type CanonicalSessionEvent,
} from '../../../../shared/session-projection.ts'
import { isRecord } from '../../../../shared/validation.ts'
import { sessionModelsWithSelection } from '../../domain/session-controls.ts'
import {
  buildAwaitingResponseIds,
  invalidateCommandDirectory,
  resetHostCapabilities,
  setCommandExecutionState,
} from './store-engine.ts'
import { formatStoreError, hasMoreHistory, mergeHistoryTail } from './store-helpers.ts'
import {
  adoptModelSelectionProjection,
  adoptPermissionProjection,
  applySessionTitleProjection,
  attachSessionProjections,
  reconcileOptimisticUserMessages,
  resolveCurrentPermission,
  resolvePendingInteraction,
  upsertPendingInteraction,
} from './store-projections.ts'
import {
  SESSION_HISTORY_PAGE_SIZE,
  type OptimisticUserMessage,
  type WorkspaceMutableState,
  type WorkspaceStoreRuntime,
} from './store-types.ts'

const CHUNK_UPDATED_AT_THROTTLE_MS = 2_000

function releaseObservedSession(state: WorkspaceMutableState, sessionId: string): void {
  const remaining = (state.observedSessionCounts.get(sessionId) ?? 1) - 1
  if (remaining > 0) {
    state.observedSessionCounts.set(sessionId, remaining)
    return
  }
  state.observedSessionCounts.delete(sessionId)
  const snapshot = state.snapshot
  if (snapshot.selectedSessionId !== sessionId && !snapshot.openedSessionIds.includes(sessionId)) {
    state.sessionHistories.delete(sessionId)
    state.scopedSnapshots.delete(sessionId)
    state.historyErrors.delete(sessionId)
  }
}

/**
 * 为分屏中的非焦点会话订阅公开 `session/follow` 流，单会话流重置时仅重建自身订阅。
 * 调用方负责在组件卸载或分屏关闭时调用返回的清理函数。
 */
export function observeSession(runtime: WorkspaceStoreRuntime, sessionId: string): () => void {
  const { state } = runtime
  state.observedSessionCounts.set(sessionId, (state.observedSessionCounts.get(sessionId) ?? 0) + 1)
  let alive = true
  let generation = 0
  let dispose: (() => void) | undefined

  const open = () => {
    const current = ++generation
    let pending = Promise.resolve()
    const isActive = () => alive && current === generation
    const fail = (message: string) => {
      if (isActive()) runtime.commit({ error: `会话更新中断：${message}` })
    }
    const projection = new SessionFollowProjection(sessionId, frame => {
      if (!isActive()) return
      if (frame.type !== 'session/stream-reset') {
        runtime.hooks.acceptSessionFrame(frame)
        return
      }
      // 单会话生成流需要新基线，不得清空其他聊天的历史、队列和待审批。
      generation += 1
      dispose?.()
      queueMicrotask(() => {
        if (alive) open()
      })
    })
    dispose = runtime.bridge.remote.follow(
      'session/follow',
      {
        request: {
          address: { kind: 'session', sessionId },
          assistantStream: true,
          maxMessages: SESSION_HISTORY_PAGE_SIZE,
        },
      },
      value => {
        pending = pending
          .then(() => {
            if (isActive()) return projection.accept(value)
          })
          .catch(error => {
            fail(formatStoreError(error))
          })
      },
      fail,
    )
  }

  open()
  return () => {
    if (!alive) return
    alive = false
    generation += 1
    dispose?.()
    releaseObservedSession(state, sessionId)
  }
}

function clearSubmittedCommandDraft(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  submittedDraft: string,
): void {
  const snapshot = runtime.getSnapshot()
  const current = snapshot.sessionDrafts[sessionId]
  if (current === undefined || current !== submittedDraft) return
  const sessionDrafts = { ...snapshot.sessionDrafts }
  delete sessionDrafts[sessionId]
  runtime.commit({
    sessionDrafts,
    ...(snapshot.selectedSessionId === sessionId ? { error: null } : {}),
  })
}

function acceptSessionCapabilityEvent(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  event: CanonicalSessionEvent,
): void {
  const { state, hooks } = runtime
  if (event.type === 'agent-preset/selected') {
    invalidateCommandDirectory(runtime, sessionId)
    if (sessionId === state.snapshot.selectedSessionId) {
      void hooks.loadSessionCommandDirectory(sessionId, true)
    }
    return
  }
  if (event.type === 'command/run' && isRecord(event.data)) {
    const { commandId, name } = event.data
    const submitted = state.commandExecutions.get(sessionId)
    // 控件也会触发内部命令；输入区只跟踪用户从输入框主动提交的命令。
    if (
      typeof commandId === 'string' &&
      typeof name === 'string' &&
      submitted?.name === name &&
      (submitted.phase === 'submitting' || submitted.commandId === commandId)
    ) {
      setCommandExecutionState(runtime, sessionId, { phase: 'running', commandId, name })
      if (submitted.submittedDraft !== undefined) {
        clearSubmittedCommandDraft(runtime, sessionId, submitted.submittedDraft)
      }
    }
    return
  }
  if (event.type !== 'command/done' || !isRecord(event.data)) return
  const { commandId, kind, text } = event.data
  const running = state.commandExecutions.get(sessionId)
  if (
    typeof commandId !== 'string' ||
    (kind !== 'success' && kind !== 'error') ||
    running?.commandId !== commandId
  ) {
    return
  }
  setCommandExecutionState(runtime, sessionId, {
    phase: kind,
    commandId,
    name: running.name,
    ...(typeof text === 'string' ? { text } : {}),
  })
}

function handleSessionSnapshotFrame(
  runtime: WorkspaceStoreRuntime,
  frame: Extract<DesktopSessionFrame, { type: 'session/snapshot' }>,
): void {
  const { state } = runtime
  const snapshot = state.snapshot
  const reconciledOptimistic = reconcileOptimisticUserMessages(
    snapshot,
    frame.sessionId,
    frame.events,
  )
  if (frame.sessionId !== snapshot.selectedSessionId) {
    if (
      snapshot.openedSessionIds.includes(frame.sessionId) ||
      state.observedSessionCounts.has(frame.sessionId)
    ) {
      const history = mergeHistoryTail(state.sessionHistories.get(frame.sessionId)?.history, {
        events: frame.events,
        hasMore: frame.hasMore,
      })
      state.sessionHistories.set(frame.sessionId, {
        history,
        liveEvents: [],
        historyHasMore: hasMoreHistory(history),
      })
      runtime.commit(
        reconciledOptimistic === undefined ? {} : { optimisticUserMessages: reconciledOptimistic },
      )
    } else if (reconciledOptimistic !== undefined) {
      runtime.commit({ optimisticUserMessages: reconciledOptimistic })
    }
    return
  }

  // 首屏历史与正在生成的内容一次落地；迟到分页响应不能覆盖更新的 follow 基线。
  state.historyGeneration += 1
  const history = mergeHistoryTail(snapshot.history, {
    events: frame.events,
    hasMore: frame.hasMore,
  })
  runtime.commit({
    history,
    liveEvents: [],
    historyHasMore: hasMoreHistory(history),
    loadingHistory: false,
    loadingOlderHistory: false,
    historyError: null,
    ...(reconciledOptimistic === undefined ? {} : { optimisticUserMessages: reconciledOptimistic }),
  })
}

function buildSettlementFilter(
  event: CanonicalSessionEvent,
): ((candidate: CanonicalSessionEvent) => boolean) | null {
  if (
    event.type !== 'assistant/message' ||
    !isRecord(event.data) ||
    typeof event.data.turn !== 'number' ||
    typeof event.data.step !== 'number'
  ) {
    return null
  }
  const { turn, step } = event.data
  return candidate =>
    candidate.type !== 'assistant/chunk' ||
    !isRecord(candidate.data) ||
    candidate.data.turn !== turn ||
    candidate.data.step !== step
}

function appendEventToBackgroundCache(
  state: WorkspaceMutableState,
  sessionId: string,
  event: CanonicalSessionEvent,
): boolean {
  const cached = state.sessionHistories.get(sessionId)
  if (!cached) return false
  const lastLiveSeq = cached.liveEvents.at(-1)?.seq ?? -1
  const duplicateInLive =
    event.seq <= lastLiveSeq && cached.liveEvents.some(item => item.seq === event.seq)
  const cachedHistoryEvents =
    isRecord(cached.history) && Array.isArray(cached.history.events)
      ? (cached.history.events as CanonicalSessionEvent[])
      : null
  const lastHistorySeq = cachedHistoryEvents?.at(-1)?.seq ?? -1
  const duplicateInHistory =
    cachedHistoryEvents !== null
      ? event.seq <= lastHistorySeq && cachedHistoryEvents.some(item => item.seq === event.seq)
      : normalizeSessionEvents(cached.history).some(item => item.seq === event.seq)
  if (duplicateInLive || duplicateInHistory) return false

  const keep = buildSettlementFilter(event)
  const liveEvents = keep === null ? cached.liveEvents : cached.liveEvents.filter(keep)
  let history = cached.history
  if (keep !== null && cachedHistoryEvents !== null) {
    const retained = cachedHistoryEvents.filter(keep)
    if (retained.length !== cachedHistoryEvents.length) {
      history = { ...(cached.history as object), events: retained }
    }
  }
  const appended = [...liveEvents, event]
  if ((liveEvents.at(-1)?.seq ?? -1) > event.seq) {
    appended.sort((left, right) => left.seq - right.seq)
  }
  state.sessionHistories.set(sessionId, { ...cached, history, liveEvents: appended })
  return true
}

function trackPendingTurnCompletion(
  state: WorkspaceMutableState,
  sessionId: string,
  event: CanonicalSessionEvent,
): boolean {
  const pendingTurn = state.pendingPromptTurns.get(sessionId)
  if (pendingTurn === undefined || event.seq <= pendingTurn.afterSeq) return false
  const turn = isRecord(event.data) ? event.data.turn : null
  if (typeof turn !== 'number') return false
  if (event.type === 'turn/start') {
    pendingTurn.turn = turn
    return false
  }
  if (event.type === 'turn/end' && turn === pendingTurn.turn) {
    state.pendingPromptTurns.delete(sessionId)
    return true
  }
  return false
}

function applyFocusedSessionEvent(
  runtime: WorkspaceStoreRuntime,
  frame: Extract<DesktopSessionFrame, { type: 'session/event' }>,
  meta: {
    readonly isChunk: boolean
    readonly presetUpdated: boolean
    readonly sessions: WorkspaceMutableState['snapshot']['sessions']
    readonly awaitingResponseSessionIds: readonly string[]
    readonly reconciledOptimistic:
      Readonly<Record<string, readonly OptimisticUserMessage[]>> | undefined
  },
): void {
  const { state } = runtime
  const snapshot = state.snapshot
  const historyEvents =
    isRecord(snapshot.history) && Array.isArray(snapshot.history.events)
      ? (snapshot.history.events as CanonicalSessionEvent[])
      : []
  const lastLiveSeq = snapshot.liveEvents.at(-1)?.seq ?? -1
  const lastHistorySeq = historyEvents.at(-1)?.seq ?? -1
  const duplicate =
    (frame.event.seq <= lastLiveSeq &&
      snapshot.liveEvents.some(item => item.seq === frame.event.seq)) ||
    (frame.event.seq <= lastHistorySeq && historyEvents.some(item => item.seq === frame.event.seq))
  if (duplicate) {
    if (
      meta.reconciledOptimistic !== undefined ||
      meta.sessions !== snapshot.sessions ||
      meta.awaitingResponseSessionIds !== snapshot.awaitingResponseSessionIds
    ) {
      runtime.commit(
        {
          sessions: meta.sessions,
          awaitingResponseSessionIds: meta.awaitingResponseSessionIds,
          ...(meta.reconciledOptimistic === undefined
            ? {}
            : { optimisticUserMessages: meta.reconciledOptimistic }),
        },
        meta.isChunk,
      )
    }
    return
  }

  acceptSessionCapabilityEvent(runtime, frame.sessionId, frame.event)
  const sessionPermission = meta.presetUpdated
    ? (resolveCurrentPermission(state, frame.sessionId) ?? snapshot.sessionPermission)
    : snapshot.sessionPermission
  let liveEvents = snapshot.liveEvents
  let history = snapshot.history
  const keep = buildSettlementFilter(frame.event)
  if (keep !== null) {
    liveEvents = liveEvents.filter(keep)
    const retained = historyEvents.filter(keep)
    if (retained.length !== historyEvents.length) {
      history = { ...(snapshot.history as object), events: retained }
    }
  }
  const appended = [...liveEvents, frame.event]
  if ((liveEvents.at(-1)?.seq ?? -1) > frame.event.seq) {
    appended.sort((left, right) => left.seq - right.seq)
  }
  runtime.commit(
    {
      sessions: meta.sessions,
      awaitingResponseSessionIds: meta.awaitingResponseSessionIds,
      sessionPermission,
      history,
      liveEvents: appended,
      ...(meta.reconciledOptimistic === undefined
        ? {}
        : { optimisticUserMessages: meta.reconciledOptimistic }),
    },
    meta.isChunk,
  )
}

function handleSessionEventFrame(
  runtime: WorkspaceStoreRuntime,
  frame: Extract<DesktopSessionFrame, { type: 'session/event' }>,
): void {
  const { state } = runtime
  const snapshot = state.snapshot
  const isChunk = frame.event.type === 'assistant/chunk'
  const currentSession = snapshot.sessions.find(item => item.sessionId === frame.sessionId)
  // 流式分片阶段按 2 秒节流刷新 updatedAt，避免 60Hz 克隆整份 sessions 触发侧栏全量失效。
  const shouldBumpUpdatedAt =
    currentSession !== undefined &&
    frame.event.time > currentSession.updatedAt &&
    (!isChunk || frame.event.time - currentSession.updatedAt >= CHUNK_UPDATED_AT_THROTTLE_MS)
  const sessions = shouldBumpUpdatedAt
    ? snapshot.sessions.map(session =>
        session.sessionId !== frame.sessionId
          ? session
          : { ...session, updatedAt: Math.max(session.updatedAt, frame.event.time) },
      )
    : snapshot.sessions

  const completedPendingTurn = trackPendingTurnCompletion(state, frame.sessionId, frame.event)
  const reconciledOptimistic =
    frame.event.type === 'user/message'
      ? reconcileOptimisticUserMessages(snapshot, frame.sessionId, [frame.event])
      : undefined
  const awaitingResponseSessionIds = completedPendingTurn
    ? buildAwaitingResponseIds(snapshot, frame.sessionId, false)
    : snapshot.awaitingResponseSessionIds
  const presetUpdated =
    frame.event.type === 'permission/preset' &&
    isRecord(frame.event.data) &&
    adoptPermissionProjection(state, frame.sessionId, {
      value: { currentValue: frame.event.data.preset },
      seq: frame.event.seq,
    })

  if (frame.sessionId !== snapshot.selectedSessionId) {
    const cachedUpdated = appendEventToBackgroundCache(state, frame.sessionId, frame.event)
    acceptSessionCapabilityEvent(runtime, frame.sessionId, frame.event)
    // 副窗格依赖主快照引用推进，缓存或权限变更时必须发布以防副窗格冻结。
    if (
      cachedUpdated ||
      presetUpdated ||
      reconciledOptimistic !== undefined ||
      sessions !== snapshot.sessions ||
      awaitingResponseSessionIds !== snapshot.awaitingResponseSessionIds
    ) {
      runtime.commit(
        {
          sessions,
          awaitingResponseSessionIds,
          ...(reconciledOptimistic === undefined
            ? {}
            : { optimisticUserMessages: reconciledOptimistic }),
        },
        isChunk,
      )
    }
    return
  }

  applyFocusedSessionEvent(runtime, frame, {
    isChunk,
    presetUpdated,
    sessions,
    awaitingResponseSessionIds,
    reconciledOptimistic,
  })
}

function handleSessionResetFrame(runtime: WorkspaceStoreRuntime): void {
  const { state, hooks } = runtime
  state.historyGeneration += 1
  state.sessionQueues.clear()
  resetHostCapabilities(runtime)
  runtime.commit({
    sessionQueue: EMPTY_DESKTOP_QUEUE_SNAPSHOT,
    pendingInteractions: [],
    awaitingResponseSessionIds: [],
    liveEvents: [],
    optimisticUserMessages: {},
  })
  state.sessionHistories.clear()
  void hooks.refreshSessions()
  if (state.snapshot.hostStatus?.kind === 'ready') void hooks.loadPermissionCatalog()
}

function handleProjectionOrQueueFrame(
  runtime: WorkspaceStoreRuntime,
  frame: Extract<
    DesktopSessionFrame,
    {
      type:
        | 'session/plugin-projections'
        | 'session/permissions'
        | 'session/model-selection'
        | 'session/title'
        | 'session/queue'
    }
  >,
): void {
  const { state } = runtime
  if (frame.type === 'session/plugin-projections') {
    if (state.pluginProjections.apply(frame.sessionId, frame.change)) {
      runtime.commit({
        sessions: state.snapshot.sessions.map(session => attachSessionProjections(state, session)),
      })
    }
    return
  }
  if (frame.type === 'session/permissions') {
    if (!adoptPermissionProjection(state, frame.sessionId, { value: frame.value, seq: frame.seq }))
      return
    runtime.commit(
      frame.sessionId === state.snapshot.selectedSessionId
        ? { sessionPermission: resolveCurrentPermission(state, frame.sessionId) }
        : {},
    )
    return
  }
  if (frame.type === 'session/model-selection') {
    if (
      !adoptModelSelectionProjection(state, frame.sessionId, { value: frame.value, seq: frame.seq })
    ) {
      return
    }
    const effective = state.pendingEffortSelections.get(frame.sessionId) ?? frame.value.next
    const currentModels = state.snapshot.sessionModels
    runtime.commit(
      frame.sessionId === state.snapshot.selectedSessionId
        ? {
            sessionModels:
              currentModels === null ? null : sessionModelsWithSelection(currentModels, effective),
          }
        : {},
    )
    return
  }
  if (frame.type === 'session/title') {
    applySessionTitleProjection(runtime, frame.sessionId, frame.title, frame.seq)
    return
  }
  state.sessionQueues.set(frame.sessionId, frame.queue)
  runtime.commit(
    frame.sessionId === state.snapshot.selectedSessionId ? { sessionQueue: frame.queue } : {},
  )
}

/**
 * 接收经桌面桥转发的 Session 实时帧，分发到对应的投影、队列、交互或流事件处理器。
 * 收到 `session/stream-reset` 时清除旧连接瞬态并重新拉取基线，同时保留本地草稿。
 */
export function acceptSessionFrame(
  runtime: WorkspaceStoreRuntime,
  input: DesktopSessionFrame,
): void {
  const frame = parseDesktopSessionFrame(input)
  if (frame === null) return
  if (frame.type === 'session/stream-reset') {
    handleSessionResetFrame(runtime)
    return
  }
  if (frame.type === 'session/interaction-requested') {
    upsertPendingInteraction(runtime, frame.sessionId, frame.interaction)
    return
  }
  if (frame.type === 'session/interaction-resolved') {
    resolvePendingInteraction(runtime, frame.sessionId, frame.resolution)
    return
  }
  if (frame.type === 'session/subscribed') return
  if (frame.type === 'session/snapshot') {
    handleSessionSnapshotFrame(runtime, frame)
    return
  }
  if (frame.type === 'session/event') {
    handleSessionEventFrame(runtime, frame)
    return
  }
  handleProjectionOrQueueFrame(runtime, frame)
}
