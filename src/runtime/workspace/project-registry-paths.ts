/**
 * 多路径受管项目注册表的路径校验与底层 Workspace 同步辅助模块：运行在内置 Runtime。
 * 集中处理目录规范化、同项目重复路径检测、共享路径引用计数过滤、工作区注册回滚与 Work 空间兜底准备。
 */
/* oxlint-disable no-await-in-loop -- 工作区注册与回滚须严格串行以维护一致性。 */
import { realpath as fsRealpath } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import {
  assertValidManagedProjectPathList,
  type DesktopManagedProject,
} from '../../shared/projects.ts'
import {
  allocateWorkspaceTitle,
  canonicalizeExistingDirectory,
  collectOwnedSubagentIds,
  comparePathKey,
  resolveCanonicalKeyIfPresent,
} from './project-registry-helpers.ts'
import type {
  ProjectRegistrySessionHost,
  ProjectRegistryWorkspaceHost,
  ProjectRegistryWorkspaceView,
} from './project-registry.ts'

const realpath = promisify(fsRealpath.native)

async function tryCanonicalizeExisting(rawPath: string): Promise<string> {
  try {
    return await realpath(rawPath)
  } catch {
    return rawPath
  }
}

/** 过滤掉仍被其他受管项目引用的路径键，仅返回可安全移除底层 Workspace 的独占路径键集合。 */
export async function filterUnsharedPathKeys(
  projects: readonly DesktopManagedProject[],
  excludeProjectId: string,
  candidateKeys: ReadonlySet<string>,
): Promise<Set<string>> {
  if (candidateKeys.size === 0) return new Set<string>()
  const otherKeys = new Set<string>()
  for (const project of projects) {
    if (project.id === excludeProjectId) continue
    for (const path of project.paths) {
      otherKeys.add(comparePathKey(path))
      otherKeys.add(await resolveCanonicalKeyIfPresent(path))
    }
  }
  const removable = new Set<string>()
  for (const key of candidateKeys) {
    if (!otherKeys.has(key)) removable.add(key)
  }
  return removable
}

/** 收集一组路径的原始比较键与真实路径比较键集合。 */
export async function collectProjectPathKeys(paths: readonly string[]): Promise<Set<string>> {
  const keys = new Set<string>()
  for (const path of paths) {
    keys.add(comparePathKey(path))
    keys.add(await resolveCanonicalKeyIfPresent(path))
  }
  return keys
}

/** 校验新建或更新项目的路径列表：过滤 Work 冲突与同项目内重复路径，允许多个项目共享同一本地目录。 */
export async function validateProjectPaths(options: {
  readonly rawPaths: readonly string[]
  readonly current?: DesktopManagedProject | undefined
  readonly workDirectory?: string | undefined
}): Promise<string[]> {
  const { rawPaths, current, workDirectory } = options
  const trimmed = assertValidManagedProjectPathList(rawPaths)
  const workKey =
    workDirectory !== undefined && workDirectory.trim() !== ''
      ? await resolveCanonicalKeyIfPresent(workDirectory)
      : null
  const existingKeys =
    current === undefined ? new Set<string>() : await collectProjectPathKeys(current.paths)
  const seen = new Set<string>()
  const resolved: string[] = []
  for (const raw of trimmed) {
    const rawKey = comparePathKey(raw)
    const canonical = existingKeys.has(rawKey)
      ? await tryCanonicalizeExisting(raw)
      : await canonicalizeExistingDirectory(raw)
    const key = comparePathKey(canonical)
    if (workKey !== null && key === workKey) {
      throw new Error('不能将内置 Work 目录添加为代码项目路径')
    }
    if (seen.has(key)) throw new Error(`项目路径重复：${canonical}`)
    seen.add(key)
    resolved.push(canonical)
  }
  return resolved
}

/** 尽力回滚本次操作新注册的底层 Workspace，防止部分成功留下孤儿工作区。 */
export async function rollbackWorkspaces(
  workspaceHost: ProjectRegistryWorkspaceHost,
  workspaceIds: readonly string[],
): Promise<void> {
  for (const id of workspaceIds) {
    await workspaceHost.delete(id).catch(() => undefined)
  }
}

