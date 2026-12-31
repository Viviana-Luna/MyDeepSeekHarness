/**
 * 输入区草稿与多模态附件管理模块：负责按会话隔离的草稿静默/广播写入、
 * 图片附件选择与导入校验、参考文件夹附加、普通文件顺序上传与失败重试。
 * 运行在 renderer；持有待上传文件的内存 File 引用映射，在移除或销毁时释放。
 */

import {
  DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS,
  type DesktopFolderAttachment,
} from '../../../../shared/chat-assets.ts'
import {
  DESKTOP_IMAGE_ATTACHMENT_MAX_COUNT,
  DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES,
  type DesktopDroppedImage,
  type DesktopImageAttachment,
} from '../../../../shared/image-attachments.ts'
import { isRecord } from '../../../../shared/validation.ts'
import { setCommandExecutionState } from './store-engine.ts'
import { formatStoreError, runSequentially } from './store-helpers.ts'
import type { SessionFileAttachment, WorkspaceStoreRuntime } from './store-types.ts'

const MAX_COMBINED_ATTACHMENTS = 16
const MAX_UPLOAD_FILE_BYTES = 47 * 1024 * 1024
const BASE64_CHUNK_BYTES = 32_768

/** 更新指定会话的输入草稿并清除已结束的命令提示与当前错误。 */
export function setSessionDraft(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  text: string,
): void {
  if (sessionId === '') return
  const { state } = runtime
  const sessionDrafts = { ...state.snapshot.sessionDrafts }
  if (text === '') delete sessionDrafts[sessionId]
  else sessionDrafts[sessionId] = text
  const execution = state.commandExecutions.get(sessionId)
  if (execution?.phase === 'success' || execution?.phase === 'error') {
    setCommandExecutionState(runtime, sessionId, null)
  }
  runtime.commit({
    sessionDrafts,
    ...(state.snapshot.selectedSessionId === sessionId ? { error: null } : {}),
  })
}

/**
 * 静默更新输入草稿而不触发全局订阅广播，避免高频打字导致整树重渲染；
 * 存在待清除的错误提示或终态命令回执时自动回退到正常广播路径。
 */
export function setSessionDraftQuiet(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  text: string,
): void {
  if (sessionId === '') return
  const { state } = runtime
  const execution = state.commandExecutions.get(sessionId)
  const needsClearExecution = execution?.phase === 'success' || execution?.phase === 'error'
  const needsClearError =
    state.snapshot.selectedSessionId === sessionId && state.snapshot.error !== null
  if (needsClearExecution || needsClearError) {
    setSessionDraft(runtime, sessionId, text)
    return
  }
  const sessionDrafts = { ...state.snapshot.sessionDrafts }
  if (text === '') delete sessionDrafts[sessionId]
  else sessionDrafts[sessionId] = text
  runtime.replaceQuiet({ sessionDrafts })
}

/** 更新新建会话欢迎态的输入草稿并清空当前错误。 */
export function setNewSessionDraft(runtime: WorkspaceStoreRuntime, text: string): void {
  if (runtime.getSnapshot().newSessionProjectId === null) return
  runtime.commit({ newSessionDraft: text, error: null })
}

/** 静默更新新建会话草稿；当前存在错误提示时回退为广播路径以清除错误条。 */
export function setNewSessionDraftQuiet(runtime: WorkspaceStoreRuntime, text: string): void {
  const snapshot = runtime.getSnapshot()
  if (snapshot.newSessionProjectId === null) return
  if (snapshot.error !== null) {
    setNewSessionDraft(runtime, text)
    return
  }
  runtime.replaceQuiet({ newSessionDraft: text })
}

