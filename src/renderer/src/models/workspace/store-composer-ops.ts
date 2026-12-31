/**
 * 输入区消息提交、斜杠命令执行、失败续跑与跨会话交接模块。
 * 运行在 renderer；协调乐观用户气泡上屏、命令与 Skill 路由以及交接会话并行启动。
 */

import { formatAttachedFolderContextBlock } from '../../../../shared/chat-assets.ts'
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import { parseDesktopSlashInvocation } from '../../../../shared/session-capabilities.ts'
import { normalizeSessionEvents } from '../../../../shared/session-projection.ts'
import { WORK_PROJECT_ID, isWorkProject } from '../../domain/project.ts'
import { findSessionOwnerSpace, findWorkspaceSpace } from './spaces.ts'
import { clearSessionDraft, removeSessionFile, removeSessionFolder } from './store-attachments.ts'
import { executeSessionCommand } from './store-controls-ops.ts'
import { buildAwaitingResponseIds, setPromptSubmitting } from './store-engine.ts'
import { extractCreatedSessionId, formatStoreError } from './store-helpers.ts'
import {
  getSelectedProject,
  selectSessionWithConversation,
  touchProjectActivity,
} from './store-navigation.ts'
import { appendOptimisticUserMessage, removeOptimisticUserMessage } from './store-projections.ts'
import { createBackendSessionForSpace } from './store-session-ops.ts'
import type {
  OptimisticUserMessage,
  SessionFileAttachment,
  WorkspaceStoreRuntime,
} from './store-types.ts'

const CONTINUATION_UNAVAILABLE_PATTERN =
  /NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT|continuation is unavailable|1 到 64 个内容块/iu

function latestSessionSeq(runtime: WorkspaceStoreRuntime, sessionId: string): number {
  const view = runtime.sessionSnapshot(sessionId)
  let latest = -1
  for (const event of normalizeSessionEvents(view.history)) {
    if (event.seq > latest) latest = event.seq
  }
  for (const event of view.liveEvents) {
    if (event.seq > latest) latest = event.seq
  }
  return latest
}

function buildPromptContentBlocks(options: {
  readonly combinedText: string
  readonly files: readonly SessionFileAttachment[]
  readonly attachments: readonly DesktopImageAttachment[]
}): readonly Record<string, unknown>[] {
  return [
    ...(options.combinedText === '' ? [] : [{ type: 'text', text: options.combinedText }]),
    ...options.files.map(file => ({ type: 'file', receiptId: file.receiptId })),
    ...options.attachments.map(attachment => ({
      type: 'image',
      mediaType: attachment.mediaType,
      data: attachment.base64,
      name: attachment.name,
    })),
  ]
}

function buildOptimisticPromptEntry(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly sessionId: string
    readonly combinedText: string
    readonly mode: 'queue' | 'steer'
    readonly afterSeq: number
    readonly attachments: readonly DesktopImageAttachment[]
    readonly files: readonly SessionFileAttachment[]
  },
): OptimisticUserMessage | null {
  const running =
    runtime.getSnapshot().sessions.find(item => item.sessionId === options.sessionId)?.running ===
    true
  // 空闲态或 steer 直发时挂载乐观用户气泡实现 0ms 上屏；运行中排队消息由队列条承载。
  if (running && options.mode !== 'steer') return null
  return {
    clientId: `optimistic-${String(++runtime.state.nextOptimisticMessageId)}`,
    sessionId: options.sessionId,
    text: options.combinedText,
    time: Date.now(),
    afterSeq: options.afterSeq,
    images: [...options.attachments],
    fileAttachments: options.files.map(file => ({
      id: file.id,
      name: file.name,
      bytes: file.bytes,
    })),
  }
}

