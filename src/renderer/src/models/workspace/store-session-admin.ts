/**
 * 会话管理操作模块：负责会话归档、取消归档、删除归档会话、重命名、全文检索、
 * 分叉会话、工作区内会话排序及完整会话日志导出。
 * 运行在 renderer；通过受控运行时经桌面桥请求主进程，不持有持久化连接句柄。
 */

import {
  parseDesktopSessionForkResult,
  parseDesktopSessionRenameResult,
  parseDesktopSessionSearchResult,
  sanitizeDesktopSessionSearchQuery,
  type DesktopSessionSearchResult,
} from '../../../../shared/session-capabilities.ts'
import {
  parseDesktopWorkspaceArchiveSnapshot,
  parseDesktopWorkspaceChangeResult,
} from '../../../../shared/workspace-capabilities.ts'
import type { DesktopSessionLogExportResult } from '../../platform/contracts.ts'
import { findWorkspaceSpace } from './spaces.ts'
import { deleteSessionTransientState } from './store-engine.ts'
import { formatStoreError, parseSessionLogExportResult } from './store-helpers.ts'
import { applySessionTitleProjection } from './store-projections.ts'
import type { WorkspaceStoreRuntime } from './store-types.ts'

async function setSessionArchived(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  archived: boolean,
): Promise<boolean> {
  const { state, bridge, hooks } = runtime
  const snapshot = state.snapshot
  const sourceList = archived ? snapshot.sessions : snapshot.archivedSessions
  if (
    snapshot.sessionArchiveCapability !== 'available' ||
    snapshot.archivedSessionIds.includes(sessionId) === archived ||
    snapshot.archivingSessionIds.includes(sessionId) ||
    !sourceList.some(session => session.sessionId === sessionId)
  ) {
    return false
  }
  const hostGeneration = state.hostGeneration
  runtime.commit({
    archivingSessionIds: [...snapshot.archivingSessionIds, sessionId],
    error: null,
  })
  try {
    const operation = archived ? 'archiveSession' : 'unarchiveSession'
    const value = await bridge.host.call(operation, { sessionId })
    if (hostGeneration !== state.hostGeneration) return false
    const archiveSnapshot = parseDesktopWorkspaceArchiveSnapshot(value)
    runtime.commit({
      archivedSessionIds: [...archiveSnapshot.archivedSessionIds],
      sessionArchiveCapability: 'available',
    })
    await hooks.refreshSessions()
    return hostGeneration === state.hostGeneration
  } catch (error) {
    if (hostGeneration === state.hostGeneration) {
      runtime.commit({ error: formatStoreError(error) })
    }
    return false
  } finally {
    if (hostGeneration === state.hostGeneration) {
      runtime.commit({
        archivingSessionIds: state.snapshot.archivingSessionIds.filter(id => id !== sessionId),
      })
    }
  }
}

/** 归档指定原生会话。 */
export function archiveSession(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
): Promise<boolean> {
  return setSessionArchived(runtime, sessionId, true)
}

/** 取消归档指定原生会话并恢复至原工作区。 */
export function unarchiveSession(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
): Promise<boolean> {
  return setSessionArchived(runtime, sessionId, false)
}

/**
 * 永久删除已归档的原生会话并清理其本地瞬态缓存。
 * @throws 核心删除失败时抛出规范化后的中文错误。
 */
export async function deleteArchivedSession(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  refresh = true,
): Promise<boolean> {
  const { state, bridge, hooks } = runtime
  const snapshot = state.snapshot
  if (
    snapshot.sessionArchiveCapability !== 'available' ||
    !snapshot.archivedSessionIds.includes(sessionId) ||
    snapshot.archivingSessionIds.includes(sessionId)
  ) {
    return false
  }
  const hostGeneration = state.hostGeneration
  runtime.commit({
    archivingSessionIds: [...snapshot.archivingSessionIds, sessionId],
    error: null,
  })
  try {
    const value = await bridge.host.call('deleteArchivedSession', { sessionId })
    if (hostGeneration !== state.hostGeneration) return false
    const archive = parseDesktopWorkspaceArchiveSnapshot(value)
    runtime.commit({
      ...deleteSessionTransientState(state, sessionId),
      archivedSessionIds: [...archive.archivedSessionIds],
    })
    if (refresh) await hooks.refreshSessions()
    return hostGeneration === state.hostGeneration
  } catch (error) {
    if (hostGeneration !== state.hostGeneration) return false
    throw new Error(formatStoreError(error), { cause: error })
  } finally {
    if (hostGeneration === state.hostGeneration) {
      runtime.commit({
        archivingSessionIds: state.snapshot.archivingSessionIds.filter(id => id !== sessionId),
      })
    }
  }
}

/** 重命名指定非空白原生会话，按运行核心权威返回更新标题投影。 */
export async function renameSession(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  title: string,
): Promise<boolean> {
  const session = runtime.getSnapshot().sessions.find(item => item.sessionId === sessionId)
  if (session === undefined || session.blank || title.trim() === '') return false
  try {
    const result = parseDesktopSessionRenameResult(
      await runtime.bridge.host.call('renameSession', { sessionId, title }),
    )
    applySessionTitleProjection(runtime, sessionId, result.title, result.seq)
    return true
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return false
  }
}

