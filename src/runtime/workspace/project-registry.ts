/**
 * MyDSH 后台多路径项目注册表：运行在内置 Runtime（utilityProcess）。
 * 将稳定的逻辑「项目」持久化至 `<dataDirectory>/projects.json`，维护与底层 DSH
 * `WorkspaceRegistry` 的一对多路径映射、删除项目时的会话删除或迁入 Work 编排，
 * 并向 `SandboxPolicyService` 提供同项目兄弟路径查询以支持多路径协同沙箱。
 */
/* oxlint-disable no-await-in-loop -- 注册表写盘、工作区同步与会话逐条迁移必须严格串行以保持事务一致性。 */
import { randomBytes, randomUUID } from 'node:crypto'
import { realpath as fsRealpath } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { renameWithRetry } from '../filesystem/file-operations.ts'
import {
  assertValidManagedProjectName,
  assertValidManagedProjectPathList,
  MAX_PROJECT_PATHS,
  normalizeManagedProjectName,
  type DesktopManagedProject,
  type DesktopProjectDeleteResult,
  type DesktopProjectDeleteSessionAction,
} from '../../shared/projects.ts'
import { isRecord } from '../../shared/validation.ts'

const realpath = promisify(fsRealpath.native)
const PROJECTS_SCHEMA_VERSION = 1

/** 底层工作区实体的最小结构视图，避免运行时注册表耦合上游品牌类型。 */
export interface ProjectRegistryWorkspaceView {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
}

/** 已持久化会话头的最小结构视图，仅用于按路径归集受影响会话。 */
export interface ProjectRegistrySessionHeaderView {
  readonly id: string
  readonly cwd?: string | undefined
}

/** 项目注册表依赖的最小底层工作区注册接口，便于运行时注入与单测隔离。 */
export interface ProjectRegistryWorkspaceHost {
  readonly archivedSessionIds: readonly string[]
  list(): readonly ProjectRegistryWorkspaceView[]
  create(path: string, title?: string): Promise<ProjectRegistryWorkspaceView>
  delete(id: string): Promise<boolean>
}

/** 项目注册表依赖的最小会话控制接口，用于删除或迁移项目下全部会话。 */
export interface ProjectRegistrySessionHost {
  listStoredHeaders(): Promise<readonly ProjectRegistrySessionHeaderView[]>
  deleteSession(sessionId: string): Promise<void>
  relocateSessionToWorkspace(
    sessionId: string,
    targetWorkspaceId: string,
    targetCwd: string,
  ): Promise<void>
}

/** 构造多路径项目注册表所需的依赖与数据目录配置。 */
export interface ProjectRegistryOptions {
  readonly dataDirectory: string
  readonly workspaceHost: ProjectRegistryWorkspaceHost
  readonly sessionHost: ProjectRegistrySessionHost
}

interface StoredProjectsDocument {
  readonly version: number
  readonly projects: readonly DesktopManagedProject[]
}

function comparePathKey(target: string): string {
  const normalized = resolve(target).replace(/[\\/]+$/u, '') || resolve(target)
  return process.platform === 'win32' || process.platform === 'darwin'
    ? normalized.toLowerCase()
    : normalized
}

async function resolveCanonicalKeyIfPresent(rawPath: string): Promise<string> {
  try {
    return comparePathKey(await realpath(rawPath))
  } catch {
    return comparePathKey(rawPath)
  }
}

async function canonicalizeExistingDirectory(rawPath: string): Promise<string> {
  if (!isAbsolute(rawPath)) throw new Error(`项目路径必须是绝对路径：${rawPath}`)
  let canonical: string
  try {
    canonical = await realpath(rawPath)
  } catch {
    throw new Error(`项目路径不存在或无法访问：${rawPath}`)
  }
  const info = await stat(canonical)
  if (!info.isDirectory()) throw new Error(`项目路径不是文件夹：${rawPath}`)
  return canonical
}

function defaultProjectNameFromPath(path: string): string {
  return basename(path) || path
}

