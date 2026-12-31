/**
 * 项目与工作区管理操作模块：处理受管项目增删改、拖入目录建项与复用、
 * 多路径活动目录切换、旧版 Workspace CRUD 以及项目受信任能力桥接调用。
 * 运行在 renderer；仅通过受控运行时与桌面桥通信，不持有系统文件句柄。
 */

import {
  parseDesktopFileReferenceCandidates,
  type DesktopFileReferenceCandidate,
} from '../../../../shared/file-references.ts'
import {
  MAX_PROJECT_PATHS,
  type DesktopDroppedDirectoriesResult,
  type DesktopManagedProject,
  type DesktopProjectDeleteResult,
  type DesktopProjectDeleteSessionAction,
} from '../../../../shared/projects.ts'
import {
  parseDesktopWorkspaceChangeResult,
  parseDesktopWorkspaceCreateResult,
  parseDesktopWorkspaceDeleteResult,
  parseDesktopWorkspaceOrderResult,
} from '../../../../shared/workspace-capabilities.ts'
import {
  WORK_PROJECT_ID,
  isWorkProject,
  normalizeProjectPath,
  projectContainsPath,
  projectIdForCwd,
  type ProjectSummary,
} from '../../domain/project.ts'
import {
  persistProjectActivityTimestamps,
  persistProjectManualOrder,
  removeProjectActivityTimestamp,
  removeProjectFromManualOrder,
} from '../../domain/project-order.ts'
import { persistPinnedSessionIds } from '../../domain/session-pins.ts'
import type { DesktopProjectOperation } from '../../platform/contracts.ts'
import {
  applyActivePathToProjects,
  findSessionOwnerSpace,
  findWorkspaceSpace,
  persistActiveProjectPaths,
} from './spaces.ts'
import { formatStoreError } from './store-helpers.ts'
import { getSelectedProject, touchProjectActivity } from './store-navigation.ts'
import { reorderManagedProject } from './store-project-order.ts'
import { MUTATING_PROJECT_OPERATIONS, type WorkspaceStoreRuntime } from './store-types.ts'

/** 切换多路径代码项目当前的活动目录并持久化到本地存储。 */
export function selectProjectPath(
  runtime: WorkspaceStoreRuntime,
  projectId: string,
  cwd: string,
): void {
  const snapshot = runtime.getSnapshot()
  const project = snapshot.projects.find(item => item.id === projectId)
  if (project === undefined || !projectContainsPath(project, cwd)) return
  if (normalizeProjectPath(project.cwd) === normalizeProjectPath(cwd)) return
  const activePathsByProject = { ...snapshot.activePathsByProject, [projectId]: cwd }
  persistActiveProjectPaths(runtime.storage, activePathsByProject)
  touchProjectActivity(runtime, projectId)
  runtime.commit({
    activePathsByProject,
    projects: applyActivePathToProjects(snapshot.projects, projectId, cwd),
    error: null,
  })
}

/** 打开系统目录选择器并校验返回的本地目录路径。 */
export async function pickProjectDirectory(runtime: WorkspaceStoreRuntime): Promise<string | null> {
  if (runtime.getSnapshot().workspaceCapability !== 'available') return null
  const path = await runtime.bridge.host.call('pickWorkspaceDirectory', {})
  if (path === null) return null
  if (typeof path !== 'string' || path === '') throw new Error('运行核心返回了无效的项目目录')
  return path
}

/** 经受限 preload 与主进程校验拖入文件，仅返回真实存在的规范本地目录路径。 */
export async function resolveDroppedDirectories(
  runtime: WorkspaceStoreRuntime,
  files: readonly File[],
): Promise<DesktopDroppedDirectoriesResult | null> {
  const resolver = runtime.bridge.projects?.resolveDroppedDirectories
  if (resolver === undefined || files.length === 0) return null
  return resolver(files)
}

function findDirectoryOwner(
  runtime: WorkspaceStoreRuntime,
  dir: string,
): ProjectSummary | undefined {
  const snapshot = runtime.getSnapshot()
  if (snapshot.workProject !== null && projectContainsPath(snapshot.workProject, dir)) {
    return snapshot.workProject
  }
  return snapshot.projects.find(project => projectContainsPath(project, dir))
}

function focusDirectoryOwner(
  runtime: WorkspaceStoreRuntime,
  owner: ProjectSummary,
  dir: string,
): boolean {
  if (isWorkProject(owner)) {
    runtime.hooks.selectProject(WORK_PROJECT_ID)
  } else {
    runtime.hooks.selectProjectPath(owner.id, dir)
    runtime.hooks.selectProject(owner.id)
  }
  runtime.hooks.closeSettings()
  return true
}

