/**
 * 全局 Host 实时帧分发器：处理配置/模型/凭据修订变更、归档会话与工作区覆盖层、
 * 命令目录失效以及会话新增/运行状态/移除/异常生命周期广播。
 * 运行在 renderer；仅更新受控运行时并按需调度列表或目录刷新，不持有长连接。
 */

import { parseDesktopHostFrame, type DesktopHostFrame } from '../../../../shared/host-live.ts'
import {
  buildAwaitingResponseIds,
  deleteSessionTransientState,
  invalidateAllCommandDirectories,
  invalidateCommandDirectory,
} from './store-engine.ts'
import { formatStoreError } from './store-helpers.ts'
import type { WorkspaceStoreRuntime } from './store-types.ts'

function handleHostConfigRevisionFrame(
  runtime: WorkspaceStoreRuntime,
  frame: Extract<
    DesktopHostFrame,
    { type: 'host/settings-updated' | 'host/model-adapters-updated' | 'host/credential-updated' }
  >,
): void {
  const snapshot = runtime.getSnapshot()
  if (frame.type === 'host/settings-updated') {
    runtime.commit({ hostSettingsRevision: snapshot.hostSettingsRevision + 1 })
  } else if (frame.type === 'host/model-adapters-updated') {
    runtime.commit({ hostModelsRevision: snapshot.hostModelsRevision + 1 })
  } else {
    runtime.commit({ hostCredentialsRevision: snapshot.hostCredentialsRevision + 1 })
  }
  if (runtime.getSnapshot().hostStatus?.kind === 'ready') {
    void runtime.hooks.loadSessionModels(true)
  }
}

function handleHostSessionAdded(
  runtime: WorkspaceStoreRuntime,
  frame: Extract<DesktopHostFrame, { type: 'host/session-added' }>,
  revision: number,
): void {
  const { state, hooks } = runtime
  runtime.commit({ pluginRevision: state.snapshot.pluginRevision + 1 })
  state.hostSessionOverlays.set(frame.sessionId, {
    revision,
    added: {
      sessionId: frame.sessionId,
      updatedAt: Date.now(),
      running: false,
      blank: frame.blank,
      ...(frame.cwd === undefined ? {} : { cwd: frame.cwd }),
      ...(frame.agentPreset === undefined ? {} : { agentPreset: frame.agentPreset }),
    },
    detached: false,
  })
  void hooks.refreshSessions()
}

function handleHostSessionStatus(
  runtime: WorkspaceStoreRuntime,
  frame: Extract<DesktopHostFrame, { type: 'host/session-status' }>,
  revision: number,
): void {
  const { state } = runtime
  const snapshot = state.snapshot
  const previous = state.hostSessionOverlays.get(frame.sessionId)
  // 复用全局运行状态；后台标签完成一轮后标记未读，无需额外订阅其输出流。
  const completed =
    !frame.running &&
    snapshot.sessions.some(session => session.sessionId === frame.sessionId && session.running)
  runtime.commit({ pluginRevision: snapshot.pluginRevision + 1 })
  state.hostSessionOverlays.set(frame.sessionId, {
    ...previous,
    revision,
    running: frame.running,
    detached: false,
  })
  const sessions = state.snapshot.sessions.map(session =>
    session.sessionId !== frame.sessionId
      ? session
      : {
          ...session,
          running: frame.running,
          ...(frame.running
            ? { blank: false, updatedAt: Math.max(session.updatedAt, Date.now()) }
            : {}),
        },
  )
  if (frame.running) state.pendingPromptTurns.delete(frame.sessionId)
  const unreadSessionIds =
    completed && !state.snapshot.unreadSessionIds.includes(frame.sessionId)
      ? [...state.snapshot.unreadSessionIds, frame.sessionId]
      : state.snapshot.unreadSessionIds
  runtime.commit({
    sessions,
    unreadSessionIds,
    awaitingResponseSessionIds: frame.running
      ? buildAwaitingResponseIds(state.snapshot, frame.sessionId, false)
      : state.snapshot.awaitingResponseSessionIds,
  })
}

