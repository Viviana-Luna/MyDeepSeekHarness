/**
 * 已归档会话按项目分组投影纯函数：运行在 renderer。
 * 将归档会话按「代码项目 → Work → 残留工作区 → 未归属或已移除项目」顺序聚合，
 * 每组内部按最近归档时间倒序排列，便于设置中心按项目维度批量管理与恢复。
 */
import type { DesktopWorkspaceView } from '../../../shared/workspace-capabilities.ts'
import {
  formatProjectDisplayPath,
  projectContainsPath,
  projectPathsOf,
  UNGROUPED_PROJECT_ID,
  WORK_PROJECT_ID,
  type ProjectSummary,
} from './project.ts'
import type { SessionSummary } from './session.ts'

/** 归档会话页按项目聚合后的单个分组视图。 */
export interface ArchivedProjectGroup {
  readonly id: string
  readonly name: string
  readonly isWork: boolean
  readonly isFallback: boolean
  readonly displayPath: string
  readonly paths: readonly string[]
  readonly sessions: readonly SessionSummary[]
}

function basenameOfPath(path: string): string {
  return path.split(/[\\/]/u).findLast(part => part !== '') ?? path
}

function buildArchivedBuckets(options: {
  readonly archivedSessionIds: readonly string[]
  readonly archivedSessions: readonly SessionSummary[]
  readonly projects: readonly ProjectSummary[]
  readonly workProject: ProjectSummary | null
  readonly workspaces: readonly DesktopWorkspaceView[]
}): Map<string, SessionSummary[]> {
  const { archivedSessionIds, archivedSessions, projects, workProject, workspaces } = options
  const byId = new Map(archivedSessions.map(session => [session.sessionId, session]))
  const buckets = new Map<string, SessionSummary[]>()
  const push = (groupId: string, session: SessionSummary) => {
    const list = buckets.get(groupId)
    if (list === undefined) buckets.set(groupId, [session])
    else list.push(session)
  }
  const projectSessionOwners = new Map<string, ProjectSummary>()
  for (const project of projects) {
    for (const id of project.sessionIds ?? []) projectSessionOwners.set(id, project)
  }
  const workSessionIds = new Set(workProject?.sessionIds ?? [])
  const workspaceOwners = new Map<string, DesktopWorkspaceView>()
  for (const workspace of workspaces) {
    for (const id of workspace.sessionIds) workspaceOwners.set(id, workspace)
  }
  for (const sessionId of archivedSessionIds.toReversed()) {
    const session: SessionSummary = byId.get(sessionId) ?? {
      sessionId,
      title: sessionId,
      updatedAt: 0,
      running: false,
      blank: false,
    }
    // 明确归属受管工作区（含 0 路径空挂载工作区）的已归档会话优先保留在原工作区，不因底层停靠目录被 Work 抢走。
    const explicitOwner = projectSessionOwners.get(sessionId)
    if (explicitOwner !== undefined) {
      push(explicitOwner.id, session)
      continue
    }
    if (
      workProject !== null &&
      (workSessionIds.has(sessionId) || projectContainsPath(workProject, session.cwd))
    ) {
      push(WORK_PROJECT_ID, session)
      continue
    }
    const fallbackProject = projects.find(
      project =>
        project.managedProjectId === undefined && projectContainsPath(project, session.cwd),
    )
    if (fallbackProject !== undefined) {
      push(fallbackProject.id, session)
      continue
    }
    const ownerWorkspace = workspaceOwners.get(sessionId)
    push(
      ownerWorkspace !== undefined ? `ws:${ownerWorkspace.workspaceId}` : UNGROUPED_PROJECT_ID,
      session,
    )
  }
  return buckets
}

/** 将已归档会话按项目维度归组，优先呈现活跃代码项目与 Work，最后归集已移除或未归属会话。 */
export function groupArchivedSessionsByProject(options: {
  readonly archivedSessionIds: readonly string[]
  readonly archivedSessions: readonly SessionSummary[]
  readonly projects: readonly ProjectSummary[]
  readonly workProject: ProjectSummary | null
  readonly workspaces: readonly DesktopWorkspaceView[]
}): readonly ArchivedProjectGroup[] {
  const { projects, workProject, workspaces } = options
  const buckets = buildArchivedBuckets(options)
  const groups: ArchivedProjectGroup[] = []
  for (const project of projects) {
    const list = buckets.get(project.id)
    if (list === undefined || list.length === 0) continue
    groups.push({
      id: project.id,
      name: project.name,
      isWork: false,
      isFallback: false,
      displayPath: project.displayPath,
      paths: projectPathsOf(project).map(entry => entry.displayPath),
      sessions: list,
    })
  }
  const workList = buckets.get(WORK_PROJECT_ID)
  if (workProject !== null && workList !== undefined && workList.length > 0) {
    groups.push({
      id: WORK_PROJECT_ID,
      name: workProject.name,
      isWork: true,
      isFallback: false,
      displayPath: workProject.displayPath,
      paths: workProject.cwd ? [formatProjectDisplayPath(workProject.cwd)] : [],
      sessions: workList,
    })
  }
  for (const workspace of workspaces) {
    const list = buckets.get(`ws:${workspace.workspaceId}`)
    if (list === undefined || list.length === 0) continue
    groups.push({
      id: `ws:${workspace.workspaceId}`,
      name: workspace.title.trim() || basenameOfPath(workspace.path),
      isWork: false,
      isFallback: false,
      displayPath: formatProjectDisplayPath(workspace.path),
      paths: [formatProjectDisplayPath(workspace.path)],
      sessions: list,
    })
  }
  const ungrouped = buckets.get(UNGROUPED_PROJECT_ID)
  if (ungrouped !== undefined && ungrouped.length > 0) {
    groups.push({
      id: UNGROUPED_PROJECT_ID,
      name: '未归属或已移除项目',
      isWork: false,
      isFallback: true,
      displayPath: '已移除或早期未绑定目录',
      paths: [],
      sessions: ungrouped,
    })
  }
  return groups
}