/**
 * 打开拖入的一个或多个本地目录：新目录自动创建项目并打开，已有目录直接切回对应项目与路径。
 * @throws 核心未就绪或创建受管项目失败时抛出错误。
 */
export async function openDroppedDirectories(
  runtime: WorkspaceStoreRuntime,
  directories: readonly string[],
): Promise<boolean> {
  if (runtime.getSnapshot().workspaceCapability !== 'available') {
    throw new Error('等待运行核心连接就绪后再拖入项目文件夹')
  }
  const uniqueDirs: string[] = []
  const seenKeys = new Set<string>()
  for (const dir of directories) {
    const key = normalizeProjectPath(dir)
    if (key === '' || seenKeys.has(key)) continue
    seenKeys.add(key)
    uniqueDirs.push(dir)
  }
  if (uniqueDirs.length === 0) return false

  const newPaths = uniqueDirs.filter(dir => findDirectoryOwner(runtime, dir) === undefined)
  if (newPaths.length === 0) {
    const first = uniqueDirs[0]!
    const owner = findDirectoryOwner(runtime, first)
    return owner === undefined ? false : focusDirectoryOwner(runtime, owner, first)
  }

  const capped = newPaths.slice(0, MAX_PROJECT_PATHS)
  if (runtime.state.managedProjectsSupported) {
    try {
      const created = await createManagedProject(runtime, { paths: capped })
      if (created === null) return false
      runtime.hooks.closeSettings()
      return true
    } catch (error) {
      // 本地快照落后于后台时刷新一次，若目录已归属既有项目则直接打开而不报错。
      await runtime.hooks.refreshSessions()
      const existing = findDirectoryOwner(runtime, capped[0]!)
      if (existing !== undefined) return focusDirectoryOwner(runtime, existing, capped[0]!)
      throw error
    }
  }

  const result = parseDesktopWorkspaceCreateResult(
    await runtime.bridge.host.call('createWorkspace', { path: capped[0]! }),
  )
  await runtime.hooks.refreshSessions()
  runtime.hooks.selectProject(projectIdForCwd(result.workspace.path), true)
  runtime.hooks.closeSettings()
  return true
}

/** 创建受管项目（支持单路径或多路径），刷新列表后切换进入其新建会话态。 */
export async function createManagedProject(
  runtime: WorkspaceStoreRuntime,
  input: { readonly name?: string | undefined; readonly paths: readonly string[] },
): Promise<DesktopManagedProject | null> {
  if (runtime.getSnapshot().workspaceCapability !== 'available') return null
  try {
    const created = (await runtime.bridge.host.call('createManagedProject', {
      ...(input.name === undefined ? {} : { name: input.name }),
      paths: [...input.paths],
    })) as DesktopManagedProject
    touchProjectActivity(runtime, created.id)
    await runtime.hooks.refreshSessions()
    runtime.hooks.selectProject(created.id, true)
    return created
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    throw error
  }
}

/** 更新受管项目的显示名称或挂载路径集合。 */
export async function updateManagedProject(
  runtime: WorkspaceStoreRuntime,
  input: {
    readonly projectId: string
    readonly name?: string | undefined
    readonly paths?: readonly string[] | undefined
  },
): Promise<DesktopManagedProject | null> {
  if (runtime.getSnapshot().workspaceCapability !== 'available') return null
  try {
    const updated = (await runtime.bridge.host.call('updateManagedProject', {
      projectId: input.projectId,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.paths === undefined ? {} : { paths: [...input.paths] }),
    })) as DesktopManagedProject
    touchProjectActivity(runtime, updated.id)
    await runtime.hooks.refreshSessions()
    return updated
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    throw error
  }
}