/** 清空指定会话的输入草稿；提供 `submittedText` 时仅在草稿尚未被继续修改时才清理。 */
export function clearSessionDraft(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  submittedText?: string,
): void {
  const snapshot = runtime.getSnapshot()
  const current = snapshot.sessionDrafts[sessionId]
  if (current === undefined || (submittedText !== undefined && current !== submittedText)) return
  const sessionDrafts = { ...snapshot.sessionDrafts }
  delete sessionDrafts[sessionId]
  runtime.commit({
    sessionDrafts,
    ...(snapshot.selectedSessionId === sessionId ? { error: null } : {}),
  })
}

function appendSessionImageAttachments(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  selected: readonly DesktopImageAttachment[],
): boolean {
  const snapshot = runtime.getSnapshot()
  if (
    selected.length === 0 ||
    !snapshot.sessions.some(session => session.sessionId === sessionId)
  ) {
    return false
  }
  const current = snapshot.sessionAttachments[sessionId] ?? []
  const combined = [...current, ...selected]
  if (combined.length > DESKTOP_IMAGE_ATTACHMENT_MAX_COUNT) {
    throw new Error(`每条消息最多附加 ${String(DESKTOP_IMAGE_ATTACHMENT_MAX_COUNT)} 张图片`)
  }
  const totalBytes = combined.reduce((total, attachment) => total + attachment.bytes, 0)
  if (totalBytes > DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES) {
    throw new Error(
      `每条消息的图片总大小不能超过 ${String(DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES / (1024 * 1024))} MB`,
    )
  }
  runtime.commit({
    sessionAttachments: { ...snapshot.sessionAttachments, [sessionId]: combined },
  })
  return true
}

/** 将已校验的聊天图片回填到指定会话待发图片队列（如灯箱引用）。 */
export function appendVerifiedImageAttachment(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  image: DesktopImageAttachment,
): boolean {
  try {
    return appendSessionImageAttachments(runtime, sessionId, [image])
  } catch (error) {
    if (runtime.getSnapshot().selectedSessionId === sessionId) {
      runtime.commit({ error: formatStoreError(error) })
    }
    return false
  }
}

/** 将参考文件夹按路径去重并校验数量上限后附加到指定原生会话输入区。 */
export function addSessionFolders(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  incoming: readonly DesktopFolderAttachment[],
): boolean {
  const snapshot = runtime.getSnapshot()
  if (
    incoming.length === 0 ||
    !snapshot.sessions.some(session => session.sessionId === sessionId)
  ) {
    return false
  }
  const current = snapshot.sessionFolders[sessionId] ?? []
  const existingKeys = new Set(current.map(item => item.path.toLowerCase()))
  const added = incoming.filter(item => !existingKeys.has(item.path.toLowerCase()))
  if (added.length === 0) return true
  if (current.length + added.length > DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS) {
    if (snapshot.selectedSessionId === sessionId) {
      runtime.commit({
        error: `每条消息最多附加 ${String(DESKTOP_FOLDER_ATTACHMENT_MAX_ITEMS)} 个文件夹`,
      })
    }
    return false
  }
  runtime.commit({
    sessionFolders: { ...snapshot.sessionFolders, [sessionId]: [...current, ...added] },
    ...(snapshot.selectedSessionId === sessionId ? { error: null } : {}),
  })
  return true
}

/** 打开系统文件夹选择器并将所选目录附加到指定会话输入框。 */
export async function chooseSessionFolders(
  runtime: WorkspaceStoreRuntime,
  sessionIdInput?: string,
): Promise<boolean> {
  const sessionId = sessionIdInput ?? runtime.getSnapshot().selectedSessionId
  const chooseFolders = runtime.bridge.attachments?.chooseFolders
  if (sessionId === null || sessionId === undefined || typeof chooseFolders !== 'function') {
    if (sessionId === runtime.getSnapshot().selectedSessionId) {
      runtime.commit({ error: '当前桌面桥版本不支持附加文件夹；请重新启动更新后的 MyDSH' })
    }
    return false
  }
  runtime.commit({ choosingAttachments: true, error: null })
  try {
    const selected = await chooseFolders()
    return addSessionFolders(runtime, sessionId, selected)
  } catch (error) {
    if (runtime.getSnapshot().selectedSessionId === sessionId) {
      runtime.commit({ error: formatStoreError(error) })
    }
    return false
  } finally {
    runtime.commit({ choosingAttachments: false })
  }
}