function parseStoredProject(entry: unknown): DesktopManagedProject | null {
  if (!isRecord(entry)) return null
  if (
    typeof entry.id !== 'string' ||
    !entry.id.trim() ||
    typeof entry.name !== 'string' ||
    !entry.name.trim() ||
    !Array.isArray(entry.paths)
  ) {
    return null
  }
  const seen = new Set<string>()
  const paths: string[] = []
  for (const candidate of entry.paths) {
    if (typeof candidate !== 'string' || !candidate.trim() || !isAbsolute(candidate.trim()))
      continue
    const trimmed = candidate.trim()
    const key = comparePathKey(trimmed)
    if (seen.has(key)) continue
    seen.add(key)
    paths.push(trimmed)
    if (paths.length >= MAX_PROJECT_PATHS) break
  }
  if (paths.length === 0) return null
  const now = new Date().toISOString()
  return {
    id: entry.id.trim(),
    name: entry.name.trim(),
    paths,
    createdAt: typeof entry.createdAt === 'string' && entry.createdAt ? entry.createdAt : now,
    updatedAt: typeof entry.updatedAt === 'string' && entry.updatedAt ? entry.updatedAt : now,
  }
}

function allocateUniqueName(
  preferred: string,
  projects: readonly DesktopManagedProject[],
  excludeProjectId?: string,
): string {
  const taken = new Set(
    projects
      .filter(project => project.id !== excludeProjectId)
      .map(project => project.name.trim().toLowerCase()),
  )
  if (!taken.has(preferred.toLowerCase())) return preferred
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${preferred} (${String(suffix)})`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return `${preferred} (${randomBytes(2).toString('hex')})`
}

function allocateWorkspaceTitle(
  projectName: string,
  path: string,
  isPrimary: boolean,
  workspaces: readonly ProjectRegistryWorkspaceView[],
): string {
  const taken = new Set(workspaces.map(item => item.title.trim().toLowerCase()))
  const base = isPrimary ? projectName : `${projectName} · ${defaultProjectNameFromPath(path)}`
  if (!taken.has(base.toLowerCase())) return base
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${base} (${String(suffix)})`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return `${base} (${randomBytes(2).toString('hex')})`
}

function isSameNameTaken(
  name: string,
  projects: readonly DesktopManagedProject[],
  excludeProjectId?: string,
): boolean {
  const lowered = name.toLowerCase()
  return projects.some(
    project => project.id !== excludeProjectId && project.name.trim().toLowerCase() === lowered,
  )
}

/**
 * MyDSH 多路径项目注册表：通过串行操作队列维护持久化状态与内存路径索引。
 * 调用方可在 Runtime 启动时挂载并将 `resolveSiblingPaths` 接入沙箱策略。
 */
