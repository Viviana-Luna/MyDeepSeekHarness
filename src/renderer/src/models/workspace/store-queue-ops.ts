/**
 * 会话待发队列操作与撤回编辑模块：支持编辑、移除、插队、重排排队消息，
 * 以及将排队消息连同图片附件安全撤回至输入框草稿。
 * 运行在 renderer；撤回期间按会话串行加锁，不持有外部长连接。
 */

import {
  DESKTOP_IMAGE_ATTACHMENT_MAX_COUNT,
  DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES,
  type DesktopImageAttachment,
} from '../../../../shared/image-attachments.ts'
import {
  DESKTOP_QUEUE_EDIT_MAX_BYTES,
  DESKTOP_QUEUE_PREVIEW_LIMIT,
  EMPTY_DESKTOP_QUEUE_SNAPSHOT,
  type DesktopQueueSnapshot,
  type DesktopQueuedImageRef,
  type DesktopQueuedMessage,
  type DesktopSessionQueueAction,
} from '../../../../shared/session-live.ts'
import { setSessionScopedError } from './store-engine.ts'
import { formatStoreError, runSequentially } from './store-helpers.ts'
import type { WorkspaceStoreRuntime } from './store-types.ts'

const RECALL_IMAGE_DATA_URL_PATTERN =
  /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/u

function queueSnapshotFor(runtime: WorkspaceStoreRuntime, sessionId: string): DesktopQueueSnapshot {
  const cached = runtime.state.sessionQueues.get(sessionId)
  if (cached !== undefined) return cached
  const snapshot = runtime.getSnapshot()
  return snapshot.selectedSessionId === sessionId
    ? snapshot.sessionQueue
    : EMPTY_DESKTOP_QUEUE_SNAPSHOT
}

function validateRecallImageBudget(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  incoming: readonly DesktopImageAttachment[],
): string | null {
  if (incoming.length === 0) return null
  const existing = runtime.getSnapshot().sessionAttachments[sessionId] ?? []
  if (existing.length + incoming.length > DESKTOP_IMAGE_ATTACHMENT_MAX_COUNT) {
    return `输入框图片数量将超过上限（最多 ${String(DESKTOP_IMAGE_ATTACHMENT_MAX_COUNT)} 张），请先发送或移除部分图片`
  }
  const totalBytes = [...existing, ...incoming].reduce((sum, item) => sum + item.bytes, 0)
  if (totalBytes > DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES) {
    return `输入框图片总大小将超过 ${String(DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES / (1024 * 1024))} MB 上限`
  }
  return null
}

function decodeBase64ByteLength(base64: string): number {
  let padding = 0
  if (base64.endsWith('==')) padding = 2
  else if (base64.endsWith('=')) padding = 1
  return Math.max(1, Math.floor((base64.length * 3) / 4) - padding)
}

async function loadQueuedRecallImages(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  imageRefs: readonly DesktopQueuedImageRef[],
): Promise<DesktopImageAttachment[]> {
  const restored: DesktopImageAttachment[] = []
  await runSequentially(imageRefs, async ref => {
    const hasMeta =
      ref.mediaType !== undefined &&
      ref.width !== undefined &&
      ref.height !== undefined &&
      ref.bytes !== undefined
    const request = hasMeta
      ? {
          sessionId,
          attachmentId: ref.attachmentId,
          attachment: {
            attachmentId: ref.attachmentId,
            mediaType: ref.mediaType,
            width: ref.width,
            height: ref.height,
            bytes: ref.bytes,
            ...(ref.name ? { name: ref.name } : {}),
          },
        }
      : { sessionId, attachmentId: ref.attachmentId }
    const rawUrl = await runtime.bridge.host.call('getSessionAttachment', request)
    const parsed = typeof rawUrl === 'string' ? RECALL_IMAGE_DATA_URL_PATTERN.exec(rawUrl) : null
    if (parsed === null) {
      throw new Error(`无法读取排队消息中的图片附件「${ref.name}」`)
    }
    const mediaType = parsed[1] as DesktopImageAttachment['mediaType']
    const base64 = parsed[2]!
    restored.push({
      name: ref.name,
      mediaType,
      base64,
      bytes: ref.bytes ?? decodeBase64ByteLength(base64),
    })
  })
  return restored
}

function commitRemovedQueueItem(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  itemId: string,
): void {
  const current = queueSnapshotFor(runtime, sessionId)
  const nextItems = current.items.filter(queueItem => queueItem.id !== itemId)
  const totalCount = Math.max(0, current.totalCount - 1)
  const omittedCount = Math.max(0, totalCount - nextItems.length)
  const next: DesktopQueueSnapshot = {
    items: nextItems,
    totalCount,
    omittedCount,
    truncated: omittedCount > 0,
  }
  runtime.state.sessionQueues.set(sessionId, next)
  if (runtime.getSnapshot().selectedSessionId === sessionId) {
    runtime.commit({ sessionQueue: next })
  }
}

