/**
 * 会话创建、草稿空间切换与停止运行操作模块：负责为目标工作空间创建后端会话、
 * 复用空会话、迁移空会话草稿与图片附件以及并发去重取消运行中会话。
 * 运行在 renderer；通过受控运行时经桌面桥请求主进程，不持有持久化连接句柄。
 */

import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import {
  WORK_PROJECT_ID,
  isWorkProject,
  normalizeProjectPath,
  projectPathsOf,
  resolveDraftProject,
  sessionsForProject,
  type ProjectSummary,
} from '../../domain/project.ts'
import { isUntitledBlankSession, type SessionSummary } from '../../domain/session.ts'
import { findWorkspaceSpace } from './spaces.ts'
import { buildAwaitingResponseIds } from './store-engine.ts'
import { extractCreatedSessionId, formatStoreError } from './store-helpers.ts'
import {
  getSelectedProject,
  getSelectedSession,
  selectSessionWithConversation,
} from './store-navigation.ts'
import type { WorkspaceStoreRuntime } from './store-types.ts'

async function requestBackendSessionCreation(
  runtime: WorkspaceStoreRuntime,
  space: ProjectSummary | undefined,
  agentPreset?: string,
  explicitCwd?: string,
): Promise<unknown> {
  const { bridge, state } = runtime
  const isUnmountedManagedSpace =
    space !== undefined &&
    space.managedProjectId !== undefined &&
    projectPathsOf(space).length === 0 &&
    explicitCwd === undefined
  if (space !== undefined && (isWorkProject(space) || isUnmountedManagedSpace)) {
    const workSpace = isWorkProject(space) ? space : state.snapshot.workProject
    let workspaceId = workSpace?.source === 'workspace' ? workSpace.workspaceId : undefined
    if (workspaceId === undefined) {
      const ensured = (await bridge.host.call('mydshWork.ensure', {})) as {
        readonly workspace?: { readonly workspaceId?: unknown }
      }
      if (typeof ensured?.workspace?.workspaceId === 'string') {
        workspaceId = ensured.workspace.workspaceId
      }
    }
    if (workspaceId !== undefined) {
      return bridge.host.call('createSessionForWorkspace', {
        workspaceId,
        ...(agentPreset ? { agentPreset } : {}),
      })
    }
    const fallbackCwd = workSpace?.cwd ?? space.cwd
    return bridge.host.call('createSession', {
      ...(fallbackCwd ? { cwd: fallbackCwd } : {}),
      ...(agentPreset ? { agentPreset } : {}),
    })
  }

  const targetCwd = explicitCwd ?? space?.cwd
  if (space?.source === 'workspace') {
    const matchedEntry =
      targetCwd === undefined
        ? undefined
        : projectPathsOf(space).find(
            entry => normalizeProjectPath(entry.cwd) === normalizeProjectPath(targetCwd),
          )
    const targetWorkspaceId = matchedEntry?.workspaceId ?? space.workspaceId
    if (matchedEntry !== undefined || explicitCwd === undefined) {
      return bridge.host.call('createSessionForWorkspace', {
        workspaceId: targetWorkspaceId,
        ...(agentPreset ? { agentPreset } : {}),
      })
    }
  }
  return bridge.host.call('createSession', {
    ...(targetCwd ? { cwd: targetCwd } : {}),
    ...(agentPreset ? { agentPreset } : {}),
  })
}

/**
 * 为指定工作空间向运行核心请求新建原生会话；若属于受管项目则同步建立会话归属绑定。
 */
export async function createBackendSessionForSpace(
  runtime: WorkspaceStoreRuntime,
  space: ProjectSummary | undefined,
  agentPreset?: string,
  explicitCwd?: string,
): Promise<unknown> {
  const value = await requestBackendSessionCreation(runtime, space, agentPreset, explicitCwd)
  if (runtime.state.managedProjectsSupported && space?.managedProjectId !== undefined) {
    const sessionId = extractCreatedSessionId(value)
    if (sessionId !== undefined) {
      await runtime.bridge.host.call('attachManagedProjectSession', {
        projectId: space.managedProjectId,
        sessionId,
      })
    }
  }
  return value
}