/** 删除指定受管项目并按用户选择的策略处理关联会话（迁移至 Work、归档或删除）。 */
export async function deleteManagedProject(
  runtime: WorkspaceStoreRuntime,
  projectId: string,
  sessionAction: DesktopProjectDeleteSessionAction,
): Promise<DesktopProjectDeleteResult | null> {
  const { state, bridge, storage, hooks } = runtime
  if (state.snapshot.workspaceCapability !== 'available') return null
  const hostGeneration = state.hostGeneration
  try {
    const result = (await bridge.host.call('deleteManagedProject', {
      projectId,
      sessionAction,
    })) as DesktopProjectDeleteResult
    if (hostGeneration !== state.hostGeneration) return null

    const affectedSet = new Set(result.affectedSessionIds)
    for (const sessionId of affectedSet) {
      state.sessionHistories.delete(sessionId)
      state.sessionControlProjections.delete(sessionId)
      state.commandDirectories.delete(sessionId)
      state.commandExecutions.delete(sessionId)
    }

    const snapshot = state.snapshot
    const nextActivePaths = { ...snapshot.activePathsByProject }
    delete nextActivePaths[projectId]
    persistActiveProjectPaths(storage, nextActivePaths)

    const nextActivityTimestamps = removeProjectActivityTimestamp(
      snapshot.projectActivityTimestamps,
      projectId,
    )
    if (nextActivityTimestamps !== snapshot.projectActivityTimestamps) {
      persistProjectActivityTimestamps(storage, nextActivityTimestamps)
    }
    const nextManualOrder = removeProjectFromManualOrder(snapshot.projectManualOrder, projectId)
    if (nextManualOrder !== snapshot.projectManualOrder) {
      persistProjectManualOrder(storage, nextManualOrder)
    }

    const nextOpened = snapshot.openedSessionIds.filter(id => !affectedSet.has(id))
    const nextUnread = snapshot.unreadSessionIds.filter(id => !affectedSet.has(id))
    const nextPinned =
      sessionAction === 'delete-sessions'
        ? persistPinnedSessionIds(
            storage,
            snapshot.pinnedSessionIds.filter(id => !affectedSet.has(id)),
          )
        : snapshot.pinnedSessionIds

    let nextSelectedProjectId = snapshot.selectedProjectId
    if (snapshot.selectedProjectId === projectId) {
      nextSelectedProjectId =
        sessionAction === 'move-to-work' && result.affectedSessionIds.length > 0
          ? WORK_PROJECT_ID
          : null
    }
    const nextSelectedSessionId =
      snapshot.selectedSessionId !== null && affectedSet.has(snapshot.selectedSessionId)
        ? null
        : snapshot.selectedSessionId

    runtime.commit({
      activePathsByProject: nextActivePaths,
      projectActivityTimestamps: nextActivityTimestamps,
      projectManualOrder: nextManualOrder,
      openedSessionIds: nextOpened,
      unreadSessionIds: nextUnread,
      pinnedSessionIds: nextPinned,
      selectedProjectId: nextSelectedProjectId,
      selectedSessionId: nextSelectedSessionId,
      archivedSessionIds: [...result.archivedSessionIds],
      error: null,
    })
    await hooks.refreshSessions()
    return result
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    throw error
  }
}

/** 弹窗选择本地目录并创建项目或兼容旧版 Workspace。 */
export async function createWorkspace(runtime: WorkspaceStoreRuntime): Promise<boolean> {
  if (runtime.getSnapshot().workspaceCapability !== 'available') return false
  const path = await runtime.bridge.host.call('pickWorkspaceDirectory', {})
  if (path === null) return false
  if (typeof path !== 'string' || path === '') throw new Error('运行核心返回了无效的项目目录')
  if (runtime.state.managedProjectsSupported) {
    return (await createManagedProject(runtime, { paths: [path] })) !== null
  }
  const result = parseDesktopWorkspaceCreateResult(
    await runtime.bridge.host.call('createWorkspace', { path }),
  )
  await runtime.hooks.refreshSessions()
  runtime.hooks.selectProject(projectIdForCwd(result.workspace.path), true)
  return true
}

/** 重命名指定项目或旧版 Workspace。 */
export async function renameWorkspace(
  runtime: WorkspaceStoreRuntime,
  projectId: string,
  title: string,
): Promise<boolean> {
  const project = runtime.getSnapshot().projects.find(item => item.id === projectId)
  if (project?.source !== 'workspace' || title.trim() === '') return false
  if (project.managedProjectId !== undefined) {
    try {
      const updated = await updateManagedProject(runtime, {
        projectId: project.managedProjectId,
        name: title.trim(),
      })
      return updated !== null
    } catch {
      return false
    }
  }
  try {
    parseDesktopWorkspaceChangeResult(
      await runtime.bridge.host.call('renameWorkspace', {
        workspaceId: project.workspaceId,
        title: title.trim(),
      }),
    )
    await runtime.hooks.refreshSessions()
    return true
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return false
  }
}

/** 移除非受管的旧版 Workspace。 */
export async function removeWorkspace(
  runtime: WorkspaceStoreRuntime,
  projectId: string,
): Promise<boolean> {
  const project = runtime.getSnapshot().projects.find(item => item.id === projectId)
  if (project?.source !== 'workspace' || project.managedProjectId !== undefined) return false
  try {
    parseDesktopWorkspaceDeleteResult(
      await runtime.bridge.host.call('removeWorkspace', { workspaceId: project.workspaceId }),
    )
    await runtime.hooks.refreshSessions()
    return true
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return false
  }
}