function applyRecalledQueuePayload(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  recallText: string,
  restoredImages: readonly DesktopImageAttachment[],
): void {
  const snapshot = runtime.getSnapshot()
  const currentDraft = snapshot.sessionDrafts[sessionId] ?? ''
  let nextDraft = currentDraft
  if (recallText !== '') {
    nextDraft = currentDraft === '' ? recallText : `${recallText}\n${currentDraft}`
  }
  const sessionDrafts = { ...snapshot.sessionDrafts }
  if (nextDraft === '') delete sessionDrafts[sessionId]
  else sessionDrafts[sessionId] = nextDraft

  const budgetError = validateRecallImageBudget(runtime, sessionId, restoredImages)
  const canAttachImages = restoredImages.length > 0 && budgetError === null
  const nextAttachments = canAttachImages
    ? [...(snapshot.sessionAttachments[sessionId] ?? []), ...restoredImages]
    : (snapshot.sessionAttachments[sessionId] ?? [])
  runtime.commit({
    sessionDrafts,
    ...(canAttachImages
      ? {
          sessionAttachments: {
            ...snapshot.sessionAttachments,
            [sessionId]: nextAttachments,
          },
        }
      : {}),
    ...(snapshot.selectedSessionId === sessionId ? { error: budgetError } : {}),
  })
}

function canExecuteQueueAction(
  item: DesktopQueuedMessage | undefined,
  action: DesktopSessionQueueAction,
): boolean {
  if (item === undefined || item.placement === 'context') return false
  if (action.kind === 'reorder') {
    return (
      item.placement === 'queued' &&
      Number.isSafeInteger(action.targetIndex) &&
      action.targetIndex >= 0
    )
  }
  if (action.kind === 'edit') {
    const editText = action.content[0].text
    return (
      item.edit.kind === 'editable-text' &&
      editText.trim() !== '' &&
      new TextEncoder().encode(editText).byteLength <= DESKTOP_QUEUE_EDIT_MAX_BYTES
    )
  }
  return true
}

function reorderQueuedItems(
  items: readonly DesktopQueuedMessage[],
  itemId: string,
  rawTargetIndex: number,
): readonly DesktopQueuedMessage[] {
  const queuedOnly = items.filter(queueItem => queueItem.placement === 'queued')
  const fromIndex = queuedOnly.findIndex(queueItem => queueItem.id === itemId)
  const targetIndex = Math.min(rawTargetIndex, queuedOnly.length - 1)
  if (fromIndex < 0 || targetIndex < 0 || fromIndex === targetIndex) return items
  const reorderedQueued = [...queuedOnly]
  const [moved] = reorderedQueued.splice(fromIndex, 1)
  if (moved !== undefined) reorderedQueued.splice(targetIndex, 0, moved)
  let cursor = 0
  return items.map(queueItem =>
    queueItem.placement === 'queued' ? (reorderedQueued[cursor++] ?? queueItem) : queueItem,
  )
}

function applyQueueActionToItems(
  items: readonly DesktopQueuedMessage[],
  itemId: string,
  action: DesktopSessionQueueAction,
): readonly DesktopQueuedMessage[] {
  if (action.kind === 'edit') {
    const text = action.content[0].text
    const trimmed = text.trim()
    return items.map(queueItem =>
      queueItem.id === itemId
        ? {
            ...queueItem,
            preview: trimmed.slice(0, DESKTOP_QUEUE_PREVIEW_LIMIT),
            previewTruncated: trimmed.length > DESKTOP_QUEUE_PREVIEW_LIMIT,
            edit: { kind: 'editable-text' as const, text },
          }
        : queueItem,
    )
  }
  if (action.kind === 'steer') {
    return items.map(queueItem =>
      queueItem.id === itemId ? { ...queueItem, placement: 'steering' as const } : queueItem,
    )
  }
  if (action.kind === 'reorder') {
    return reorderQueuedItems(items, itemId, action.targetIndex)
  }
  return items.filter(queueItem => queueItem.id !== itemId)
}

/**
 * 向运行核心提交待发队列条目的编辑、插队、重排或移除动作，并在成功后同步本地队列快照。
 */
