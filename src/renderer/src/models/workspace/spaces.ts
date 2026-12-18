/**
 * WorkspaceStore 工作空间解析纯函数：集中处理 Work 空间、代码项目选择、会话归属定位与路径解析，
 * 保持 WorkspaceStore 类职责紧凑且符合单文件与函数复杂度规范。
 * 运行在 renderer；无 DOM 或 IPC 副作用。
 */

import { asRecord } from '../../../../shared/validation.ts'
import type { DesktopManagedProject } from '../../../../shared/projects.ts'
import {
  WORK_PROJECT_ID,
  isWorkProject,
  normalizeProjectPath,
  projectContainsPath,
  projectIdForCwd,
  projectPathsOf,
  sessionsForProject,
  type ProjectSummary,
} from '../../domain/project.ts'
import type { SessionSummary } from '../../domain/session.ts'

const ACTIVE_PROJECT_PATHS_STORAGE_KEY = 'mydsh:project-active-paths'

/** 从浏览器本地存储读取每个受管项目上次选中的活动目录映射。 */
export function readActiveProjectPaths(
  storage: Pick<Storage, 'getItem'> | null | undefined,
): Record<string, string> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(ACTIVE_PROJECT_PATHS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = asRecord(JSON.parse(raw))
    if (!parsed) return {}
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim() !== '') result[key] = value
    }
    return result
  } catch {
    return {}
  }
}

/** 将每个受管项目的活动目录映射持久化至本地存储。 */
export function persistActiveProjectPaths(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  activePaths: Readonly<Record<string, string>>,
): void {
  if (!storage) return
  try {
    storage.setItem(ACTIVE_PROJECT_PATHS_STORAGE_KEY, JSON.stringify(activePaths))
  } catch {
    /* 浏览器隐私模式或配额不足时静默降级为内存态。 */
  }
}

/** 校验并解析宿主返回的受管项目列表；旧版/测试桥未实现时返回 null 回退兼容路径。 */
export function parseManagedProjectsResult(
  value: unknown,
): readonly DesktopManagedProject[] | null {
  if (!Array.isArray(value)) return null
  const result: DesktopManagedProject[] = []
  for (const raw of value) {
    const record = asRecord(raw)
    if (
      !record ||
      typeof record.id !== 'string' ||
      typeof record.name !== 'string' ||
      !Array.isArray(record.paths)
    ) {
      return null
    }
    const paths = record.paths.filter(
      (item): item is string => typeof item === 'string' && item !== '',
    )
    if (paths.length === 0) continue
    const sessionIds = Array.isArray(record.sessionIds)
      ? record.sessionIds.filter((item): item is string => typeof item === 'string' && item !== '')
      : []
    result.push({
      id: record.id,
      name: record.name,
      paths,
      sessionIds,
      createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    })
  }
  return result
}

/** 在已派生项目列表中同步切换某项目的当前活动目录，避免额外等待一轮远程刷新。 */
export function applyActivePathToProjects(
  projects: readonly ProjectSummary[],
  projectId: string,
  cwd: string,
): readonly ProjectSummary[] {
  const targetKey = normalizeProjectPath(cwd)
  if (targetKey === '') return projects
  return projects.map(project => {
    if (project.id !== projectId) return project
    const entry = projectPathsOf(project).find(item => normalizeProjectPath(item.cwd) === targetKey)
    if (entry === undefined) return project
    const { projectAccessId: _droppedAccess, ...rest } = project
    return {
      ...rest,
      cwd: entry.cwd,
      activeCwd: entry.cwd,
      ...(entry.projectAccessId === undefined ? {} : { projectAccessId: entry.projectAccessId }),
      ...(project.source === 'workspace' && entry.workspaceId !== undefined
        ? { workspaceId: entry.workspaceId }
        : {}),
    }
  })
}

