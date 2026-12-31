/**
 * 会话投影、待处理交互与乐观消息对账器：集中维护按会话隔离的模型/权限权威水位、
 * 标题与插件投影合并、待用户交互队列以及发送瞬间的乐观消息对账逻辑。
 * 运行在 renderer；仅操作传入的运行时状态，不持有独立的定时或网络资源。
 */

import {
  isDedicatedProjection,
  parsePluginProjectionChange,
} from '../../../../shared/plugin-projections.ts'
import type {
  DesktopInteractionReceipt,
  DesktopInteractionSubmission,
  DesktopPendingInteraction,
  DesktopSessionFrame,
} from '../../../../shared/session-live.ts'
import type { CanonicalSessionEvent } from '../../../../shared/session-projection.ts'
import { isRecord } from '../../../../shared/validation.ts'
import {
  parseModelSelectionProjection,
  parsePermissionCurrent,
  permissionSelectionFrom,
  sessionModelsWithSelection,
  type ModelSelection,
  type PermissionSelection,
} from '../../domain/session-controls.ts'
import type { SessionSummary } from '../../domain/session.ts'
import {
  imageAttachmentToDataUrl,
  rememberSessionImagePreview,
} from '../../features/conversation/session-image-cache.ts'
import { extractProjectionSeq } from './store-helpers.ts'
import type {
  OptimisticUserMessage,
  SessionControlProjection,
  WorkspaceMutableState,
  WorkspaceSnapshot,
  WorkspaceStoreRuntime,
} from './store-types.ts'

/** 读取或懒初始化指定会话的模型与权限控制投影记录。 */
export function getSessionControls(
  state: WorkspaceMutableState,
  sessionId: string,
): SessionControlProjection {
  let current = state.sessionControlProjections.get(sessionId)
  if (current === undefined) {
    current = {
      model: null,
      modelSeq: -2,
      modelFromSummary: false,
      modelLocalRevision: 0,
      permission: null,
      permissionSeq: -2,
      permissionFromSummary: false,
    }
    state.sessionControlProjections.set(sessionId, current)
  }
  return current
}

/** 按水位与本地修订号合并会话模型选择投影，屏蔽过时的摘要与旧序号帧。 */
export function adoptModelSelectionProjection(
  state: WorkspaceMutableState,
  sessionId: string,
  input: {
    readonly value: unknown
    readonly seq: number
    readonly fromSummary?: boolean
    readonly minRevision?: number
  },
): boolean {
  const current = getSessionControls(state, sessionId)
  // 较早发出的列表或尾页读取晚于本地显式切换返回时，不能把新选模型冲回旧摘要。
  if (input.minRevision !== undefined && current.modelLocalRevision > input.minRevision) {
    return false
  }
  const projection = parseModelSelectionProjection(input.value)
  if (projection === null) return false
  const fromSummary = input.fromSummary === true
  const acceptEqual = !fromSummary && current.modelFromSummary
  if (input.seq < current.modelSeq || (input.seq === current.modelSeq && !acceptEqual)) {
    return false
  }
  current.modelSeq = input.seq
  current.model = projection.next
  current.modelFromSummary = fromSummary
  return true
}

/** 按水位合并会话权限预设投影，确保摘要回填不会倒推已收到的实时权限事件。 */
export function adoptPermissionProjection(
  state: WorkspaceMutableState,
  sessionId: string,
  input: {
    readonly value: unknown
    readonly seq: number
    readonly fromSummary?: boolean
  },
): boolean {
  const current = getSessionControls(state, sessionId)
  const permission = parsePermissionCurrent(input.value)
  if (permission === null) return false
  const fromSummary = input.fromSummary === true
  const acceptEqual = !fromSummary && current.permissionFromSummary
  if (input.seq < current.permissionSeq || (input.seq === current.permissionSeq && !acceptEqual)) {
    return false
  }
  current.permissionSeq = input.seq
  current.permission = permission
  current.permissionFromSummary = fromSummary
  return true
}

/** 记录用户本地主动切换的模型选择，并抬高修订号防止旧摘要回盖。 */
export function recordLocalModelSelection(
  state: WorkspaceMutableState,
  sessionId: string,
  selected: ModelSelection,
): void {
  const controls = getSessionControls(state, sessionId)
  controls.model = selected
  controls.modelFromSummary = false
  controls.modelLocalRevision = ++state.hostFrameRevision
}

