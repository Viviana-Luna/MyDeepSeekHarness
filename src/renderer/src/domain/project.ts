/**
 * 工作区与项目领域模型：推导代码项目列表、通用 Work 空间与未归属历史会话，并解析草稿与会话归属。
 * 运行在 renderer；纯函数集合，不依赖 DOM 或 Electron 句柄。
 */

import type { DesktopManagedProject } from '../../../shared/projects.ts'
import type { DesktopWorkspaceView } from '../../../shared/workspace-capabilities.ts'
import type { DesktopProjectDescriptor } from '../platform/contracts.ts'
import type { SessionSummary } from './session.ts'

/** 遗留未归属会话常量标识（仅用于兼容旧数据判定，不再作为侧栏项目返回）。 */
export const UNGROUPED_PROJECT_ID = 'project:ungrouped'

/** 通用无项目 Work 空间的固定前端项目标识。 */
export const WORK_PROJECT_ID = 'project:work'

/** 单个受管项目名下的本地目录条目（按配置顺序排列，首项为主路径）。 */
export interface ProjectPathEntry {
  readonly cwd: string
  readonly displayPath: string
  readonly name: string
  readonly projectAccessId?: string | undefined
  readonly workspaceId?: string | undefined
  readonly isPrimary: boolean
}

interface ProjectSummaryBase {
  id: string
  managedProjectId?: string | undefined
  projectAccessId?: string
  isWork?: boolean
  name: string
  displayPath: string
  paths?: readonly ProjectPathEntry[] | undefined
  activeCwd?: string | undefined
  sessionCount: number
  lastActivity: number
  /** 项目创建时间（毫秒时间戳），用于按创建时间排序。 */
  createdAt?: number | undefined
  /** 项目名下非空白原生会话的最近更新时间（毫秒时间戳），无真实会话时为 0。 */
  latestSessionActivity?: number | undefined
}

/** 前端工作区摘要（代码项目或通用 Work 空间）。 */
export type ProjectSummary = ProjectSummaryBase &
  (
    | {
        source: 'workspace'
        workspaceId: string
        cwd: string
        sessionIds: readonly string[]
      }
    | {
        source: 'legacy'
        cwd?: string
        sessionIds?: readonly string[]
      }
  )

/** 工作空间聚合结果：代码项目列表、固定 Work 空间以及未归属历史会话。 */
export interface DerivedWorkspaceSpaces {
  readonly projects: readonly ProjectSummary[]
  readonly workProject: ProjectSummary
  readonly orphanSessions: readonly SessionSummary[]
}

function projectName(cwd: string): string {
  return cwd.split(/[\\/]/u).findLast(part => part !== '') ?? cwd
}

/** 将绝对目录路径格式化为展示友好的短路径（macOS 家目录折叠为 `~`）。 */
export function formatProjectDisplayPath(cwd: string): string {
  const home = /^\/Users\/[^/]+(?=\/|$)/u.exec(cwd)?.[0]
  return home === undefined ? cwd : `~${cwd.slice(home.length)}`
}

function displayPath(cwd: string): string {
  return formatProjectDisplayPath(cwd)
}

/** 返回项目的全部有序路径条目；受管 0 路径项目返回空数组，单路径或兼容对象自动补齐为单元素数组。 */
export function projectPathsOf(project: ProjectSummary | undefined): readonly ProjectPathEntry[] {
  if (project === undefined) return []
  if (project.paths !== undefined) return project.paths
  if (project.cwd === undefined || project.cwd === '') return []
  return [
    {
      cwd: project.cwd,
      displayPath: formatProjectDisplayPath(project.cwd),
      name: projectName(project.cwd),
      ...(project.projectAccessId === undefined
        ? {}
        : { projectAccessId: project.projectAccessId }),
      ...(project.source === 'workspace' ? { workspaceId: project.workspaceId } : {}),
      isPrimary: true,
    },
  ]
}

/** 判断指定目录路径是否属于该项目配置的任意一个路径。 */
export function projectContainsPath(
  project: ProjectSummary | undefined,
  cwd: string | null | undefined,
): boolean {
  const target = normalizeProjectPath(cwd)
  if (project === undefined || target === '') return false
  return projectPathsOf(project).some(entry => normalizeProjectPath(entry.cwd) === target)
}

/** 解析项目下某路径的简短目录名，供多路径会话列表打标。 */
export function projectPathBadge(
  project: ProjectSummary | undefined,
  cwd: string | null | undefined,
): string | null {
  if (project === undefined || projectPathsOf(project).length <= 1) return null
  const target = normalizeProjectPath(cwd)
  if (target === '') return null
  const matched = projectPathsOf(project).find(entry => normalizeProjectPath(entry.cwd) === target)
  return matched?.name ?? projectName(cwd ?? '')
}