export async function updateSessionQueue(
  runtime: WorkspaceStoreRuntime,
  itemId: string,
  action: DesktopSessionQueueAction,
  sessionId = runtime.getSnapshot().selectedSessionId,
): Promise<boolean> {
  const snapshot = runtime.getSnapshot()
  const item =
    sessionId === null
      ? undefined
      : queueSnapshotFor(runtime, sessionId).items.find(candidate => candidate.id === itemId)
  if (
    sessionId === null ||
    itemId === '' ||
    snapshot.queueUpdatingIds.includes(itemId) ||
    !canExecuteQueueAction(item, action)
  ) {
    return false
  }

  runtime.commit({ queueUpdatingIds: [...snapshot.queueUpdatingIds, itemId], error: null })
  try {
    await runtime.bridge.host.call('updateSessionQueue', { sessionId, itemId, action })
    const current = queueSnapshotFor(runtime, sessionId)
    const nextItems = applyQueueActionToItems(current.items, itemId, action)
    const totalCount =
      action.kind === 'remove' ? Math.max(0, current.totalCount - 1) : current.totalCount
    const omittedCount = Math.max(0, totalCount - nextItems.length)
    const next: DesktopQueueSnapshot = {
      items: nextItems,
      totalCount,
      omittedCount,
      truncated: omittedCount > 0,
    }
    runtime.state.sessionQueues.set(sessionId, next)
    if (runtime.getSnapshot().selectedSessionId === sessionId) {
      runtime.commit({ sessionQueue: next })
    }
    return true
  } catch (error) {
    setSessionScopedError(runtime, sessionId, formatStoreError(error))
    return false
  } finally {
    runtime.commit({
      queueUpdatingIds: runtime.getSnapshot().queueUpdatingIds.filter(id => id !== itemId),
    })
  }
}

/**
 * 将待发队列中的单条消息撤回并连同文字与图片附件回填至输入框重新编辑。
 * 在单会话串行锁内依次完成拉图、容量复核与远端移除，防止并发撤回超限或拉取失败丢消息。
 */
export async function recallSessionQueueItem(
  runtime: WorkspaceStoreRuntime,
  itemId: string,
  sessionId = runtime.getSnapshot().selectedSessionId,
): Promise<boolean> {
  const { state, bridge } = runtime
  const snapshot = state.snapshot
  if (
    sessionId === null ||
    itemId === '' ||
    snapshot.queueUpdatingIds.includes(itemId) ||
    state.recallingQueueSessions.has(sessionId)
  ) {
    return false
  }
  const item = queueSnapshotFor(runtime, sessionId).items.find(candidate => candidate.id === itemId)
  if (
    item === undefined ||
    item.placement !== 'queued' ||
    (item.recallable !== true && item.edit.kind !== 'editable-text')
  ) {
    return false
  }

  const fallbackText = item.edit.kind === 'editable-text' ? item.edit.text : ''
  const recallText = item.recallText ?? fallbackText
  const imageRefs = item.recallImages ?? []
  const existingImages = snapshot.sessionAttachments[sessionId] ?? []
  if (existingImages.length + imageRefs.length > DESKTOP_IMAGE_ATTACHMENT_MAX_COUNT) {
    setSessionScopedError(
      runtime,
      sessionId,
      `输入框图片数量将超过上限（最多 ${String(DESKTOP_IMAGE_ATTACHMENT_MAX_COUNT)} 张），请先发送或移除部分图片`,
    )
    return false
  }

  const hostGeneration = state.hostGeneration
  state.recallingQueueSessions.add(sessionId)
  runtime.commit({
    queueUpdatingIds: [...snapshot.queueUpdatingIds, itemId],
    ...(snapshot.selectedSessionId === sessionId ? { error: null } : {}),
  })
  try {
    const restoredImages =
      imageRefs.length > 0 ? await loadQueuedRecallImages(runtime, sessionId, imageRefs) : []
    const sessionStillPresent = state.snapshot.sessions.some(
      candidate => candidate.sessionId === sessionId,
    )
    if (hostGeneration !== state.hostGeneration || !sessionStillPresent) return false

    // 远端移除前基于最新附件快照复核数量与字节上限，避免等待期间粘贴图片导致超限。
    const budgetError = validateRecallImageBudget(runtime, sessionId, restoredImages)
    if (budgetError !== null) {
      setSessionScopedError(runtime, sessionId, budgetError)
      return false
    }
    await bridge.host.call('updateSessionQueue', {
      sessionId,
      itemId,
      action: { kind: 'remove' },
    })
    if (hostGeneration !== state.hostGeneration) return false
    commitRemovedQueueItem(runtime, sessionId, itemId)
    applyRecalledQueuePayload(runtime, sessionId, recallText, restoredImages)
    return true
  } catch (error) {
    if (hostGeneration === state.hostGeneration) {
      setSessionScopedError(runtime, sessionId, formatStoreError(error))
    }
    return false
  } finally {
    state.recallingQueueSessions.delete(sessionId)
    runtime.commit({
      queueUpdatingIds: runtime.getSnapshot().queueUpdatingIds.filter(id => id !== itemId),
    })
  }
}