/** 从指定会话输入区移除单个参考文件夹附件。 */
export function removeSessionFolder(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  folderId: string,
): void {
  const snapshot = runtime.getSnapshot()
  const current = snapshot.sessionFolders[sessionId]
  if (current === undefined) return
  const next = current.filter(folder => folder.id !== folderId)
  const sessionFolders = { ...snapshot.sessionFolders }
  if (next.length === 0) delete sessionFolders[sessionId]
  else sessionFolders[sessionId] = next
  runtime.commit({ sessionFolders, error: null })
}

/** 打开系统图片选择器并将所选图片附加到指定会话输入区。 */
export async function chooseSessionAttachments(
  runtime: WorkspaceStoreRuntime,
  sessionIdInput?: string,
): Promise<boolean> {
  const sessionId = sessionIdInput ?? runtime.getSnapshot().selectedSessionId
  const api = runtime.bridge.attachments
  if (sessionId === null || sessionId === undefined || api === undefined) {
    if (sessionId === runtime.getSnapshot().selectedSessionId) {
      runtime.commit({ error: '当前桌面桥版本不支持图片附件；请重新启动更新后的 MyDSH' })
    }
    return false
  }
  runtime.commit({ choosingAttachments: true, error: null })
  try {
    const selected = await api.chooseImages()
    return appendSessionImageAttachments(runtime, sessionId, selected)
  } catch (error) {
    if (runtime.getSnapshot().selectedSessionId === sessionId) {
      runtime.commit({ error: formatStoreError(error) })
    }
    return false
  } finally {
    runtime.commit({ choosingAttachments: false })
  }
}

/** 经主进程校验并导入剪贴板或拖入的图片字节到指定会话输入区。 */
export async function importSessionImages(
  runtime: WorkspaceStoreRuntime,
  images: readonly DesktopDroppedImage[],
  sessionIdInput?: string,
): Promise<boolean> {
  const sessionId = sessionIdInput ?? runtime.getSnapshot().selectedSessionId
  const api = runtime.bridge.attachments
  if (sessionId === null || sessionId === undefined || api?.importImages === undefined) {
    if (sessionId === runtime.getSnapshot().selectedSessionId) {
      runtime.commit({ error: '当前桌面桥版本不支持导入图片；请重新启动更新后的 MyDSH' })
    }
    return false
  }
  runtime.commit({ choosingAttachments: true, error: null })
  try {
    const selected = await api.importImages(images)
    return appendSessionImageAttachments(runtime, sessionId, selected)
  } catch (error) {
    if (runtime.getSnapshot().selectedSessionId === sessionId) {
      runtime.commit({ error: formatStoreError(error) })
    }
    return false
  } finally {
    runtime.commit({ choosingAttachments: false })
  }
}

/** 顺序上传普通文件附件并获取会话专属上传回执。 */
export async function addSessionFiles(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  files: readonly File[],
): Promise<void> {
  const snapshot = runtime.getSnapshot()
  if (!snapshot.sessions.some(session => session.sessionId === sessionId)) {
    throw new Error('会话已关闭，请重新选择')
  }
  const current = snapshot.sessionFiles[sessionId] ?? []
  const existingImageCount = snapshot.sessionAttachments[sessionId]?.length ?? 0
  if (current.length + files.length + existingImageCount > MAX_COMBINED_ATTACHMENTS) {
    throw new Error('一条消息最多附加 16 个文件或图片')
  }
  // Base64 编码后必须留在既有 64 MiB IPC 消息边界内。
  if (files.some(file => file.size > MAX_UPLOAD_FILE_BYTES)) {
    throw new Error('单个文件不能超过 47 MiB')
  }
  const added = files.map(file => {
    const id = crypto.randomUUID()
    runtime.state.fileSources.set(id, file)
    return { id, name: file.name || '文件', bytes: file.size, status: 'uploading' as const }
  })
  runtime.commit({
    sessionFiles: { ...snapshot.sessionFiles, [sessionId]: [...current, ...added] },
  })
  await runSequentially(added, file => retrySessionFile(runtime, sessionId, file.id))
}