/** 取消指定会话在途的推理等级乐观切换状态并推进其代次。 */
export function clearPendingEffortState(state: WorkspaceMutableState, sessionId: string): void {
  const nextGeneration = (state.sessionEffortGenerations.get(sessionId) ?? 0) + 1
  state.sessionEffortGenerations.set(sessionId, nextGeneration)
  state.pendingEffortSelections.delete(sessionId)
  state.confirmedEffortBaselines.delete(sessionId)
}

/** 将会话当前权限值与进程级权限目录合成为控件可用的权限选择模型。 */
export function resolveCurrentPermission(
  state: WorkspaceMutableState,
  sessionId: string | null,
): PermissionSelection | null {
  if (sessionId === null) return null
  return permissionSelectionFrom(
    getSessionControls(state, sessionId).permission,
    state.snapshot.permissionCatalog,
  )
}

/** 更新指定会话的模型与权限控件视图状态；当前聚焦会话直写快照，后台会话写回缓存。 */
export function updateSessionViewPatch(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  patch: Partial<
    Pick<
      WorkspaceSnapshot,
      | 'sessionModels'
      | 'sessionModelsError'
      | 'loadingSessionModels'
      | 'selectingSessionModel'
      | 'switchingPermissionPreset'
    >
  >,
): void {
  if (runtime.getSnapshot().selectedSessionId === sessionId) {
    runtime.commit(patch)
    return
  }
  const previous = runtime.state.sessionViews.get(sessionId)
  runtime.state.sessionViews.set(sessionId, {
    activeView: 'conversation',
    sessionModels: null,
    ...previous,
    ...patch,
  })
  runtime.commit({})
}

/** 在列表刷新完成后生成模型与权限控件快照补丁。 */
export function buildSessionControlsPatchForRead(
  state: WorkspaceMutableState,
  selectedSessionId: string | null,
  sessionChanged: boolean,
): Partial<WorkspaceSnapshot> {
  if (sessionChanged) {
    return {
      sessionModels: null,
      sessionPermission: resolveCurrentPermission(state, selectedSessionId),
      loadingSessionModels: false,
      selectingSessionModel: false,
      switchingPermissionPreset: false,
      sessionModelsError: null,
    }
  }
  if (selectedSessionId === null) return {}
  const selectedModel =
    state.pendingEffortSelections.get(selectedSessionId) ??
    getSessionControls(state, selectedSessionId).model
  const currentModels = state.snapshot.sessionModels
  return {
    sessionModels:
      currentModels === null ? null : sessionModelsWithSelection(currentModels, selectedModel),
    sessionPermission: resolveCurrentPermission(state, selectedSessionId),
  }
}

/** 吸收来自列表摘要或历史尾页的插件投影快照基线。 */
export function adoptPluginProjectionBaseline(
  state: WorkspaceMutableState,
  sessionId: string,
  value: unknown,
): void {
  if (!isRecord(value)) return
  const change = parsePluginProjectionChange({
    ...value,
    kind: 'snapshot',
    asOfSeq: extractProjectionSeq(value),
  })
  if (change !== null) state.pluginProjections.apply(sessionId, change)
}

/** 将独立的标题投影与插件投影合并回会话摘要对象，不保留过期的模型与权限副本。 */
export function attachSessionProjections(
  state: WorkspaceMutableState,
  session: SessionSummary,
): SessionSummary {
  const projection = state.sessionTitleProjections.get(session.sessionId)
  const plugins = state.pluginProjections.read(session.sessionId)
  if (projection === undefined && plugins === undefined && session.projections === undefined) {
    return session
  }
  const extraOmitted = Object.keys(session.projections?.values ?? {}).filter(
    key => !isDedicatedProjection(key),
  ).length
  return {
    ...session,
    projections: {
      ...session.projections,
      asOfSeq: Math.max(
        session.projections?.asOfSeq ?? -1,
        projection?.seq ?? -1,
        plugins?.asOfSeq ?? -1,
      ),
      // 控制投影由 sessionControlProjections 单独维护水位，不再随插件投影保留旧副本。
      values: {
        ...plugins?.values,
        ...(projection === undefined ? {} : { title: projection.title }),
      },
      omitted: plugins?.omitted ?? (session.projections?.omitted ?? 0) + extraOmitted,
    },
  }
}

