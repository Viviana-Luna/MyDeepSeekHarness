/**
 * 会话历史加载与向前分页模块：负责加载单会话最新尾页历史、合并尾页投影与乐观消息对账，
 * 以及校验连续性后按页前插更早历史事件。
 * 运行在 renderer；受 `historyGeneration` 与 `hostGeneration` 代次保护，不持有外部长连接。
 */

import { normalizeSessionEvents } from '../../../../shared/session-projection.ts'
import { isRecord } from '../../../../shared/validation.ts'
import { sessionModelsWithSelection } from '../../domain/session-controls.ts'
import type { SessionSummary } from '../../domain/session.ts'
import {
  extractProjectionSeq,
  extractRawProjections,
  formatStoreError,
  hasMoreHistory,
  mergeHistoryPages,
  mergeHistoryTail,
  reachesCurrentHistoryHead,
} from './store-helpers.ts'
import {
  adoptModelSelectionProjection,
  adoptPermissionProjection,
  adoptPluginProjectionBaseline,
  applySessionTitleProjection,
  attachSessionProjections,
  getSessionControls,
  reconcileOptimisticUserMessages,
  resolveCurrentPermission,
} from './store-projections.ts'
import { SESSION_HISTORY_PAGE_SIZE, type WorkspaceStoreRuntime } from './store-types.ts'

function applyLoadedPageProjections(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  page: unknown,
  baselineRevision: number,
): {
  readonly applyModelSelection: boolean
  readonly historyTitle: string | null
  readonly seq: number
} {
  const { state } = runtime
  // 只吸收本次尾页实际携带的投影，避免 mergeHistoryTail 继承旧历史里的过期投影。
  const pageProjections = extractRawProjections(page)
  const seq = pageProjections === null ? -1 : extractProjectionSeq(pageProjections)
  if (pageProjections === null) {
    return { applyModelSelection: false, historyTitle: null, seq }
  }
  adoptPluginProjectionBaseline(state, sessionId, pageProjections)
  adoptPermissionProjection(state, sessionId, {
    value: pageProjections,
    seq,
    fromSummary: true,
  })
  const historyTitle =
    isRecord(pageProjections.values) && typeof pageProjections.values.title === 'string'
      ? pageProjections.values.title
      : null
  const applyModelSelection = adoptModelSelectionProjection(state, sessionId, {
    value: pageProjections,
    seq,
    fromSummary: true,
    minRevision: baselineRevision,
  })
  return { applyModelSelection, historyTitle, seq }
}

/** 加载当前选中会话的最新一页历史，并合并尾页投影与乐观消息对账。 */
export async function loadSession(
  runtime: WorkspaceStoreRuntime,
  session: SessionSummary,
  throughSeq?: number,
): Promise<void> {
  const { state, bridge } = runtime
  if (state.snapshot.selectedSessionId !== session.sessionId) return
  const generation = ++state.historyGeneration
  const baselineRevision = state.hostFrameRevision
  const cached = state.sessionHistories.get(session.sessionId)
  runtime.commit({
    loadingHistory: cached === undefined,
    loadingOlderHistory: false,
    historyHasMore: cached?.historyHasMore ?? false,
    history: cached?.history ?? null,
    liveEvents: cached?.liveEvents ?? [],
    sessionPermission: resolveCurrentPermission(state, session.sessionId),
    historyError: null,
  })
  try {
    const page = await bridge.host.call('loadSessionPage', {
      sessionId: session.sessionId,
      throughSeq: throughSeq ?? session.projections?.asOfSeq ?? 0,
      maxMessages: SESSION_HISTORY_PAGE_SIZE,
    })
    if (
      generation !== state.historyGeneration ||
      state.snapshot.selectedSessionId !== session.sessionId
    ) {
      return
    }
    const history = mergeHistoryTail(state.snapshot.history, page)
    const normalizedEvents = normalizeSessionEvents(history)
    const persistedSeqs = new Set(normalizedEvents.map(event => event.seq))
    const reconciledOptimistic = reconcileOptimisticUserMessages(
      state.snapshot,
      session.sessionId,
      normalizedEvents,
    )
    const projected = applyLoadedPageProjections(runtime, session.sessionId, page, baselineRevision)
    const currentModels = state.snapshot.sessionModels
    const updatedModels =
      projected.applyModelSelection && currentModels !== null
        ? sessionModelsWithSelection(
            currentModels,
            state.pendingEffortSelections.get(session.sessionId) ??
              getSessionControls(state, session.sessionId).model,
          )
        : currentModels

    runtime.commit({
      history,
      sessions: state.snapshot.sessions.map(item => attachSessionProjections(state, item)),
      liveEvents: state.snapshot.liveEvents.filter(event => !persistedSeqs.has(event.seq)),
      historyHasMore: hasMoreHistory(history),
      ...(reconciledOptimistic === undefined
        ? {}
        : { optimisticUserMessages: reconciledOptimistic }),
      sessionModels: updatedModels,
      sessionPermission: resolveCurrentPermission(state, session.sessionId),
      loadingHistory: false,
    })
    if (projected.historyTitle !== null && projected.historyTitle !== '') {
      applySessionTitleProjection(runtime, session.sessionId, projected.historyTitle, projected.seq)
    }
  } catch (error) {
    if (
      generation !== state.historyGeneration ||
      state.snapshot.selectedSessionId !== session.sessionId
    ) {
      return
    }
    runtime.commit({ loadingHistory: false, historyError: formatStoreError(error) })
  }
}

