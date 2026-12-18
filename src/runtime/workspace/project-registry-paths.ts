/**
 * 多路径受管项目注册表的路径校验与底层 Workspace 同步辅助模块：运行在内置 Runtime。
 * 集中处理目录规范化、路径冲突检测、工作区注册回滚与 Work 空间兜底准备。
 */
/* oxlint-disable no-await-in-loop -- 工作区注册与回滚须严格串行以维护一致性。 */
import { realpath as fsRealpath } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { promisify } from 'node:util'
import {
  assertValidManagedProjectPathList,
  type DesktopManagedProject,
} from '../../shared/projects.ts'
import {
  allocateWorkspaceTitle,
  canonicalizeExistingDirectory,
  comparePathKey,
  resolveCanonicalKeyIfPresent,
} from './project-registry-helpers.ts'
import type {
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

async function buildPathOwnerIndex(
  projects: readonly DesktopManagedProject[],
  excludeProjectId?: string,
): Promise<Map<string, DesktopManagedProject>> {
  const owners = new Map<string, DesktopManagedProject>()
  for (const project of projects) {
    if (project.id === excludeProjectId) continue
    for (const path of project.paths) {
      owners.set(comparePathKey(path), project)
      owners.set(await resolveCanonicalKeyIfPresent(path), project)
    }
  }
  return owners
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

/** 校验新建或更新项目的路径列表：过滤 Work 冲突、重复路径与跨项目路径占用。 */
export async function validateProjectPaths(options: {
  readonly projects: readonly DesktopManagedProject[]
  readonly rawPaths: readonly string[]
  readonly current?: DesktopManagedProject | undefined
  readonly workDirectory?: string | undefined
}): Promise<string[]> {
  const { projects, rawPaths, current, workDirectory } = options
  const trimmed = assertValidManagedProjectPathList(rawPaths)
  const workKey =
    workDirectory !== undefined && workDirectory.trim() !== ''
      ? await resolveCanonicalKeyIfPresent(workDirectory)
      : null
  const existingKeys =
    current === undefined ? new Set<string>() : await collectProjectPathKeys(current.paths)
  const ownerByKey = await buildPathOwnerIndex(projects, current?.id)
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
    const owner = ownerByKey.get(key)
    if (owner !== undefined) {
      throw new Error(`路径已被项目「${owner.name}」使用：${canonical}`)
    }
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