/** 为项目新增的本地路径逐条补齐底层 DSH Workspace，失败时自动回滚本批新建项。 */
export async function syncAddedWorkspaces(options: {
  readonly workspaceHost: ProjectRegistryWorkspaceHost
  readonly projectName: string
  readonly paths: readonly string[]
  readonly primaryPath: string
}): Promise<string[]> {
  const { workspaceHost, projectName, paths, primaryPath } = options
  const primaryKey = comparePathKey(primaryPath)
  const createdWorkspaceIds: string[] = []
  try {
    for (const path of paths) {
      const key = comparePathKey(path)
      const currentWorkspaces = workspaceHost.list()
      const exists = currentWorkspaces.some(ws => comparePathKey(ws.path) === key)
      if (exists) continue
      const title = allocateWorkspaceTitle(projectName, path, key === primaryKey, currentWorkspaces)
      const created = await workspaceHost.create(path, title)
      createdWorkspaceIds.push(created.id)
    }
    return createdWorkspaceIds
  } catch (error) {
    await rollbackWorkspaces(workspaceHost, createdWorkspaceIds)
    throw error
  }
}

/** 删除路径命中指定集合的全部底层 DSH Workspace。 */
export async function removeWorkspacesByPathKeys(
  workspaceHost: ProjectRegistryWorkspaceHost,
  pathKeys: ReadonlySet<string>,
): Promise<void> {
  const targets = workspaceHost.list().filter(ws => pathKeys.has(comparePathKey(ws.path)))
  for (const workspace of targets) {
    await workspaceHost.delete(workspace.id)
  }
}

/** 确保内置 Work 目录及对应底层 Workspace 存在。 */
export async function ensureWorkWorkspace(
  workspaceHost: ProjectRegistryWorkspaceHost,
  workDirectory: string,
): Promise<ProjectRegistryWorkspaceView> {
  await mkdir(workDirectory, { recursive: true })
  const canonicalWork = await realpath(workDirectory)
  const workKey = comparePathKey(canonicalWork)
  const existing = workspaceHost.list().find(ws => comparePathKey(ws.path) === workKey)
  if (existing !== undefined) return existing
  return workspaceHost.create(canonicalWork, 'Work')
}

async function resolveRelocationTargetWorkspace(options: {
  readonly workspaceHost: ProjectRegistryWorkspaceHost
  readonly nextPrimaryPath: string | undefined
  readonly workDirectory: string | undefined
}): Promise<ProjectRegistryWorkspaceView | undefined> {
  if (options.nextPrimaryPath !== undefined) {
    const primaryKey = await resolveCanonicalKeyIfPresent(options.nextPrimaryPath)
    return options.workspaceHost.list().find(ws => comparePathKey(ws.path) === primaryKey)
  }
  if (options.workDirectory !== undefined && options.workDirectory.trim() !== '') {
    return ensureWorkWorkspace(options.workspaceHost, options.workDirectory)
  }
  return undefined
}

/** 检测路径列表中是否至少存在一个当前可访问的物理目录。 */
export async function hasAnyExistingDirectory(paths: readonly string[]): Promise<boolean> {
  for (const path of paths) {
    try {
      if ((await stat(path)).isDirectory()) return true
    } catch {
      // 忽略已删除或不可访问的旧目录。
    }
  }
  return false
}

/** 提取本次被移除且不再被其他项目引用的真实路径原文列表，用于清理旧版按路径索引的 ACP 历史。 */
export async function filterUnsharedPaths(
  paths: readonly string[],
  removableKeys: ReadonlySet<string>,
): Promise<string[]> {
  if (removableKeys.size === 0 || paths.length === 0) return []
  const matched: string[] = []
  for (const path of paths) {
    const rawKey = comparePathKey(path)
    const canonicalKey = await resolveCanonicalKeyIfPresent(path)
    if (removableKeys.has(rawKey) || removableKeys.has(canonicalKey)) matched.push(path)
  }
  return matched
}

/**
 * 工作区挂载路径发生增删或 0/非 0 切换时，将仍停留在已卸载目录（或此前停靠在 Work 隔离区）的
 * 本工作区会话及其子代理平滑重绑到新主路径或中性隔离区，同时保持工作区会话归属不变。
 */