/** 归一化目录路径用于跨平台比较（去除尾部分隔符，Windows 路径统一斜杠并大小写折叠）。 */
export function normalizeProjectPath(path: string | null | undefined): string {
  if (typeof path !== 'string') return ''
  const trimmed = path.trim()
  if (trimmed === '') return ''
  const stripped =
    trimmed.length > 1 && (trimmed.endsWith('/') || trimmed.endsWith('\\'))
      ? trimmed.replace(/[\\/]+$/u, '') || trimmed[0]!
      : trimmed
  return /^[A-Za-z]:/u.test(stripped)
    ? stripped.replaceAll('\\', '/').toLocaleLowerCase()
    : stripped
}

/** 判断项目摘要是否为通用无项目 Work 空间。 */
export function isWorkProject(project: Pick<ProjectSummary, 'id' | 'isWork'> | undefined): boolean {
  return project !== undefined && (project.isWork === true || project.id === WORK_PROJECT_ID)
}

/** 根据规范工作目录路径生成前端项目 ID。 */
export function projectIdForCwd(cwd: string): string {
  return `project:${encodeURIComponent(cwd)}`
}

/** 校验并解析主进程返回的可信项目访问描述符数组。 */
export function parseDesktopProjects(value: unknown): DesktopProjectDescriptor[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return []
    const record = item as Record<string, unknown>
    if (
      typeof record.id !== 'string' ||
      typeof record.name !== 'string' ||
      typeof record.cwd !== 'string' ||
      typeof record.displayPath !== 'string'
    )
      return []
    return [
      {
        id: record.id,
        name: record.name,
        cwd: record.cwd,
        displayPath: record.displayPath,
        sessionCount: Number(record.sessionCount) || 0,
        lastActivity: Number(record.lastActivity) || 0,
      },
    ]
  })
}

function buildWorkProjectSummary(options: {
  readonly sessionsById: ReadonlyMap<string, SessionSummary>
  readonly registeredByPath: ReadonlyMap<string, DesktopProjectDescriptor>
  readonly workWorkspace: DesktopWorkspaceView | undefined
  readonly workWorkspacePath: string | null | undefined
  readonly excludedSessionIds?: ReadonlySet<string> | undefined
}): ProjectSummary {
  const { sessionsById, registeredByPath, workWorkspace, workWorkspacePath, excludedSessionIds } =
    options
  const isOwnedElsewhere = (sessionId: string): boolean =>
    excludedSessionIds !== undefined && excludedSessionIds.has(sessionId)
  if (workWorkspace !== undefined) {
    const registered = registeredByPath.get(normalizeProjectPath(workWorkspace.path))
    const ownSessionIds = workWorkspace.sessionIds.filter(id => !isOwnedElsewhere(id))
    const visibleSessions = ownSessionIds.flatMap(sessionId => {
      const session = sessionsById.get(sessionId)
      return session === undefined ? [] : [session]
    })
    return {
      source: 'workspace',
      isWork: true,
      id: WORK_PROJECT_ID,
      ...(registered === undefined ? {} : { projectAccessId: registered.id }),
      workspaceId: workWorkspace.workspaceId,
      name: 'Work',
      cwd: workWorkspace.path,
      displayPath: displayPath(workWorkspace.path),
      sessionIds: ownSessionIds,
      sessionCount: visibleSessions.length,
      lastActivity: visibleSessions.reduce(
        (latest, session) => Math.max(latest, session.updatedAt),
        Date.parse(workWorkspace.updatedAt),
      ),
    }
  }
  const normalizedPath = normalizeProjectPath(workWorkspacePath)
  const registered = normalizedPath === '' ? undefined : registeredByPath.get(normalizedPath)
  const matchedSessions =
    normalizedPath === ''
      ? []
      : [...sessionsById.values()].filter(
          session =>
            !isOwnedElsewhere(session.sessionId) &&
            normalizeProjectPath(session.cwd) === normalizedPath,
        )
  return {
    source: 'legacy',
    isWork: true,
    id: WORK_PROJECT_ID,
    ...(registered === undefined ? {} : { projectAccessId: registered.id }),
    name: 'Work',
    ...(typeof workWorkspacePath === 'string' && workWorkspacePath.trim() !== ''
      ? { cwd: workWorkspacePath, displayPath: displayPath(workWorkspacePath) }
      : { displayPath: '通用工作空间' }),
    sessionIds: matchedSessions.map(item => item.sessionId),
    sessionCount: matchedSessions.length,
    lastActivity: matchedSessions.reduce(
      (latest, session) => Math.max(latest, session.updatedAt),
      0,
    ),
  }
}