export class ManagedProjectRegistry {
  private readonly filePath: string
  private readonly workspaceHost: ProjectRegistryWorkspaceHost
  private readonly sessionHost: ProjectRegistrySessionHost
  private projects: DesktopManagedProject[] = []
  private loaded = false
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: ProjectRegistryOptions) {
    this.filePath = join(options.dataDirectory, 'projects.json')
    this.workspaceHost = options.workspaceHost
    this.sessionHost = options.sessionHost
  }

  /**
   * 同步返回某目录所属项目的其余配置路径，供沙箱策略在 `workspace-write` 模式下放行同项目多路径。
   * 仅基于内存缓存查找，不执行磁盘 I/O。
   */
  resolveSiblingPaths(cwd: string): readonly string[] {
    if (!cwd || this.projects.length === 0) return []
    const targetKey = comparePathKey(cwd)
    const owner = this.projects.find(project =>
      project.paths.some(path => comparePathKey(path) === targetKey),
    )
    if (owner === undefined) return []
    return owner.paths.filter(path => comparePathKey(path) !== targetKey)
  }

  /** 列出全部受管项目；自动接管尚未登记的既有 DSH 非 Work 工作区并持久化。 */
  list(workDirectory?: string): Promise<readonly DesktopManagedProject[]> {
    return this.enqueue(async () => {
      await this.ensureLoadedAndReconciled(workDirectory)
      return this.projects.map(project => ({ ...project, paths: [...project.paths] }))
    })
  }

  /** 创建新项目并为其配置的全部路径注册底层 DSH Workspace。 */
  create(input: {
    readonly name?: string | undefined
    readonly paths: readonly string[]
    readonly workDirectory?: string | undefined
  }): Promise<DesktopManagedProject> {
    return this.enqueue(async () => {
      await this.ensureLoadedAndReconciled(input.workDirectory)
      const canonicalPaths = await this.validateNewPaths(input.paths, input.workDirectory)
      const requestedName = normalizeManagedProjectName(input.name ?? '')
      const name = requestedName
        ? this.requireUniqueExplicitName(requestedName)
        : allocateUniqueName(defaultProjectNameFromPath(canonicalPaths[0]!), this.projects)
      await this.syncAddedWorkspaces(name, canonicalPaths, canonicalPaths[0]!)
      const now = new Date().toISOString()
      const created: DesktopManagedProject = {
        id: randomUUID(),
        name,
        paths: canonicalPaths,
        createdAt: now,
        updatedAt: now,
      }
      this.projects = [created, ...this.projects]
      await this.persist()
      return { ...created, paths: [...created.paths] }
    })
  }

  /** 更新项目名称和/或路径列表；新增路径自动注册底层工作区，移除路径同步清理底层工作区防回魂。 */
  update(input: {
    readonly projectId: string
    readonly name?: string | undefined
    readonly paths?: readonly string[] | undefined
    readonly workDirectory?: string | undefined
  }): Promise<DesktopManagedProject> {
    return this.enqueue(async () => {
      await this.ensureLoadedAndReconciled(input.workDirectory)
      const index = this.projects.findIndex(project => project.id === input.projectId)
      if (index < 0) throw new Error('目标项目不存在')
      const current = this.projects[index]!
      const nextName =
        input.name === undefined
          ? current.name
          : this.requireUniqueExplicitName(input.name, current.id)
      const nextPaths =
        input.paths === undefined
          ? [...current.paths]
          : await this.validateUpdatedPaths(current, input.paths, input.workDirectory)
      await this.reconcileProjectPathWorkspaces(current, nextName, nextPaths)
      const updated: DesktopManagedProject = {
        ...current,
        name: nextName,
        paths: nextPaths,
        updatedAt: new Date().toISOString(),
      }
      this.projects = this.projects.map(project => (project.id === updated.id ? updated : project))
      await this.persist()
      return { ...updated, paths: [...updated.paths] }
    })
  }

  /** 按拖放或显式锚点调整受管项目显示顺序。 */
  reorder(
    projectId: string,
    beforeProjectId: string | null,
    workDirectory?: string,
  ): Promise<readonly DesktopManagedProject[]> {
    return this.enqueue(async () => {
      await this.ensureLoadedAndReconciled(workDirectory)
      const moving = this.projects.find(project => project.id === projectId)
      if (moving === undefined) throw new Error('目标项目不存在')
      if (beforeProjectId !== null && !this.projects.some(item => item.id === beforeProjectId)) {
        throw new Error('排序锚点项目不存在')
      }
      if (beforeProjectId === projectId) return [...this.projects]
      const remaining = this.projects.filter(project => project.id !== projectId)
      const insertAt =
        beforeProjectId === null
          ? remaining.length
          : remaining.findIndex(project => project.id === beforeProjectId)
      this.projects = [...remaining.slice(0, insertAt), moving, ...remaining.slice(insertAt)]
      await this.persist()
      return this.projects.map(project => ({ ...project, paths: [...project.paths] }))
    })
  }

  /**
   * 删除受管项目并按用户策略处理项目内全部会话（含活跃、已归档与子代理会话）：
   * - `delete-sessions`：停止并永久删除全部会话；
   * - `move-to-work`：停止并原子将全部会话迁入 Work 目录（保留原归档态）。
   */
  delete(input: {
    readonly projectId: string
    readonly sessionAction: DesktopProjectDeleteSessionAction
    readonly workDirectory: string
  }): Promise<DesktopProjectDeleteResult> {
    return this.enqueue(async () => {
      await this.ensureLoadedAndReconciled(input.workDirectory)
      const target = this.projects.find(project => project.id === input.projectId)
      if (target === undefined) throw new Error('目标项目不存在')
      const pathKeys = await this.collectProjectPathKeys(target.paths)
      const affectedSessionIds = await this.collectAffectedSessionIds(pathKeys)
      if (input.sessionAction === 'delete-sessions') {
        for (const sessionId of affectedSessionIds) {
          await this.sessionHost.deleteSession(sessionId)
        }
      } else {
        const workWorkspace = await this.ensureWorkWorkspace(input.workDirectory)
        for (const sessionId of affectedSessionIds) {
          await this.sessionHost.relocateSessionToWorkspace(
            sessionId,
            workWorkspace.id,
            workWorkspace.path,
          )
        }
      }
      await this.removeWorkspacesByPathKeys(pathKeys)
      this.projects = this.projects.filter(project => project.id !== target.id)
      await this.persist()
      return {
        projectId: target.id,
        sessionAction: input.sessionAction,
        affectedSessionIds,
        archivedSessionIds: [...this.workspaceHost.archivedSessionIds],
      }
    })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task)
    this.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private requireUniqueExplicitName(rawName: string, excludeProjectId?: string): string {
    const valid = assertValidManagedProjectName(rawName)
    if (isSameNameTaken(valid, this.projects, excludeProjectId)) {
      throw new Error(`已存在同名项目「${valid}」，请使用其他名称`)
    }
    return valid
  }

  private async ensureLoadedAndReconciled(workDirectory?: string): Promise<void> {
    if (!this.loaded) {
      this.projects = await this.readFromDisk()
      this.loaded = true
    }
    const workKey =
      workDirectory !== undefined && workDirectory.trim() !== ''
        ? await resolveCanonicalKeyIfPresent(workDirectory)
        : null
    const claimedKeys = new Set<string>()
    for (const project of this.projects) {
      for (const path of project.paths) {
        claimedKeys.add(comparePathKey(path))
        claimedKeys.add(await resolveCanonicalKeyIfPresent(path))
      }
    }
    let changed = false
    for (const workspace of this.workspaceHost.list()) {
      const wsKey = comparePathKey(workspace.path)
      if (workKey !== null && wsKey === workKey) continue
      if (claimedKeys.has(wsKey)) continue
      claimedKeys.add(wsKey)
      const uniqueName = allocateUniqueName(
        normalizeManagedProjectName(workspace.title) || defaultProjectNameFromPath(workspace.path),
        this.projects,
      )
      this.projects.push({
        id: workspace.id,
        name: uniqueName,
        paths: [workspace.path],
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
      })
      changed = true
    }
    if (changed) await this.persist()
  }

  private async readFromDisk(): Promise<DesktopManagedProject[]> {
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return []
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.projects)) return []
    const seenIds = new Set<string>()
    const result: DesktopManagedProject[] = []
    for (const item of parsed.projects) {
      const valid = parseStoredProject(item)
      if (valid === null || seenIds.has(valid.id)) continue
      seenIds.add(valid.id)
      result.push(valid)
    }
    return result
  }

  private async persist(): Promise<void> {
    const document: StoredProjectsDocument = {
      version: PROJECTS_SCHEMA_VERSION,
      projects: this.projects,
    }
    await mkdir(dirname(this.filePath), { recursive: true })
    const tempPath = `${this.filePath}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(tempPath, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
    try {
      await renameWithRetry(tempPath, this.filePath)
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private async validateNewPaths(
    rawPaths: readonly string[],
    workDirectory?: string,
  ): Promise<string[]> {
    const trimmed = assertValidManagedProjectPathList(rawPaths)
    const workKey =
      workDirectory !== undefined && workDirectory.trim() !== ''
        ? await resolveCanonicalKeyIfPresent(workDirectory)
        : null
    const ownerByKey = await this.buildPathOwnerIndex()
    const seen = new Set<string>()
    const resolved: string[] = []
    for (const raw of trimmed) {
      const canonical = await canonicalizeExistingDirectory(raw)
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

  private async validateUpdatedPaths(
    current: DesktopManagedProject,
    rawPaths: readonly string[],
    workDirectory?: string,
  ): Promise<string[]> {
    const trimmed = assertValidManagedProjectPathList(rawPaths)
    const workKey =
      workDirectory !== undefined && workDirectory.trim() !== ''
        ? await resolveCanonicalKeyIfPresent(workDirectory)
        : null
    const existingKeys = await this.collectProjectPathKeys(current.paths)
    const ownerByKey = await this.buildPathOwnerIndex(current.id)
    const seen = new Set<string>()
    const resolved: string[] = []
    for (const raw of trimmed) {
      const rawKey = comparePathKey(raw)
      const canonical = existingKeys.has(rawKey)
        ? await this.tryCanonicalizeExisting(raw)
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

  private async tryCanonicalizeExisting(rawPath: string): Promise<string> {
    try {
      return await realpath(rawPath)
    } catch {
      return rawPath
    }
  }

  private async buildPathOwnerIndex(
    excludeProjectId?: string,
  ): Promise<Map<string, DesktopManagedProject>> {
    const owners = new Map<string, DesktopManagedProject>()
    for (const project of this.projects) {
      if (project.id === excludeProjectId) continue
      for (const path of project.paths) {
        owners.set(comparePathKey(path), project)
        owners.set(await resolveCanonicalKeyIfPresent(path), project)
      }
    }
    return owners
  }

  private async collectProjectPathKeys(paths: readonly string[]): Promise<Set<string>> {
    const keys = new Set<string>()
    for (const path of paths) {
      keys.add(comparePathKey(path))
      keys.add(await resolveCanonicalKeyIfPresent(path))
    }
    return keys
  }

  private async syncAddedWorkspaces(
    projectName: string,
    paths: readonly string[],
    primaryPath: string,
  ): Promise<void> {
    const primaryKey = comparePathKey(primaryPath)
    for (const path of paths) {
      const key = comparePathKey(path)
      const currentWorkspaces = this.workspaceHost.list()
      const exists = currentWorkspaces.some(ws => comparePathKey(ws.path) === key)
      if (exists) continue
      const title = allocateWorkspaceTitle(projectName, path, key === primaryKey, currentWorkspaces)
      await this.workspaceHost.create(path, title)
    }
  }

  private async reconcileProjectPathWorkspaces(
    current: DesktopManagedProject,
    nextName: string,
    nextPaths: readonly string[],
  ): Promise<void> {
    const nextKeys = await this.collectProjectPathKeys(nextPaths)
    const removedKeys = new Set<string>()
    for (const oldPath of current.paths) {
      const key = comparePathKey(oldPath)
      const canonicalKey = await resolveCanonicalKeyIfPresent(oldPath)
      if (!nextKeys.has(key) && !nextKeys.has(canonicalKey)) {
        removedKeys.add(key)
        removedKeys.add(canonicalKey)
      }
    }
    if (removedKeys.size > 0) {
      await this.removeWorkspacesByPathKeys(removedKeys)
    }
    const existingNextPaths: string[] = []
    for (const path of nextPaths) {
      try {
        if ((await stat(path)).isDirectory()) existingNextPaths.push(path)
      } catch {
        // 既有路径在磁盘上已被外部删除时跳过重新注册，允许用户正常改名或调整其余路径。
      }
    }
    if (existingNextPaths.length > 0) {
      await this.syncAddedWorkspaces(nextName, existingNextPaths, nextPaths[0]!)
    }
  }

  private async removeWorkspacesByPathKeys(pathKeys: ReadonlySet<string>): Promise<void> {
    const targets = this.workspaceHost.list().filter(ws => pathKeys.has(comparePathKey(ws.path)))
    for (const workspace of targets) {
      await this.workspaceHost.delete(workspace.id)
    }
  }

  private async collectAffectedSessionIds(pathKeys: ReadonlySet<string>): Promise<string[]> {
    const collected = new Set<string>()
    for (const workspace of this.workspaceHost.list()) {
      if (!pathKeys.has(comparePathKey(workspace.path))) continue
      for (const sessionId of workspace.sessionIds) collected.add(sessionId)
    }
    const storedHeaders = await this.sessionHost.listStoredHeaders()
    for (const header of storedHeaders) {
      if (!header.cwd) continue
      const rawKey = comparePathKey(header.cwd)
      const canonicalKey = await resolveCanonicalKeyIfPresent(header.cwd)
      if (pathKeys.has(rawKey) || pathKeys.has(canonicalKey)) {
        collected.add(header.id)
      }
    }
    return [...collected]
  }

  private async ensureWorkWorkspace(workDirectory: string): Promise<ProjectRegistryWorkspaceView> {
    await mkdir(workDirectory, { recursive: true })
    const canonicalWork = await realpath(workDirectory)
    const workKey = comparePathKey(canonicalWork)
    const existing = this.workspaceHost.list().find(ws => comparePathKey(ws.path) === workKey)
    if (existing !== undefined) return existing
    return this.workspaceHost.create(canonicalWork, 'Work')
  }
}