async function dispatchPromptAndSettle(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly sessionId: string
    readonly mode: 'queue' | 'steer'
    readonly combinedText: string
    readonly files: readonly SessionFileAttachment[]
    readonly folders: readonly import('../../../../shared/chat-assets.ts').DesktopFolderAttachment[]
    readonly attachments: readonly DesktopImageAttachment[]
    readonly optimisticEntry: OptimisticUserMessage | null
    readonly hostGeneration: number
    readonly requestGeneration: number
  },
): Promise<boolean> {
  const { state, bridge } = runtime
  const { sessionId, files, folders, optimisticEntry, hostGeneration, requestGeneration } = options
  try {
    if (folders.length > 0) {
      await bridge.host
        .call('registerSessionAttachedFolders', {
          sessionId,
          directories: folders.map(folder => folder.path),
        })
        .catch(() => undefined)
    }
    await bridge.host.call('promptSession', {
      sessionId,
      mode: options.mode,
      content: buildPromptContentBlocks({
        combinedText: options.combinedText,
        files,
        attachments: options.attachments,
      }),
      clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
    const accepted =
      hostGeneration === state.hostGeneration &&
      requestGeneration === state.promptSubmissionGenerations.get(sessionId)
    if (accepted) {
      for (const file of files) removeSessionFile(runtime, sessionId, file.id)
      for (const folder of folders) removeSessionFolder(runtime, sessionId, folder.id)
    } else if (optimisticEntry !== null) {
      removeOptimisticUserMessage(runtime, sessionId, optimisticEntry.clientId)
    }
    return accepted
  } catch (error) {
    if (optimisticEntry !== null) {
      removeOptimisticUserMessage(runtime, sessionId, optimisticEntry.clientId)
    }
    if (
      hostGeneration === state.hostGeneration &&
      requestGeneration === state.promptSubmissionGenerations.get(sessionId)
    ) {
      state.pendingPromptTurns.delete(sessionId)
      runtime.commit({
        awaitingResponseSessionIds: buildAwaitingResponseIds(state.snapshot, sessionId, false),
        ...(state.snapshot.selectedSessionId === sessionId
          ? { error: formatStoreError(error) }
          : {}),
      })
    }
    return false
  } finally {
    if (requestGeneration === state.promptSubmissionGenerations.get(sessionId)) {
      setPromptSubmitting(runtime, sessionId, false)
    }
  }
}

async function sendPromptToSession(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly sessionId: string
    readonly text: string
    readonly mode: 'queue' | 'steer'
    readonly attachments: readonly DesktopImageAttachment[]
  },
): Promise<boolean> {
  const { state } = runtime
  const { sessionId, text, mode, attachments } = options
  const snapshot = state.snapshot
  const files = snapshot.sessionFiles[sessionId] ?? []
  const folders = snapshot.sessionFolders[sessionId] ?? []
  if (files.some(file => file.status !== 'ready' || !file.receiptId)) {
    runtime.commit({ error: '请等待文件上传完成，或重试失败的附件' })
    return false
  }
  if (
    state.promptSubmittingSessionIds.has(sessionId) ||
    runtime.sessionSnapshot(sessionId).sessionModels?.routable === false
  ) {
    return false
  }

  const requestGeneration = ++state.nextPromptSubmissionGeneration
  state.promptSubmissionGenerations.set(sessionId, requestGeneration)
  const hostGeneration = state.hostGeneration
  const afterSeq = latestSessionSeq(runtime, sessionId)
  const folderContext = folders.map(formatAttachedFolderContextBlock).join('\n\n')
  const combinedText = folderContext && text ? `${folderContext}\n\n${text}` : folderContext || text
  const optimisticEntry = buildOptimisticPromptEntry(runtime, {
    sessionId,
    combinedText,
    mode,
    afterSeq,
    attachments,
    files,
  })

  state.pendingPromptTurns.set(sessionId, { afterSeq, turn: null })
  setPromptSubmitting(runtime, sessionId, true)
  runtime.commit({
    awaitingResponseSessionIds: buildAwaitingResponseIds(state.snapshot, sessionId, true),
    ...(optimisticEntry === null
      ? {}
      : { optimisticUserMessages: appendOptimisticUserMessage(state.snapshot, optimisticEntry) }),
    ...(state.snapshot.selectedSessionId === sessionId ? { error: null } : {}),
  })
  return dispatchPromptAndSettle(runtime, {
    sessionId,
    mode,
    combinedText,
    files,
    folders,
    attachments,
    optimisticEntry,
    hostGeneration,
    requestGeneration,
  })
}

async function submitNewSessionInput(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly textInput: string
    readonly mode: 'queue' | 'steer'
    readonly attachmentInput?: readonly DesktopImageAttachment[] | undefined
  },
): Promise<boolean> {
  const { state, hooks } = runtime
  const snapshot = state.snapshot
  const projectId = snapshot.newSessionProjectId
  if (projectId === null || snapshot.creatingSession || options.textInput.trim() === '') {
    return false
  }
  if ((options.attachmentInput?.length ?? 0) > 0) {
    runtime.commit({ error: '请先发送第一条文字消息创建会话，再添加图片附件' })
    return false
  }
  const project = findWorkspaceSpace({
    projects: snapshot.projects,
    workProject: snapshot.workProject,
    projectId,
  })
  if (project === undefined || (!isWorkProject(project) && project.source !== 'workspace')) {
    return false
  }

  runtime.commit({ creatingSession: true, sendingNewSession: true, error: null })
  try {
    const value = await createBackendSessionForSpace(runtime, project)
    const sessionId = extractCreatedSessionId(value)
    if (sessionId === undefined) throw new Error('运行核心创建新会话后没有返回有效的会话标识')
    await hooks.refreshSessions()
    if (!state.snapshot.sessions.some(session => session.sessionId === sessionId)) {
      throw new Error('新会话已创建，但尚未出现在会话列表中')
    }
    if (state.snapshot.newSessionProjectId !== projectId) return false
    runtime.commit({
      sessionDrafts: { ...state.snapshot.sessionDrafts, [sessionId]: options.textInput },
      newSessionProjectId: null,
      newSessionDraft: '',
    })
    hooks.selectSession(sessionId)
    const accepted = await submitComposerInput(runtime, {
      textInput: options.textInput,
      mode: options.mode,
      attachmentInput: [],
    })
    if (accepted) clearSessionDraft(runtime, sessionId, options.textInput)
    return accepted
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return false
  } finally {
    runtime.commit({ creatingSession: false, sendingNewSession: false })
  }
}