/** 从 Legacy Session 列表与授权项目快照推导代码项目列表（不含「无项目对话」伪项目）。 */
export function deriveProjects(
  sessions: readonly SessionSummary[],
  registeredProjects: readonly DesktopProjectDescriptor[] = [],
  workWorkspacePath?: string | null,
): ProjectSummary[] {
  const normalizedWork = normalizeProjectPath(workWorkspacePath)
  if (registeredProjects.length > 0) {
    const nonBlankActivityByCwd = new Map<string, number>()
    for (const session of sessions) {
      if (session.blank || session.cwd === undefined) continue
      const key = normalizeProjectPath(session.cwd)
      if (key === '') continue
      nonBlankActivityByCwd.set(
        key,
        Math.max(nonBlankActivityByCwd.get(key) ?? 0, session.updatedAt),
      )
    }
    return registeredProjects
      .filter(
        project => normalizedWork === '' || normalizeProjectPath(project.cwd) !== normalizedWork,
      )
      .map(project => {
        const key = normalizeProjectPath(project.cwd)
        let latestSessionActivity = 0
        if (sessions.length > 0) {
          latestSessionActivity = nonBlankActivityByCwd.get(key) ?? 0
        } else if (project.sessionCount > 0) {
          latestSessionActivity = project.lastActivity
        }
        return {
          ...project,
          projectAccessId: project.id,
          source: 'legacy' as const,
          latestSessionActivity,
        }
      })
      .toSorted(
        (left, right) =>
          right.lastActivity - left.lastActivity || left.name.localeCompare(right.name),
      )
  }
  const projects = new Map<string, ProjectSummary>()
  for (const session of sessions) {
    if (session.cwd === undefined) continue
    if (normalizedWork !== '' && normalizeProjectPath(session.cwd) === normalizedWork) continue
    const id = projectIdForCwd(session.cwd)
    const current = projects.get(id)
    if (current === undefined) {
      projects.set(id, {
        source: 'legacy',
        id,
        name: projectName(session.cwd),
        cwd: session.cwd,
        displayPath: displayPath(session.cwd),
        sessionCount: 1,
        lastActivity: session.updatedAt,
        latestSessionActivity: session.blank ? 0 : session.updatedAt,
      })
    } else {
      current.sessionCount += 1
      current.lastActivity = Math.max(current.lastActivity, session.updatedAt)
      if (!session.blank) {
        current.latestSessionActivity = Math.max(
          current.latestSessionActivity ?? 0,
          session.updatedAt,
        )
      }
    }
  }
  return [...projects.values()].toSorted(
    (left, right) => right.lastActivity - left.lastActivity || left.name.localeCompare(right.name),
  )
}

function formatSummaryDisplayPath(paths: readonly ProjectPathEntry[]): string {
  const first = paths[0]
  if (first === undefined) return '未挂载本地路径'
  return paths.length > 1
    ? `${first.displayPath} 等 ${String(paths.length)} 个路径`
    : first.displayPath
}