/** 在指定或当前工作空间创建新会话；存在匹配目录的未命名空会话且未强制新建时直接复用。 */
export async function createSession(
  runtime: WorkspaceStoreRuntime,
  projectId?: string,
  agentPreset?: string,
  options?: { readonly cwd?: string | undefined; readonly forceNew?: boolean | undefined },
): Promise<boolean> {
  const { state, hooks } = runtime
  const snapshot = state.snapshot
  if (snapshot.creatingSession) return false

  const selectedSessionId = snapshot.selectedSessionId
  const selectedProjectId = snapshot.selectedProjectId
  const project =
    projectId === undefined
      ? getSelectedProject(snapshot)
      : findWorkspaceSpace({
          projects: snapshot.projects,
          workProject: snapshot.workProject,
          projectId,
        })
  const targetingWork = isWorkProject(project)
  const targetMode = state.sessionHomeModeId
  const desiredCwdKey = normalizeProjectPath(options?.cwd ?? project?.cwd)
  const blankSession =
    !options?.forceNew && agentPreset === undefined && project?.source === 'workspace'
      ? sessionsForProject(snapshot.sessions, project).find(
          session =>
            isUntitledBlankSession(session) &&
            (desiredCwdKey === '' || normalizeProjectPath(session.cwd) === desiredCwdKey),
        )
      : undefined
  const nextProjectId = targetingWork ? WORK_PROJECT_ID : (project?.id ?? selectedProjectId)

  if (blankSession !== undefined) {
    selectSessionWithConversation(runtime, {
      session: blankSession,
      selectedProjectId: nextProjectId,
      targetMode,
    })
    return true
  }

  runtime.commit({ creatingSession: true, error: null })
  try {
    const value = await createBackendSessionForSpace(runtime, project, agentPreset, options?.cwd)
    const sessionId = extractCreatedSessionId(value)
    if (sessionId === undefined) throw new Error('运行核心创建新会话后没有返回有效标识')
    await hooks.refreshSessions()
    const latest = state.snapshot
    if (
      latest.selectedProjectId === selectedProjectId &&
      (latest.selectedSessionId === selectedSessionId || latest.selectedSessionId === sessionId)
    ) {
      const created = latest.sessions.find(item => item.sessionId === sessionId)
      if (created !== undefined) {
        selectSessionWithConversation(runtime, {
          session: created,
          selectedProjectId: nextProjectId,
          targetMode,
        })
      } else {
        hooks.selectSession(sessionId)
      }
    }
    return true
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return false
  } finally {
    runtime.commit({ creatingSession: false })
  }
}

function transferDraftAndSelectTarget(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly targetSession: SessionSummary
    readonly targetProjectId: string
    readonly currentSessionId: string | null
    readonly carriedDraft: string
    readonly carriedAttachments: readonly DesktopImageAttachment[]
  },
): void {
  const { state } = runtime
  const snapshot = state.snapshot
  const targetId = options.targetSession.sessionId
  let nextDrafts = snapshot.sessionDrafts
  let draftTransferred = options.carriedDraft === ''
  if (options.carriedDraft !== '' && (nextDrafts[targetId] ?? '') === '') {
    const updated = { ...nextDrafts, [targetId]: options.carriedDraft }
    if (options.currentSessionId !== null && options.currentSessionId !== targetId) {
      delete updated[options.currentSessionId]
    }
    nextDrafts = updated
    draftTransferred = true
  }

  let nextAttachments = snapshot.sessionAttachments
  let attachmentsTransferred = options.carriedAttachments.length === 0
  if (options.carriedAttachments.length > 0 && (nextAttachments[targetId]?.length ?? 0) === 0) {
    const updated = { ...nextAttachments, [targetId]: options.carriedAttachments }
    if (options.currentSessionId !== null && options.currentSessionId !== targetId) {
      delete updated[options.currentSessionId]
    }
    nextAttachments = updated
    attachmentsTransferred = true
  }

  if (nextDrafts !== snapshot.sessionDrafts || nextAttachments !== snapshot.sessionAttachments) {
    runtime.commit({ sessionDrafts: nextDrafts, sessionAttachments: nextAttachments })
  }

  const canRetireCurrentTab =
    options.currentSessionId !== null &&
    options.currentSessionId !== targetId &&
    draftTransferred &&
    attachmentsTransferred
  let nextOpenedSessionIds: readonly string[] | undefined
  if (canRetireCurrentTab) {
    const currentOpened = state.snapshot.openedSessionIds
    nextOpenedSessionIds = currentOpened.includes(targetId)
      ? currentOpened.filter(id => id !== options.currentSessionId)
      : currentOpened.map(id => (id === options.currentSessionId ? targetId : id))
  }

  selectSessionWithConversation(runtime, {
    session: options.targetSession,
    selectedProjectId: options.targetProjectId,
    openedSessionIds: nextOpenedSessionIds,
    targetMode: state.sessionHomeModeId,
  })
}