/**
 * 输入区统一提交入口：普通消息与 Skill 走 `promptSession`，Host Command 走命令执行通道。
 * 斜杠命令未命中目录、存在同名歧义或携带附件时拒绝提交并保留草稿与附件。
 */
export async function submitComposerInput(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly textInput: string
    readonly mode?: 'queue' | 'steer'
    readonly attachmentInput?: readonly DesktopImageAttachment[] | undefined
    readonly sessionId?: string | null | undefined
  },
): Promise<boolean> {
  const { state, hooks } = runtime
  const snapshot = state.snapshot
  const mode = options.mode ?? 'queue'
  const sessionId = options.sessionId === undefined ? snapshot.selectedSessionId : options.sessionId
  const text = options.textInput.trim()
  if (sessionId === null) {
    return submitNewSessionInput(runtime, {
      textInput: options.textInput,
      mode,
      attachmentInput: options.attachmentInput,
    })
  }
  const attachments = options.attachmentInput ?? snapshot.sessionAttachments[sessionId] ?? []
  const files = snapshot.sessionFiles[sessionId] ?? []
  const folders = snapshot.sessionFolders[sessionId] ?? []
  if (text === '' && attachments.length === 0 && files.length === 0 && folders.length === 0) {
    return false
  }

  const session = snapshot.sessions.find(item => item.sessionId === sessionId)
  if (session !== undefined) {
    const owner = findSessionOwnerSpace({
      session,
      projects: snapshot.projects,
      workProject: snapshot.workProject,
      sessions: snapshot.sessions,
    })
    if (owner !== undefined && !isWorkProject(owner)) touchProjectActivity(runtime, owner.id)
  }
  if (!options.textInput.startsWith('/')) {
    return sendPromptToSession(runtime, { sessionId, text, mode, attachments })
  }

  const invocation = parseDesktopSlashInvocation(options.textInput)
  if (invocation === null) {
    runtime.commit({ error: '斜杠命令格式无效；请从命令候选中选择后再发送' })
    return false
  }
  const { name } = invocation
  let dirState = state.commandDirectories.get(sessionId)
  if (dirState?.status !== 'ready') {
    await hooks.loadSessionCommandDirectory(sessionId, dirState?.status === 'error')
    dirState = state.commandDirectories.get(sessionId)
  }
  if (state.snapshot.selectedSessionId !== sessionId) return false
  if (dirState?.status !== 'ready' || dirState.value === null) {
    runtime.commit({ error: dirState?.error ?? '斜杠命令目录尚未就绪' })
    return false
  }

  const commandMatches = dirState.value.commands.filter(command => command.name === name)
  const skillMatches = dirState.value.skills.filter(skill => skill.name === name)
  if (commandMatches.length + skillMatches.length === 0) {
    runtime.commit({ error: `未知斜杠命令或 Skill：/${name}` })
    return false
  }
  if (commandMatches.length + skillMatches.length > 1) {
    runtime.commit({
      error: `/${name} 同时匹配命令和 Skill；请切换 Agent 预设或等待命令列表更新，草稿已保留`,
    })
    return false
  }
  if (commandMatches.length === 1) {
    if (attachments.length > 0 || files.length > 0 || folders.length > 0) {
      runtime.commit({ error: '命令暂不支持附件；请移除附件后再执行，当前附件已保留' })
      return false
    }
    return executeSessionCommand(runtime, invocation.line, sessionId)
  }
  return sendPromptToSession(runtime, { sessionId, text: invocation.line, mode, attachments })
}

/**
 * 失败轮次一键重试：优先提交空内容块续跑（不产生重复用户气泡），
 * 核心判定无法续跑且提供回退正文时自动回退为重发最后一条消息。
 */