function patchSessionFileItem(
  items: readonly SessionFileAttachment[],
  id: string,
  patch: Partial<SessionFileAttachment>,
): SessionFileAttachment[] {
  const next: SessionFileAttachment[] = []
  for (const item of items) {
    next.push(item.id === id ? { ...item, ...patch } : item)
  }
  return next
}

/** 重试上传指定会话中的单个待发送文件附件。 */
export async function retrySessionFile(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  id: string,
): Promise<void> {
  const { state, bridge } = runtime
  const file = state.fileSources.get(id)
  const generation = state.hostGeneration
  if (!file) return
  const update = (patch: Partial<SessionFileAttachment>) => {
    if (!state.fileSources.has(id)) return
    const snapshot = state.snapshot
    runtime.commit({
      sessionFiles: {
        ...snapshot.sessionFiles,
        [sessionId]: patchSessionFileItem(snapshot.sessionFiles[sessionId] ?? [], id, patch),
      },
    })
  }
  update({ status: 'uploading' })
  try {
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (!state.fileSources.has(id)) return
    let binary = ''
    for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_BYTES))
    }
    const value = await bridge.remote.call('fileUploads/upload', {
      agentId: sessionId,
      request: { data: btoa(binary), name: file.name },
    })
    if (generation !== state.hostGeneration) throw new Error('运行核心已重连，请重试上传附件')
    if (
      !isRecord(value) ||
      typeof value.receiptId !== 'string' ||
      !isRecord(value.file) ||
      typeof value.file.name !== 'string' ||
      value.file.bytes !== file.size
    ) {
      throw new Error('运行核心返回了无效的文件回执')
    }
    update({ status: 'ready', receiptId: value.receiptId, name: value.file.name })
  } catch (error) {
    update({ status: 'error', error: formatStoreError(error) })
  }
}

/** 从指定会话输入区移除单个普通文件附件并释放本地 File 引用。 */
export function removeSessionFile(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  id: string,
): void {
  runtime.state.fileSources.delete(id)
  const snapshot = runtime.getSnapshot()
  runtime.commit({
    sessionFiles: {
      ...snapshot.sessionFiles,
      [sessionId]: (snapshot.sessionFiles[sessionId] ?? []).filter(file => file.id !== id),
    },
  })
}

/** 按下标从指定会话输入区移除单张图片附件。 */
export function removeSessionAttachment(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  index: number,
): void {
  const snapshot = runtime.getSnapshot()
  const current = snapshot.sessionAttachments[sessionId]
  if (current === undefined || index < 0 || index >= current.length) return
  const next = current.filter((_, attachmentIndex) => attachmentIndex !== index)
  const sessionAttachments = { ...snapshot.sessionAttachments }
  if (next.length === 0) delete sessionAttachments[sessionId]
  else sessionAttachments[sessionId] = next
  runtime.commit({ sessionAttachments, error: null })
}

/** 清空指定会话的图片附件；提供 `submittedAttachments` 时仅在引用未变更时清理。 */
export function clearSessionAttachments(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  submittedAttachments?: readonly DesktopImageAttachment[],
): void {
  const snapshot = runtime.getSnapshot()
  const current = snapshot.sessionAttachments[sessionId]
  if (
    current === undefined ||
    (submittedAttachments !== undefined && current !== submittedAttachments)
  ) {
    return
  }
  const sessionAttachments = { ...snapshot.sessionAttachments }
  delete sessionAttachments[sessionId]
  runtime.commit({ sessionAttachments, error: null })
}