/** 应用会话标题投影并刷新快照中的会话摘要列表。 */
export function applySessionTitleProjection(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  title: string,
  seq: number,
): void {
  const { state } = runtime
  const current = state.sessionTitleProjections.get(sessionId)
  if (current !== undefined && current.seq > seq) return
  state.sessionTitleProjections.set(sessionId, { seq, title })
  runtime.commit({
    sessions: state.snapshot.sessions.map(session =>
      session.sessionId === sessionId ? attachSessionProjections(state, session) : session,
    ),
  })
}

/** 返回指定会话当前待处理的交互列表，审批请求固定排在提问前面。 */
export function listPendingInteractionsFor(
  state: WorkspaceMutableState,
  sessionId: string | null,
): DesktopPendingInteraction[] {
  if (sessionId === null) return []
  const interactions = [...(state.sessionInteractions.get(sessionId)?.values() ?? [])]
  return interactions.toSorted(
    (left, right) => Number(left.kind !== 'approval') - Number(right.kind !== 'approval'),
  )
}

/** 生成按会话 ID 索引的待处理交互快照字典，供侧栏和标签页显示角标。 */
export function buildPendingInteractionsBySession(
  state: WorkspaceMutableState,
): Readonly<Record<string, readonly DesktopPendingInteraction[]>> {
  const result: Record<string, readonly DesktopPendingInteraction[]> = {}
  for (const sessionId of state.sessionInteractions.keys()) {
    const list = listPendingInteractionsFor(state, sessionId)
    if (list.length > 0) result[sessionId] = list
  }
  return result
}

/** 写入或更新某会话的待用户交互请求，并同步发布快照。 */
export function upsertPendingInteraction(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  interaction: DesktopPendingInteraction,
): void {
  const { state } = runtime
  const current =
    state.sessionInteractions.get(sessionId) ?? new Map<string, DesktopPendingInteraction>()
  current.set(interaction.key, interaction)
  state.sessionInteractions.set(sessionId, current)
  const pendingInteractionsBySession = buildPendingInteractionsBySession(state)
  if (state.snapshot.selectedSessionId === sessionId) {
    runtime.commit({
      pendingInteractions: listPendingInteractionsFor(state, sessionId),
      pendingInteractionsBySession,
    })
    return
  }
  runtime.commit({ pendingInteractionsBySession })
}

/** 按 Host 返回的收口帧移除对应会话的待处理交互，并同步发布快照。 */
export function resolvePendingInteraction(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  resolution: Extract<DesktopSessionFrame, { type: 'session/interaction-resolved' }>['resolution'],
): void {
  const { state } = runtime
  const current = state.sessionInteractions.get(sessionId)
  if (current === undefined) return
  if (resolution.kind === 'question') {
    current.delete(resolution.key)
  } else {
    for (const [key, interaction] of current) {
      if (interaction.kind === 'approval' && interaction.approvalId === resolution.approvalId) {
        current.delete(key)
      }
    }
  }
  if (current.size === 0) state.sessionInteractions.delete(sessionId)
  const pendingInteractionsBySession = buildPendingInteractionsBySession(state)
  if (state.snapshot.selectedSessionId === sessionId) {
    runtime.commit({
      pendingInteractions: listPendingInteractionsFor(state, sessionId),
      pendingInteractionsBySession,
    })
    return
  }
  runtime.commit({ pendingInteractionsBySession })
}

/**
 * 向桌面桥提交用户对待处理审批或提问的答复。
 * 若主进程回复 `not-pending`，立即清理本地残留交互项。
 * @throws 当前桌面桥未实现 `interactions` 通道时抛出中文错误。
 */