/**
 * 在本地会话历史中执行全文检索。
 * @throws 当前桌面桥未实现 `searchSessions` 时抛出中文错误。
 */
export async function searchSessions(
  runtime: WorkspaceStoreRuntime,
  query: string,
): Promise<DesktopSessionSearchResult> {
  const normalized = sanitizeDesktopSessionSearchQuery(query).trim()
  if (normalized === '') return { items: [], hasMore: false }
  if (runtime.bridge.host.searchSessions === undefined) {
    throw new Error('当前桌面桥不支持会话内容搜索')
  }
  return parseDesktopSessionSearchResult(await runtime.bridge.host.searchSessions(normalized))
}

/** 取消正在进行的会话全文搜索请求。 */
export function cancelSessionSearch(runtime: WorkspaceStoreRuntime): void {
  const cancel = runtime.bridge.host.cancelSessionSearch
  if (cancel !== undefined) void cancel().catch(() => undefined)
}

/** 从指定非空白会话分叉创建独立子会话，并在归属附加失败时给出引导提示。 */
export async function forkSession(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
): Promise<boolean> {
  const source = runtime.getSnapshot().sessions.find(item => item.sessionId === sessionId)
  if (source === undefined || source.blank) return false
  try {
    const result = parseDesktopSessionForkResult(
      await runtime.bridge.host.call('forkSession', { sessionId }),
    )
    await runtime.hooks.refreshSessions()
    if (runtime.getSnapshot().sessions.some(session => session.sessionId === result.sessionId)) {
      runtime.hooks.selectSession(result.sessionId)
    }
    if (result.workspaceAttachFailed) {
      runtime.commit({
        error:
          '分叉会话已经创建，但未能附加回原项目；请在“设置 → 已归档会话 → 未归属历史会话”中查看。',
      })
    }
    return true
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return false
  }
}

/** 调整指定工作空间或受管项目内会话的排列顺序。 */
export async function reorderWorkspaceSession(
  runtime: WorkspaceStoreRuntime,
  projectId: string,
  sessionId: string,
  beforeSessionId?: string,
): Promise<boolean> {
  const { bridge, hooks } = runtime
  const snapshot = runtime.getSnapshot()
  const project = findWorkspaceSpace({
    projects: snapshot.projects,
    workProject: snapshot.workProject,
    projectId,
  })
  if (
    project?.source !== 'workspace' ||
    !project.sessionIds.includes(sessionId) ||
    (beforeSessionId !== undefined && !project.sessionIds.includes(beforeSessionId))
  ) {
    return false
  }
  if (project.managedProjectId !== undefined) {
    try {
      await bridge.host.call('reorderManagedProjectSession', {
        projectId: project.managedProjectId,
        sessionId,
        beforeSessionId: beforeSessionId ?? null,
      })
      await hooks.refreshSessions()
      return true
    } catch (error) {
      runtime.commit({ error: formatStoreError(error) })
      return false
    }
  }

  // 兼容非受管工作区与 Work 空间：向会话所属底层 Workspace 提交重排。
  const ownerWorkspace = snapshot.workspaces.find(ws => ws.sessionIds.includes(sessionId))
  const targetWorkspaceId = ownerWorkspace?.workspaceId ?? project.workspaceId
  let effectiveBeforeId = beforeSessionId
  if (
    beforeSessionId !== undefined &&
    ownerWorkspace !== undefined &&
    !ownerWorkspace.sessionIds.includes(beforeSessionId)
  ) {
    const anchorIndex = project.sessionIds.indexOf(beforeSessionId)
    effectiveBeforeId = project.sessionIds
      .slice(anchorIndex + 1)
      .find(candidate => candidate !== sessionId && ownerWorkspace.sessionIds.includes(candidate))
  }
  try {
    parseDesktopWorkspaceChangeResult(
      await bridge.host.call('reorderWorkspaceSession', {
        workspaceId: targetWorkspaceId,
        sessionId,
        ...(effectiveBeforeId === undefined ? {} : { beforeSessionId: effectiveBeforeId }),
      }),
    )
    await hooks.refreshSessions()
    return true
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return false
  }
}

/**
 * 导出指定或当前选中会话的完整日志。
 * @throws 未选中会话、桌面桥不支持导出或主进程返回非法结果时抛出中文错误。
 */
export async function exportSelectedSessionLog(
  runtime: WorkspaceStoreRuntime,
  sessionId = runtime.getSnapshot().selectedSessionId,
): Promise<DesktopSessionLogExportResult> {
  if (sessionId === null) throw new Error('请先选择要导出的会话')
  if (runtime.bridge.sessionExports === undefined) {
    throw new Error('当前桌面桥不支持会话日志导出')
  }
  return parseSessionLogExportResult(await runtime.bridge.sessionExports.save(sessionId))
}