async function createAndTransferDraftTarget(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly project: ProjectSummary
    readonly currentSessionId: string | null
    readonly sourceSessionId?: string | null | undefined
    readonly carriedDraft: string
    readonly carriedAttachments: readonly DesktopImageAttachment[]
  },
): Promise<boolean> {
  const { state, hooks } = runtime
  const snapshot = state.snapshot
  const previousProjectId = snapshot.selectedProjectId
  const previousSelectedSessionId = snapshot.selectedSessionId
  const previousNewSessionProjectId = snapshot.newSessionProjectId
  runtime.commit({ creatingSession: true, error: null })
  try {
    const value = await createBackendSessionForSpace(runtime, options.project)
    const sessionId = extractCreatedSessionId(value)
    if (sessionId === undefined) throw new Error('运行核心创建新会话后没有返回有效标识')
    await hooks.refreshSessions()
    const latest = state.snapshot
    const sourceStillValid =
      options.currentSessionId === null
        ? latest.selectedSessionId === null &&
          latest.newSessionProjectId === previousNewSessionProjectId
        : latest.sessions.some(
            item => item.sessionId === options.currentSessionId && item.blank === true,
          ) &&
          (options.sourceSessionId !== undefined ||
            latest.selectedSessionId === previousSelectedSessionId)
    if (latest.selectedProjectId !== previousProjectId || !sourceStillValid) return false
    const created = latest.sessions.find(session => session.sessionId === sessionId)
    if (created === undefined) throw new Error('新会话已创建，但尚未出现在会话列表中')
    transferDraftAndSelectTarget(runtime, {
      targetSession: created,
      targetProjectId: options.project.id,
      currentSessionId: options.currentSessionId,
      carriedDraft: options.carriedDraft,
      carriedAttachments: options.carriedAttachments,
    })
    return true
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return false
  } finally {
    runtime.commit({ creatingSession: false })
  }
}

/**
 * 在空会话或新会话草稿态切换目标工作空间，并将未发送的文字草稿与图片附件迁移过去。
 * 若原会话存在已上传文件附件，拒绝切换以防会话专属回执失效。
 */