export async function relocateProjectSessionsForPathUpdate(options: {
  readonly workspaceHost: ProjectRegistryWorkspaceHost
  readonly sessionHost: ProjectRegistrySessionHost
  readonly project: DesktopManagedProject
  readonly nextPrimaryPath: string | undefined
  readonly removedKeys: ReadonlySet<string>
  readonly hadNoExistingPaths: boolean
  readonly workDirectory: string | undefined
}): Promise<void> {
  const { project, removedKeys, hadNoExistingPaths, workDirectory } = options
  if (project.sessionIds.length === 0) return
  const relocatingFromUnmounted =
    hadNoExistingPaths &&
    options.nextPrimaryPath !== undefined &&
    workDirectory !== undefined &&
    workDirectory.trim() !== ''
  if (removedKeys.size === 0 && !relocatingFromUnmounted) return
  const targetWorkspace = await resolveRelocationTargetWorkspace({
    workspaceHost: options.workspaceHost,
    nextPrimaryPath: options.nextPrimaryPath,
    workDirectory,
  })
  if (targetWorkspace === undefined) return
  const sourceKeys = new Set<string>(removedKeys)
  if (relocatingFromUnmounted) {
    sourceKeys.add(comparePathKey(workDirectory))
    sourceKeys.add(await resolveCanonicalKeyIfPresent(workDirectory))
  }
  const ownedSet = new Set(project.sessionIds)
  const storedHeaders = await options.sessionHost.listStoredHeaders()
  const subagentIds = collectOwnedSubagentIds(ownedSet, storedHeaders)
  const headerById = new Map(storedHeaders.map(header => [header.id, header]))
  const sourceWsSessionIds = new Set<string>()
  for (const workspace of options.workspaceHost.list()) {
    if (!sourceKeys.has(comparePathKey(workspace.path))) continue
    for (const id of workspace.sessionIds) sourceWsSessionIds.add(id)
  }
  for (const sessionId of [...project.sessionIds, ...subagentIds]) {
    const header = headerById.get(sessionId)
    const onSourceHeader =
      header?.cwd !== undefined &&
      (sourceKeys.has(comparePathKey(header.cwd)) ||
        sourceKeys.has(await resolveCanonicalKeyIfPresent(header.cwd)))
    if (!onSourceHeader && !sourceWsSessionIds.has(sessionId)) continue
    await options.sessionHost.relocateSessionToWorkspace(
      sessionId,
      targetWorkspace.id,
      targetWorkspace.path,
    )
  }
}

/** 协调受管项目更新后的底层 Workspace 新增与会话重绑，并返回待持久化后可安全清理的独占旧路径键。 */
export async function reconcileManagedProjectPathWorkspaces(options: {
  readonly projects: readonly DesktopManagedProject[]
  readonly workspaceHost: ProjectRegistryWorkspaceHost
  readonly sessionHost: ProjectRegistrySessionHost
  readonly current: DesktopManagedProject
  readonly nextName: string
  readonly nextPaths: readonly string[]
  readonly workDirectory?: string | undefined
}): Promise<{
  readonly createdWorkspaceIds: readonly string[]
  readonly removableKeys: ReadonlySet<string>
}> {
  const { projects, workspaceHost, sessionHost, current, nextName, nextPaths, workDirectory } =
    options
  const nextKeys = await collectProjectPathKeys(nextPaths)
  const removedKeys = new Set<string>()
  for (const oldPath of current.paths) {
    const key = comparePathKey(oldPath)
    const canonicalKey = await resolveCanonicalKeyIfPresent(oldPath)
    if (!nextKeys.has(key) && !nextKeys.has(canonicalKey)) {
      removedKeys.add(key)
      removedKeys.add(canonicalKey)
    }
  }
  const existingNextPaths: string[] = []
  for (const path of nextPaths) {
    try {
      if ((await stat(path)).isDirectory()) existingNextPaths.push(path)
    } catch {
      // 既有路径在磁盘上已被外部删除时跳过重新注册，允许用户正常改名或调整其余路径。
    }
  }
  const hadNoExistingPaths = !(await hasAnyExistingDirectory(current.paths))
  const createdWorkspaceIds =
    existingNextPaths.length > 0
      ? await syncAddedWorkspaces({
          workspaceHost,
          projectName: nextName,
          paths: existingNextPaths,
          primaryPath: nextPaths[0]!,
        })
      : []
  try {
    await relocateProjectSessionsForPathUpdate({
      workspaceHost,
      sessionHost,
      project: current,
      nextPrimaryPath: existingNextPaths[0],
      removedKeys,
      hadNoExistingPaths,
      workDirectory,
    })
  } catch (error) {
    await rollbackWorkspaces(workspaceHost, createdWorkspaceIds)
    throw error
  }
  const removableKeys =
    removedKeys.size > 0
      ? await filterUnsharedPathKeys(projects, current.id, removedKeys)
      : new Set<string>()
  return { createdWorkspaceIds, removableKeys }
}