function buildManagedProjectSummary(options: {
  readonly managed: DesktopManagedProject
  readonly sessionsById: ReadonlyMap<string, SessionSummary>
  readonly workspacesByPath: ReadonlyMap<string, DesktopWorkspaceView>
  readonly registeredByPath: ReadonlyMap<string, DesktopProjectDescriptor>
  readonly workWorkspace: DesktopWorkspaceView | undefined
  readonly activeCwd: string | undefined
}): ProjectSummary {
  const { managed, sessionsById, workspacesByPath, registeredByPath, workWorkspace, activeCwd } =
    options
  const pathEntries: ProjectPathEntry[] = managed.paths.map((path, index) => {
    const key = normalizeProjectPath(path)
    const registered = registeredByPath.get(key)
    const workspace = workspacesByPath.get(key)
    return {
      cwd: path,
      displayPath: displayPath(path),
      name: projectName(path),
      ...(registered === undefined ? {} : { projectAccessId: registered.id }),
      ...(workspace === undefined ? {} : { workspaceId: workspace.workspaceId }),
      isPrimary: index === 0,
    }
  })
  const normalizedActive = normalizeProjectPath(activeCwd)
  const activeEntry =
    (normalizedActive === ''
      ? undefined
      : pathEntries.find(entry => normalizeProjectPath(entry.cwd) === normalizedActive)) ??
    pathEntries[0]
  // 会话严格归属于受管项目自身持久化的 sessionIds，不再按路径聚合无关会话。
  const orderedSessionIds = [...managed.sessionIds]
  const visibleSessions = orderedSessionIds.flatMap(id => {
    const session = sessionsById.get(id)
    return session === undefined ? [] : [session]
  })
  const fallbackWorkspaceId =
    activeEntry?.workspaceId ??
    pathEntries.find(entry => entry.workspaceId !== undefined)?.workspaceId ??
    workWorkspace?.workspaceId ??
    managed.id
  const latestWorkspaceTime = pathEntries.reduce(
    (latest, entry) => {
      const ws = workspacesByPath.get(normalizeProjectPath(entry.cwd))
      return ws === undefined ? latest : Math.max(latest, Date.parse(ws.updatedAt) || 0)
    },
    Date.parse(managed.updatedAt) || 0,
  )
  const latestSessionActivity = visibleSessions.reduce(
    (latest, session) => (session.blank ? latest : Math.max(latest, session.updatedAt)),
    0,
  )
  return {
    source: 'workspace',
    id: managed.id,
    managedProjectId: managed.id,
    ...(activeEntry?.projectAccessId === undefined
      ? {}
      : { projectAccessId: activeEntry.projectAccessId }),
    workspaceId: fallbackWorkspaceId,
    name: managed.name,
    cwd: activeEntry?.cwd ?? '',
    ...(activeEntry === undefined ? {} : { activeCwd: activeEntry.cwd }),
    displayPath: formatSummaryDisplayPath(pathEntries),
    paths: pathEntries,
    sessionIds: orderedSessionIds,
    sessionCount: visibleSessions.length,
    createdAt: Date.parse(managed.createdAt) || 0,
    latestSessionActivity,
    lastActivity: visibleSessions.reduce(
      (latest, session) => Math.max(latest, session.updatedAt),
      latestWorkspaceTime,
    ),
  }
}

function buildFallbackWorkspaceProject(options: {
  readonly workspace: DesktopWorkspaceView
  readonly sessionsById: ReadonlyMap<string, SessionSummary>
  readonly registeredByPath: ReadonlyMap<string, DesktopProjectDescriptor>
}): ProjectSummary {
  const { workspace, sessionsById, registeredByPath } = options
  const registered = registeredByPath.get(normalizeProjectPath(workspace.path))
  const visibleSessions = workspace.sessionIds.flatMap(id => {
    const session = sessionsById.get(id)
    return session === undefined ? [] : [session]
  })
  const entry: ProjectPathEntry = {
    cwd: workspace.path,
    displayPath: displayPath(workspace.path),
    name: projectName(workspace.path),
    ...(registered === undefined ? {} : { projectAccessId: registered.id }),
    workspaceId: workspace.workspaceId,
    isPrimary: true,
  }
  const latestSessionActivity = visibleSessions.reduce(
    (latest, session) => (session.blank ? latest : Math.max(latest, session.updatedAt)),
    0,
  )
  return {
    source: 'workspace',
    id: projectIdForCwd(workspace.path),
    ...(registered === undefined ? {} : { projectAccessId: registered.id }),
    workspaceId: workspace.workspaceId,
    name: workspace.title.trim() || projectName(workspace.path),
    cwd: workspace.path,
    activeCwd: workspace.path,
    displayPath: displayPath(workspace.path),
    paths: [entry],
    sessionIds: [...workspace.sessionIds],
    sessionCount: visibleSessions.length,
    createdAt: Date.parse(workspace.createdAt) || 0,
    latestSessionActivity,
    lastActivity: visibleSessions.reduce(
      (latest, session) => Math.max(latest, session.updatedAt),
      Date.parse(workspace.updatedAt),
    ),
  }
}

/**
 * 推导单一代码项目列表、固定通用 Work 空间以及未归属的历史会话列表。
 * 优先按受管多路径项目聚合；未提供受管列表时兼容按底层 Workspace 1:1 推导。
 */