/** 向前加载指定会话更早的一页历史，校验序号连续性并防重入、防跨会话覆盖。 */
export async function loadOlderHistory(
  runtime: WorkspaceStoreRuntime,
  sessionId = runtime.getSnapshot().selectedSessionId,
): Promise<boolean> {
  const { state, bridge } = runtime
  if (sessionId === null || state.pagingSessions.has(sessionId)) return false
  const view = runtime.sessionSnapshot(sessionId)
  if (view.loadingHistory || !view.historyHasMore) return false
  const firstSeq = normalizeSessionEvents(view.history)[0]?.seq
  if (firstSeq === undefined || firstSeq <= 0) return false

  const hostGeneration = state.hostGeneration
  const generation = state.historyGeneration
  const wasFocused = sessionId === state.snapshot.selectedSessionId
  state.pagingSessions.add(sessionId)
  state.historyErrors.delete(sessionId)
  runtime.commit(
    sessionId === state.snapshot.selectedSessionId
      ? { loadingOlderHistory: true, historyError: null }
      : {},
  )
  try {
    const older = await bridge.host.call('loadSessionPage', {
      sessionId,
      throughSeq: firstSeq - 1,
      beforeSeq: firstSeq,
      maxMessages: SESSION_HISTORY_PAGE_SIZE,
    })
    if (
      hostGeneration !== state.hostGeneration ||
      (!state.snapshot.openedSessionIds.includes(sessionId) &&
        !state.observedSessionCounts.has(sessionId)) ||
      (wasFocused && generation !== state.historyGeneration)
    ) {
      return false
    }
    const current = runtime.sessionSnapshot(sessionId)
    if (normalizeSessionEvents(current.history)[0]?.seq !== firstSeq) return false
    const events = normalizeSessionEvents(older)
    const hasEarlier = events.some(event => event.seq < firstSeq)
    if (hasEarlier && !reachesCurrentHistoryHead(events, firstSeq)) {
      throw new Error('更早历史页与当前会话窗口不连续，请重试加载。')
    }
    const history = hasEarlier ? mergeHistoryPages(current.history, older) : current.history
    const more = hasEarlier && hasMoreHistory(older)
    state.sessionHistories.set(sessionId, {
      history,
      liveEvents: current.liveEvents,
      historyHasMore: more,
    })
    runtime.commit(
      sessionId === state.snapshot.selectedSessionId ? { history, historyHasMore: more } : {},
    )
    return hasEarlier
  } catch (error) {
    if (hostGeneration !== state.hostGeneration) return false
    const message = formatStoreError(error)
    state.historyErrors.set(sessionId, message)
    runtime.commit(sessionId === state.snapshot.selectedSessionId ? { historyError: message } : {})
    return false
  } finally {
    state.pagingSessions.delete(sessionId)
    runtime.commit(
      sessionId === state.snapshot.selectedSessionId ? { loadingOlderHistory: false } : {},
    )
  }
}