function handleHostSessionRemoved(
  runtime: WorkspaceStoreRuntime,
  frame: Extract<DesktopHostFrame, { type: 'host/session-removed' }>,
  revision: number,
): void {
  const { state, hooks } = runtime
  const previous = state.hostSessionOverlays.get(frame.sessionId)
  runtime.commit({ pluginRevision: state.snapshot.pluginRevision + 1 })
  state.sessionTitleProjections.delete(frame.sessionId)
  state.pluginProjections.delete(frame.sessionId)
  state.hostSessionOverlays.set(frame.sessionId, {
    ...previous,
    revision,
    running: false,
    detached: true,
  })
  const transientPatch = deleteSessionTransientState(state, frame.sessionId)
  const sessions = state.snapshot.sessions.map(session =>
    session.sessionId === frame.sessionId ? { ...session, running: false } : session,
  )
  runtime.commit({
    sessions,
    ...transientPatch,
    // 写句柄释放早于日志删除完成，操作的加载状态由请求自身收口。
    archivingSessionIds: state.snapshot.archivingSessionIds,
  })
  void hooks.refreshSessions()
}

function handleHostAgentError(
  runtime: WorkspaceStoreRuntime,
  frame: Extract<DesktopHostFrame, { type: 'host/agent-error' }>,
): void {
  const { state } = runtime
  state.pendingPromptTurns.delete(frame.sessionId)
  const awaitingResponseSessionIds = buildAwaitingResponseIds(
    state.snapshot,
    frame.sessionId,
    false,
  )
  if (frame.sessionId === state.snapshot.selectedSessionId) {
    runtime.commit({
      awaitingResponseSessionIds,
      error: `智能体运行失败：${formatStoreError(frame.message)}`,
    })
  } else {
    runtime.commit({ awaitingResponseSessionIds })
  }
}

/** 接收经桌面桥转发的全局 Host 帧，更新修订号、归档/工作区覆盖层、命令目录或会话状态。 */
export function acceptHostFrame(runtime: WorkspaceStoreRuntime, input: DesktopHostFrame): void {
  const frame = parseDesktopHostFrame(input)
  if (frame === null) return
  const { state, hooks } = runtime

  if (
    frame.type === 'host/settings-updated' ||
    frame.type === 'host/model-adapters-updated' ||
    frame.type === 'host/credential-updated'
  ) {
    handleHostConfigRevisionFrame(runtime, frame)
    return
  }
  if (frame.type === 'host/goal-activation-changed') {
    if (frame.sessionId === state.snapshot.selectedSessionId) {
      runtime.commit({ pluginRevision: state.snapshot.pluginRevision + 1 })
    }
    return
  }
  if (frame.type === 'host/archived-sessions-changed') {
    const revision = ++state.hostFrameRevision
    state.latestArchivedSessionsFrame = {
      revision,
      archivedSessionIds: frame.archivedSessionIds,
    }
    runtime.commit({
      archivedSessionIds: [...frame.archivedSessionIds],
      sessionArchiveCapability: 'available',
    })
    void hooks.refreshSessions()
    return
  }
  if (
    frame.type === 'host/workspace-changed' ||
    frame.type === 'host/workspace-removed' ||
    frame.type === 'host/workspace-order-changed'
  ) {
    state.workspaceFrames.push({ revision: ++state.hostFrameRevision, frame })
    void hooks.refreshSessions()
    return
  }
  if (frame.type === 'host/commands-changed') {
    invalidateAllCommandDirectories(runtime)
    if (state.snapshot.selectedSessionId !== null) {
      void hooks.loadSessionCommandDirectory(state.snapshot.selectedSessionId, true)
    }
    return
  }
  if (frame.type === 'host/agent-preset-selected') {
    invalidateCommandDirectory(runtime, frame.sessionId)
    if (frame.sessionId === state.snapshot.selectedSessionId) {
      void hooks.loadSessionCommandDirectory(frame.sessionId, true)
    }
    return
  }
  const revision = ++state.hostFrameRevision
  if (frame.type === 'host/session-added') handleHostSessionAdded(runtime, frame, revision)
  else if (frame.type === 'host/session-status') handleHostSessionStatus(runtime, frame, revision)
  else if (frame.type === 'host/session-removed') handleHostSessionRemoved(runtime, frame, revision)
  else handleHostAgentError(runtime, frame)
}