export function deriveWorkspaceSpaces(options: {
  readonly sessions: readonly SessionSummary[]
  readonly workspaces: readonly DesktopWorkspaceView[]
  readonly managedProjects?: readonly DesktopManagedProject[] | undefined
  readonly activePathsByProject?: Readonly<Record<string, string>> | undefined
  readonly registeredProjects?: readonly DesktopProjectDescriptor[] | undefined
  readonly workWorkspacePath?: string | null | undefined
}): DerivedWorkspaceSpaces {
  const {
    sessions,
    workspaces,
    managedProjects,
    activePathsByProject,
    registeredProjects = [],
    workWorkspacePath,
  } = options
  const normalizedWork = normalizeProjectPath(workWorkspacePath)
  const sessionsById = new Map(sessions.map(session => [session.sessionId, session]))
  const registeredByPath = new Map(
    registeredProjects.map(project => [normalizeProjectPath(project.cwd), project]),
  )
  const workspacesByPath = new Map(
    workspaces.map(workspace => [normalizeProjectPath(workspace.path), workspace]),
  )
  const workWorkspace = normalizedWork === '' ? undefined : workspacesByPath.get(normalizedWork)
  const accountedSessionIds = new Set<string>(workWorkspace?.sessionIds ?? [])
  const projects: ProjectSummary[] =
    managedProjects !== undefined && managedProjects.length > 0
      ? managedProjects.map(managed =>
          buildManagedProjectSummary({
            managed,
            sessionsById,
            workspacesByPath,
            registeredByPath,
            workWorkspace,
            activeCwd: activePathsByProject?.[managed.id],
          }),
        )
      : workspaces
          .filter(ws => normalizedWork === '' || normalizeProjectPath(ws.path) !== normalizedWork)
          .map(workspace =>
            buildFallbackWorkspaceProject({ workspace, sessionsById, registeredByPath }),
          )
  const managedOwnedSessionIds = new Set<string>()
  for (const project of projects) {
    if (project.source === 'workspace') {
      for (const sessionId of project.sessionIds) {
        accountedSessionIds.add(sessionId)
        if (project.managedProjectId !== undefined) managedOwnedSessionIds.add(sessionId)
      }
    }
  }
  const workProject = buildWorkProjectSummary({
    sessionsById,
    registeredByPath,
    workWorkspace,
    workWorkspacePath,
    excludedSessionIds: managedOwnedSessionIds,
  })
  const orphanSessions = sessions.filter(
    session =>
      !accountedSessionIds.has(session.sessionId) &&
      (normalizedWork === '' || normalizeProjectPath(session.cwd) !== normalizedWork),
  )
  return { projects, workProject, orphanSessions }
}

/** 仅返回 Durable Workspace 对应的代码项目列表（供现有调用方兼容使用）。 */
export function deriveWorkspaceProjects(
  sessions: readonly SessionSummary[],
  workspaces: readonly DesktopWorkspaceView[],
  registeredProjects: readonly DesktopProjectDescriptor[] = [],
  workWorkspacePath?: string | null,
): ProjectSummary[] {
  return [
    ...deriveWorkspaceSpaces({ sessions, workspaces, registeredProjects, workWorkspacePath })
      .projects,
  ]
}

/** 按项目归属过滤会话列表，保持项目内既定排列顺序并兼容多路径受管项目。 */
export function sessionsForProject(
  sessions: readonly SessionSummary[],
  project: ProjectSummary | undefined,
): SessionSummary[] {
  if (project === undefined) return []
  if (project.source === 'workspace') {
    const sessionsById = new Map(sessions.map(session => [session.sessionId, session]))
    return project.sessionIds.flatMap(sessionId => {
      const session = sessionsById.get(sessionId)
      return session === undefined ? [] : [session]
    })
  }
  if (project.sessionIds !== undefined) {
    const sessionIds = new Set(project.sessionIds)
    return sessions.filter(session => sessionIds.has(session.sessionId))
  }
  return sessions.filter(session =>
    project.cwd === undefined
      ? session.cwd === undefined
      : projectContainsPath(project, session.cwd),
  )
}

/**
 * 解析空会话或新会话草稿当前归属的可切换工作空间（代码项目或通用 Work 空间）。
 */
export function resolveDraftProject(options: {
  readonly projects: readonly ProjectSummary[]
  readonly workProject?: ProjectSummary | null | undefined
  readonly sessions: readonly SessionSummary[]
  readonly session: SessionSummary | undefined
  readonly newSessionProjectId: string | null
  readonly selectedProjectId: string | null
}): ProjectSummary | undefined {
  const { projects, workProject, sessions, session, newSessionProjectId, selectedProjectId } =
    options
  const allSpaces = workProject ? [workProject, ...projects] : projects
  if (session !== undefined) {
    const owner = allSpaces.find(project =>
      sessionsForProject(sessions, project).some(item => item.sessionId === session.sessionId),
    )
    if (owner !== undefined) return owner
    if (session.cwd !== undefined) {
      return allSpaces.find(
        project => project.source === 'legacy' && projectContainsPath(project, session.cwd),
      )
    }
    return undefined
  }
  const preferredId = newSessionProjectId ?? selectedProjectId
  if (preferredId === null || preferredId === UNGROUPED_PROJECT_ID) return undefined
  return allSpaces.find(project => project.id === preferredId)
}