/** 从宿主操作 `mydshWork.info` 返回值解析通用 Work 目录路径。 */
export function parseWorkWorkspacePath(value: unknown): string | null {
  const record = asRecord(value)
  return typeof record?.path === 'string' && record.path.trim() !== '' ? record.path : null
}

/** 按项目 ID 在代码项目列表与通用 Work 空间之间查找对应项目摘要。 */
export function findWorkspaceSpace(options: {
  readonly projects: readonly ProjectSummary[]
  readonly workProject: ProjectSummary | null
  readonly projectId: string | null | undefined
}): ProjectSummary | undefined {
  const { projects, workProject, projectId } = options
  if (!projectId) return undefined
  if (projectId === WORK_PROJECT_ID) return workProject ?? undefined
  return projects.find(item => item.id === projectId)
}

/**
 * 推导单一代码项目或工作空间选中标识：支持保持当前/记忆的无项目「工作」空间，
 * 有可用代码项目时避免回退为无项目空状态（消除“全部项目”多项目混杂状态）。
 */
export function resolveSingleProjectId(options: {
  readonly projects: readonly ProjectSummary[]
  readonly currentProjectId: string | null
  readonly rememberedProjectId: string | null
  readonly restored: boolean
}): string | null {
  const { projects, currentProjectId, rememberedProjectId, restored } = options
  if (currentProjectId === WORK_PROJECT_ID) return WORK_PROJECT_ID
  if (!restored && rememberedProjectId === WORK_PROJECT_ID) return WORK_PROJECT_ID
  if (projects.length === 0) return null
  if (currentProjectId !== null && projects.some(item => item.id === currentProjectId)) {
    return currentProjectId
  }
  if (!restored && rememberedProjectId !== null) {
    if (projects.some(item => item.id === rememberedProjectId)) return rememberedProjectId
    // 兼容升级前按 cwd 编码保存的旧版项目 ID，自动映射到对应多路径受管项目。
    const migrated = projects.find(item =>
      projectPathsOf(item).some(entry => projectIdForCwd(entry.cwd) === rememberedProjectId),
    )
    if (migrated !== undefined) return migrated.id
  }
  return projects[0]?.id ?? null
}

/** 判断当前选中的工作区标识是否为无项目「工作」空间。 */
export function isWorkSpaceSelected(selectedProjectId: string | null | undefined): boolean {
  return selectedProjectId === WORK_PROJECT_ID
}

/** 查找某个会话归属的工作空间（优先匹配 Work 空间，其次匹配代码项目）。 */
export function findSessionOwnerSpace(options: {
  readonly session: SessionSummary
  readonly projects: readonly ProjectSummary[]
  readonly workProject: ProjectSummary | null
  readonly sessions: readonly SessionSummary[]
}): ProjectSummary | undefined {
  const { session, projects, workProject, sessions } = options
  if (
    workProject !== null &&
    sessionsForProject(sessions, workProject).some(s => s.sessionId === session.sessionId)
  ) {
    return workProject
  }
  const byWorkspace = projects.find(project =>
    sessionsForProject(sessions, project).some(item => item.sessionId === session.sessionId),
  )
  if (byWorkspace !== undefined) return byWorkspace
  if (session.cwd !== undefined) {
    if (workProject !== null && projectContainsPath(workProject, session.cwd)) {
      return workProject
    }
    return projects.find(
      project =>
        project.managedProjectId === undefined && projectContainsPath(project, session.cwd),
    )
  }
  return undefined
}

/** 判断给定项目集合中，Work 空间与代码项目是否匹配。 */
export function spaceSelectionTarget(owner: ProjectSummary | undefined): {
  readonly mode: 'work' | 'project' | 'orphan'
  readonly projectId: string | null
} {
  if (owner === undefined) return { mode: 'orphan', projectId: null }
  if (isWorkProject(owner)) return { mode: 'work', projectId: WORK_PROJECT_ID }
  return { mode: 'project', projectId: owner.id }
}