export async function retryFailedTurn(
  runtime: WorkspaceStoreRuntime,
  sessionIdInput?: string | null,
  fallbackText?: string,
): Promise<boolean> {
  const { state, bridge } = runtime
  const sessionId = sessionIdInput ?? state.snapshot.selectedSessionId
  if (
    sessionId === null ||
    state.promptSubmittingSessionIds.has(sessionId) ||
    runtime.sessionSnapshot(sessionId).sessionModels?.routable === false
  ) {
    return false
  }

  const requestGeneration = ++state.nextPromptSubmissionGeneration
  state.promptSubmissionGenerations.set(sessionId, requestGeneration)
  const hostGeneration = state.hostGeneration
  state.pendingPromptTurns.set(sessionId, {
    afterSeq: latestSessionSeq(runtime, sessionId),
    turn: null,
  })
  setPromptSubmitting(runtime, sessionId, true)
  runtime.commit({
    awaitingResponseSessionIds: buildAwaitingResponseIds(state.snapshot, sessionId, true),
    ...(state.snapshot.selectedSessionId === sessionId ? { error: null } : {}),
  })

  let shouldFallback = false
  let succeeded = false
  try {
    await bridge.host.call('promptSession', {
      sessionId,
      mode: 'queue',
      content: [],
      clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
    succeeded =
      hostGeneration === state.hostGeneration &&
      requestGeneration === state.promptSubmissionGenerations.get(sessionId)
  } catch (error) {
    const msg = formatStoreError(error)
    const isCurrent =
      hostGeneration === state.hostGeneration &&
      requestGeneration === state.promptSubmissionGenerations.get(sessionId)
    if (
      isCurrent &&
      CONTINUATION_UNAVAILABLE_PATTERN.test(msg) &&
      fallbackText !== undefined &&
      fallbackText.trim().length > 0
    ) {
      shouldFallback = true
    } else if (isCurrent) {
      state.pendingPromptTurns.delete(sessionId)
      runtime.commit({
        awaitingResponseSessionIds: buildAwaitingResponseIds(state.snapshot, sessionId, false),
        ...(state.snapshot.selectedSessionId === sessionId ? { error: msg } : {}),
      })
    }
  } finally {
    if (requestGeneration === state.promptSubmissionGenerations.get(sessionId)) {
      setPromptSubmitting(runtime, sessionId, false)
    }
  }
  if (succeeded) return true
  if (shouldFallback && fallbackText !== undefined) {
    state.pendingPromptTurns.delete(sessionId)
    return sendPromptToSession(runtime, {
      sessionId,
      text: fallbackText.trim(),
      mode: 'queue',
      attachments: [],
    })
  }
  return false
}

/**
 * 为「在新会话中继续」创建独立原生会话、按需设定预设与模型并发送交接提示词。
 * 支持并行创建多个目标，仅 `activate !== false` 时切入前台焦点。
 */
export async function launchHandoffSession(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly projectId?: string | null
    readonly cwd?: string | null
    readonly agentPreset?: string
    readonly modelSelection?: { readonly provider: string; readonly model: string }
    readonly prompt: string
    readonly activate?: boolean
  },
): Promise<string | null> {
  const { state, bridge, hooks } = runtime
  const snapshot = state.snapshot
  const project =
    options.projectId != null
      ? findWorkspaceSpace({
          projects: snapshot.projects,
          workProject: snapshot.workProject,
          projectId: options.projectId,
        })
      : getSelectedProject(snapshot)
  try {
    const value =
      project !== undefined
        ? await createBackendSessionForSpace(runtime, project, options.agentPreset)
        : await bridge.host.call('createSession', {
            ...(options.cwd ? { cwd: options.cwd } : {}),
            ...(options.agentPreset ? { agentPreset: options.agentPreset } : {}),
          })
    const sessionId = extractCreatedSessionId(value)
    if (sessionId === undefined) throw new Error('运行核心创建交接会话后没有返回有效标识')
    if (options.modelSelection !== undefined) {
      await bridge.host
        .call('setSessionModel', {
          sessionId,
          provider: options.modelSelection.provider,
          model: options.modelSelection.model,
        })
        .catch(() => undefined)
    }
    await hooks.refreshSessions()
    const currentOpened = state.snapshot.openedSessionIds
    const openedSessionIds = currentOpened.includes(sessionId)
      ? currentOpened
      : [...currentOpened, sessionId]
    runtime.commit({ openedSessionIds })
    if (options.activate !== false) {
      const created = state.snapshot.sessions.find(item => item.sessionId === sessionId)
      const nextProjectId =
        project && isWorkProject(project)
          ? WORK_PROJECT_ID
          : (project?.id ?? state.snapshot.selectedProjectId)
      if (created !== undefined) {
        selectSessionWithConversation(runtime, {
          session: created,
          selectedProjectId: nextProjectId,
          targetMode: state.sessionHomeModeId,
        })
      } else {
        hooks.selectSession(sessionId)
      }
    }
    await sendPromptToSession(runtime, {
      sessionId,
      text: options.prompt,
      mode: 'queue',
      attachments: [],
    })
    return sessionId
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return null
  }
}