export async function respondPendingInteraction(
  runtime: WorkspaceStoreRuntime,
  submission: DesktopInteractionSubmission,
): Promise<DesktopInteractionReceipt> {
  const { state, bridge } = runtime
  const pending = state.sessionInteractions.get(submission.sessionId)?.get(submission.key)
  if (pending === undefined) return { accepted: false, reason: 'not-pending' }
  if (bridge.interactions === undefined) throw new Error('当前桌面桥不支持回答交互请求')
  const receipt = await bridge.interactions.respond(submission)
  if (!receipt.accepted && receipt.reason === 'not-pending') {
    const current = state.sessionInteractions.get(submission.sessionId)
    current?.delete(submission.key)
    if (current?.size === 0) state.sessionInteractions.delete(submission.sessionId)
    const pendingInteractionsBySession = buildPendingInteractionsBySession(state)
    if (state.snapshot.selectedSessionId === submission.sessionId) {
      runtime.commit({
        pendingInteractions: listPendingInteractionsFor(state, submission.sessionId),
        pendingInteractionsBySession,
      })
    } else {
      runtime.commit({ pendingInteractionsBySession })
    }
  }
  return receipt
}

/** 将新的乐观用户消息追加到对应会话列表，返回新字典供快照发布。 */
export function appendOptimisticUserMessage(
  snapshot: WorkspaceSnapshot,
  entry: OptimisticUserMessage,
): Readonly<Record<string, readonly OptimisticUserMessage[]>> {
  const current = snapshot.optimisticUserMessages ?? {}
  const existing = current[entry.sessionId] ?? []
  return {
    ...current,
    [entry.sessionId]: [...existing, entry],
  }
}

/** 移除指定会话中发送失败或已失效的乐观用户消息条目。 */
export function removeOptimisticUserMessage(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  clientId: string,
): void {
  const current = runtime.getSnapshot().optimisticUserMessages
  const existing = current?.[sessionId]
  if (!existing || existing.length === 0) return
  const nextList = existing.filter(item => item.clientId !== clientId)
  if (nextList.length === existing.length) return
  const nextMap = { ...current }
  if (nextList.length === 0) delete nextMap[sessionId]
  else nextMap[sessionId] = nextList
  runtime.commit({ optimisticUserMessages: nextMap })
}

function extractDurableImageIds(event: CanonicalSessionEvent): string[] {
  if (!isRecord(event.data) || !Array.isArray(event.data.content)) return []
  const ids: string[] = []
  for (const block of event.data.content) {
    if (
      isRecord(block) &&
      block.type === 'image' &&
      isRecord(block.attachment) &&
      typeof block.attachment.attachmentId === 'string'
    ) {
      ids.push(block.attachment.attachmentId)
    }
  }
  return ids
}

function cacheReconciledImagePreviews(
  sessionId: string,
  matched: OptimisticUserMessage,
  event: CanonicalSessionEvent,
): void {
  if (matched.images.length === 0) return
  const durableIds = extractDurableImageIds(event)
  durableIds.forEach((attachmentId, index) => {
    const optimisticImage = matched.images[index]
    if (optimisticImage) {
      rememberSessionImagePreview(
        sessionId,
        attachmentId,
        imageAttachmentToDataUrl(optimisticImage),
      )
    }
  })
}

function isDirectUserMessageEvent(event: CanonicalSessionEvent): boolean {
  if (event.type !== 'user/message' || !isRecord(event.data)) return false
  return !isRecord(event.data.source) || event.data.source.kind === 'user'
}

/**
 * 将已落盘的 `user/message` 事件与本地乐观消息队列对账，移除已确认条目并衔接图片预览缓存。
 * 若队列无变化返回 `undefined`，避免构造多余快照对象。
 */
export function reconcileOptimisticUserMessages(
  snapshot: WorkspaceSnapshot,
  sessionId: string,
  events: readonly CanonicalSessionEvent[],
): Readonly<Record<string, readonly OptimisticUserMessage[]>> | undefined {
  const current = snapshot.optimisticUserMessages
  const pending = current?.[sessionId]
  if (!pending || pending.length === 0 || events.length === 0) return undefined
  const userEvents = events.filter(isDirectUserMessageEvent)
  if (userEvents.length === 0) return undefined

  const remaining = [...pending]
  let changed = false
  for (const event of userEvents) {
    const matchIndex = remaining.findIndex(item => event.seq > item.afterSeq)
    if (matchIndex < 0) continue
    const [matched] = remaining.splice(matchIndex, 1)
    changed = true
    if (matched) cacheReconciledImagePreviews(sessionId, matched, event)
  }
  if (!changed) return undefined

  const nextMap = { ...current }
  if (remaining.length === 0) delete nextMap[sessionId]
  else nextMap[sessionId] = remaining
  return nextMap
}