/** 调整项目或旧版 Workspace 的排列顺序。 */
export async function reorderWorkspace(
  runtime: WorkspaceStoreRuntime,
  projectId: string,
  beforeProjectId?: string,
): Promise<boolean> {
  const projects = runtime.getSnapshot().projects
  const project = projects.find(item => item.id === projectId)
  const beforeProject =
    beforeProjectId === undefined ? undefined : projects.find(item => item.id === beforeProjectId)
  if (
    project?.source !== 'workspace' ||
    (beforeProjectId !== undefined && beforeProject?.source !== 'workspace')
  ) {
    return false
  }
  if (project.managedProjectId !== undefined) {
    return reorderManagedProject(
      runtime,
      project.managedProjectId,
      beforeProject?.managedProjectId ?? null,
    )
  }
  try {
    parseDesktopWorkspaceOrderResult(
      await runtime.bridge.host.call('reorderWorkspace', {
        workspaceId: project.workspaceId,
        ...(beforeProject?.source === 'workspace'
          ? { beforeWorkspaceId: beforeProject.workspaceId }
          : {}),
      }),
    )
    await runtime.hooks.refreshSessions()
    return true
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return false
  }
}

/** 透传受限 Host 操作调用。 */
export function callHost(
  runtime: WorkspaceStoreRuntime,
  operation: string,
  payload: Record<string, unknown> = {},
): Promise<unknown> {
  return runtime.bridge.host.call(operation, payload)
}

/** 按关键词查询指定会话下的 `@` 文件引用候选列表。 */
export async function listFileReferences(
  runtime: WorkspaceStoreRuntime,
  sessionId: string,
  query: string,
): Promise<readonly DesktopFileReferenceCandidate[]> {
  return parseDesktopFileReferenceCandidates(
    await runtime.bridge.host.call('listFileReferences', { sessionId, query }),
  )
}

/**
 * 解析拖入输入框的项目内文件对象，将其转换为受信任的项目相对路径引用候选。
 * @throws 当前桌面桥不支持或项目未进入受信任访问范围时抛出中文错误。
 */
export async function resolveDroppedProjectFiles(
  runtime: WorkspaceStoreRuntime,
  files: readonly File[],
  sessionId = runtime.getSnapshot().selectedSessionId,
): Promise<readonly DesktopFileReferenceCandidate[]> {
  const snapshot = runtime.getSnapshot()
  const session = snapshot.sessions.find(item => item.sessionId === sessionId)
  const owner =
    session === undefined
      ? undefined
      : findSessionOwnerSpace({
          session,
          projects: snapshot.projects,
          workProject: snapshot.workProject,
          sessions: snapshot.sessions,
        })
  const project = owner ?? getSelectedProject(snapshot)
  const api = runtime.bridge.attachments
  if (api?.resolveDroppedFiles === undefined) {
    throw new Error('当前桌面桥版本不支持拖入项目文件；请重新启动更新后的 MyDSH')
  }
  if (project?.projectAccessId === undefined) {
    throw new Error('当前会话没有可验证的项目目录，无法创建文件引用')
  }
  return parseDesktopFileReferenceCandidates(
    await api.resolveDroppedFiles(project.projectAccessId, files),
  )
}

/**
 * 使用主进程签发的受信任项目访问 ID 执行文件或 Git 操作，并在写操作后刷新项目活跃时间。
 * @throws 桌面桥未实现项目服务、项目无目录或未获得访问授权时抛出中文错误。
 */
export async function callProject(
  runtime: WorkspaceStoreRuntime,
  operation: DesktopProjectOperation,
  payload: Record<string, unknown> = {},
  overrideProject?: ProjectSummary,
): Promise<unknown> {
  const project = overrideProject ?? getSelectedProject(runtime.getSnapshot())
  if (runtime.bridge.projects === undefined) throw new Error('当前桌面桥不支持项目能力')
  if (project === undefined || project.cwd === undefined) {
    throw new Error('请先选择一个有工作目录的项目')
  }
  if (project.projectAccessId === undefined) {
    throw new Error('当前项目尚未进入受信任的项目访问范围')
  }
  const result = await runtime.bridge.projects.call(operation, {
    ...payload,
    projectId: project.projectAccessId,
  })
  if (MUTATING_PROJECT_OPERATIONS.has(operation) && !isWorkProject(project)) {
    touchProjectActivity(runtime, project.id)
  }
  return result
}

/** 在系统文件管理器中显示指定项目根目录。 */
export async function revealProject(
  runtime: WorkspaceStoreRuntime,
  projectId: string,
): Promise<boolean> {
  const snapshot = runtime.getSnapshot()
  const project = findWorkspaceSpace({
    projects: snapshot.projects,
    workProject: snapshot.workProject,
    projectId,
  })
  if (runtime.bridge.projects === undefined || project?.projectAccessId === undefined) return false
  try {
    await runtime.bridge.projects.call('revealInFinder', { projectId: project.projectAccessId })
    return true
  } catch (error) {
    runtime.commit({ error: formatStoreError(error) })
    return false
  }
}