export async function switchDraftWorkspace(
  runtime: WorkspaceStoreRuntime,
  projectId: string,
  sourceSessionId?: string | null,
): Promise<boolean> {
  const snapshot = runtime.getSnapshot()
  if (snapshot.creatingSession) return false
  const project = findWorkspaceSpace({
    projects: snapshot.projects,
    workProject: snapshot.workProject,
    projectId,
  })
  if (project === undefined) return false

  let currentSession: SessionSummary | undefined
  if (sourceSessionId === undefined) currentSession = getSelectedSession(snapshot)
  else if (sourceSessionId !== null) {
    currentSession = snapshot.sessions.find(item => item.sessionId === sourceSessionId)
  }
  if (typeof sourceSessionId === 'string' && currentSession === undefined) return false

  const currentSessionId = currentSession?.sessionId ?? null
  const currentIsBlank = currentSession?.blank === true
  if (currentSession !== undefined && !currentIsBlank) return false
  if (currentSessionId !== null && (snapshot.sessionFiles[currentSessionId]?.length ?? 0) > 0) {
    runtime.commit({ error: '当前会话包含已关联的文件附件；请先移除文件附件后再切换项目' })
    return false
  }

  const currentProject = resolveDraftProject({
    projects: snapshot.projects,
    workProject: snapshot.workProject,
    sessions: snapshot.sessions,
    session: currentSession,
    newSessionProjectId: snapshot.newSessionProjectId,
    selectedProjectId: snapshot.selectedProjectId,
  })
  if (
    currentProject?.id === project.id &&
    (currentIsBlank || snapshot.newSessionProjectId === project.id)
  ) {
    return true
  }

  const carriedDraft =
    currentSessionId !== null
      ? (snapshot.sessionDrafts[currentSessionId] ?? '')
      : snapshot.newSessionDraft
  const carriedAttachments =
    currentSessionId !== null ? (snapshot.sessionAttachments[currentSessionId] ?? []) : []
  const hasCarried = carriedDraft !== '' || carriedAttachments.length > 0

  const blankSession = sessionsForProject(snapshot.sessions, project).find(session => {
    if (!isUntitledBlankSession(session)) return false
    if (!hasCarried) return true
    return (
      (snapshot.sessionDrafts[session.sessionId] ?? '') === '' &&
      (snapshot.sessionAttachments[session.sessionId]?.length ?? 0) === 0 &&
      (snapshot.sessionFiles[session.sessionId]?.length ?? 0) === 0
    )
  })
  if (blankSession !== undefined) {
    transferDraftAndSelectTarget(runtime, {
      targetSession: blankSession,
      targetProjectId: project.id,
      currentSessionId,
      carriedDraft,
      carriedAttachments,
    })
    return true
  }
  return createAndTransferDraftTarget(runtime, {
    project,
    currentSessionId,
    sourceSessionId,
    carriedDraft,
    carriedAttachments,
  })
}

/** 将新会话草稿态实体化为真实会话且不发送消息，保留等待期间继续输入的最新草稿。 */
export async function ensureComposerSession(
  runtime: WorkspaceStoreRuntime,
  agentPreset?: string,
): Promise<string | null> {
  const { state, hooks } = runtime
  const snapshot = state.snapshot
  if (snapshot.selectedSessionId !== null) return snapshot.selectedSessionId
  const projectId = snapshot.newSessionProjectId
  const project = findWorkspaceSpace({
    projects: snapshot.projects,
    workProject: snapshot.workProject,
    projectId,
  })
  if (
    project === undefined ||
    (!isWorkProject(project) && project.source !== 'workspace') ||
    snapshot.creatingSession
  ) {
    return null
  }
  runtime.commit({ creatingSession: true, error: null })
  try {
    const value = await createBackendSessionForSpace(runtime, project, agentPreset)
    const sessionId = extractCreatedSessionId(value)
    if (sessionId === undefined) throw new Error('运行核心创建新会话后没有返回有效标识')
    await hooks.refreshSessions()
    const latest = state.snapshot
    if (latest.newSessionProjectId !== projectId || latest.selectedSessionId !== null) return null
    if (!latest.sessions.some(session => session.sessionId === sessionId)) {
      throw new Error('新会话已创建，但尚未出现在会话列表中')
    }
    // 采用等待期间的最新文字，防止旧副本覆盖用户继续输入的草稿。
    const draft = latest.newSessionDraft
    if (draft !== '') {
      runtime.commit({ sessionDrafts: { ...latest.sessionDrafts, [sessionId]: draft } })
    }
    hooks.selectSession(sessionId)
    return sessionId
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return null
  } finally {
    runtime.commit({ creatingSession: false })
  }
}

/** 停止正在运行的原生会话；同会话并发调用自动去重且保留待发队列。 */
export async function cancelSession(
  runtime: WorkspaceStoreRuntime,
  sessionId = runtime.getSnapshot().selectedSessionId,
): Promise<void> {
  const { state, bridge } = runtime
  if (sessionId === null || state.cancellingSessions.has(sessionId)) return
  state.cancellingSessions.add(sessionId)
  try {
    await bridge.host.call('cancelSession', { sessionId })
    state.pendingPromptTurns.delete(sessionId)
    runtime.commit({
      awaitingResponseSessionIds: buildAwaitingResponseIds(state.snapshot, sessionId, false),
    })
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
  } finally {
    state.cancellingSessions.delete(sessionId)
  }
}
