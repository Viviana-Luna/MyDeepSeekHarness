/**
 * MyDSH 后台多路径项目注册表：运行在内置 Runtime（utilityProcess）。
 * 将稳定的逻辑「项目」持久化至 `<dataDirectory>/projects.json`，维护与底层 DSH
 * `WorkspaceRegistry` 的一对多路径映射、删除项目时的会话删除或迁入 Work 编排，
 * 并向 `SandboxPolicyService` 提供同项目兄弟路径查询以支持多路径协同沙箱。
 */
/* oxlint-disable no-await-in-loop -- 注册表写盘、工作区同步与会话逐条迁移必须严格串行以保持事务一致性。 */
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  assertValidManagedProjectName,
  normalizeManagedProjectName,
  type DesktopManagedProject,
  type DesktopProjectDeleteResult,
  type DesktopProjectDeleteSessionAction,
} from '../../shared/projects.ts'
import { renameWithRetry } from '../filesystem/file-operations.ts'
import {
  allocateUniqueName,
  cloneManagedProject,
  collectOwnedSubagentIds,
  comparePathKey,
  defaultProjectNameFromPath,
  insertProjectSessionId,
  isSameNameTaken,
  parseStoredProjectsDocument,
  parseStoredProjectsDocumentDetailed,
  reorderProjectSessionIds,
  resolveCanonicalKeyIfPresent,
  resolveCanonicalKeySync,
} from './project-registry-helpers.ts'
import {
  collectProjectPathKeys,
  ensureWorkWorkspace,
  removeWorkspacesByPathKeys,
  rollbackWorkspaces,
  syncAddedWorkspaces,
  validateProjectPaths,
} from './project-registry-paths.ts'

const PROJECTS_SCHEMA_VERSION = 2

/** 底层工作区实体的最小结构视图，避免运行时注册表耦合上游品牌类型。 */
export interface ProjectRegistryWorkspaceView {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
  readonly createdAt: string
  readonly updatedAt: string
}

/** 已持久化会话头的最小结构视图，用于按项目归属收集受影响会话与子代理。 */
export interface ProjectRegistrySessionHeaderView {
  readonly id: string
  readonly cwd?: string | undefined
  readonly origin?: string | undefined
  readonly parentSession?: string | undefined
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

/**
 * MyDSH 多路径项目注册表：通过串行操作队列维护持久化状态与内存路径索引。
 * 调用方可在 Runtime 启动时挂载并将 `resolveSiblingPaths` 接入沙箱策略。
 */
export class ManagedProjectRegistry {
  private readonly filePath: string
  private readonly workspaceHost: ProjectRegistryWorkspaceHost
  private readonly sessionHost: ProjectRegistrySessionHost
  private projects: DesktopManagedProject[] = []
  private readonly legacySessionMigrationIds = new Set<string>()
  private readonly deletingSessionIds = new Set<string>()
  private loaded = false
  private dirty = false
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: ProjectRegistryOptions) {
    this.filePath = join(options.dataDirectory, 'projects.json')
    this.workspaceHost = options.workspaceHost
    this.sessionHost = options.sessionHost
  }

  /**
   * 同步返回某目录所属项目的其余配置路径，供沙箱策略在 `workspace-write` 模式下放行同项目多路径。
   * 若启动预热尚未完成，则按需同步读取本地 `projects.json` 兜底，避免首轮工具调用漏放行兄弟目录。
   */
  resolveSiblingPaths(cwd: string): readonly string[] {
    if (!cwd) return []
    const source = this.loaded ? this.projects : this.readColdProjectsSync()
    if (source.length === 0) return []
    const targetKey = resolveCanonicalKeySync(cwd)
    const owner =
      source.find(project => project.paths.some(path => comparePathKey(path) === targetKey)) ??
      source.find(project =>
        project.paths.some(path => resolveCanonicalKeySync(path) === targetKey),
      )
    if (owner === undefined) return []
    return owner.paths.filter(
      path => comparePathKey(path) !== targetKey && resolveCanonicalKeySync(path) !== targetKey,
    )
  }

  /** 列出全部受管项目；自动接管尚未登记的既有 DSH 非 Work 工作区并持久化。 */
  list(workDirectory?: string): Promise<readonly DesktopManagedProject[]> {
    return this.enqueue(async () => {
      await this.ensureLoadedAndReconciled(workDirectory)
      return this.projects.map(cloneManagedProject)
    })
  }

  /** 创建新项目并为其配置的全部路径注册底层 DSH Workspace；新项目默认拥有独立的空会话列表。 */
  create(input: {
    readonly name?: string | undefined
    readonly paths: readonly string[]
    readonly workDirectory?: string | undefined
  }): Promise<DesktopManagedProject> {
    return this.enqueue(async () => {
      await this.ensureLoadedAndReconciled(input.workDirectory)
      const canonicalPaths = await validateProjectPaths({
        projects: this.projects,
        rawPaths: input.paths,
        workDirectory: input.workDirectory,
      })
      const requestedName = normalizeManagedProjectName(input.name ?? '')
      const name = requestedName
        ? this.requireUniqueExplicitName(requestedName)
        : allocateUniqueName(defaultProjectNameFromPath(canonicalPaths[0]!), this.projects)
      const createdWorkspaceIds = await syncAddedWorkspaces({
        workspaceHost: this.workspaceHost,
        projectName: name,
        paths: canonicalPaths,
        primaryPath: canonicalPaths[0]!,
      })
      const now = new Date().toISOString()
      const created: DesktopManagedProject = {
        id: randomUUID(),
        name,
        paths: canonicalPaths,
        sessionIds: [],
        createdAt: now,
        updatedAt: now,
      }
      const nextProjects = [created, ...this.projects]
      try {
        await this.persistSnapshot(nextProjects)
      } catch (error) {
        await rollbackWorkspaces(this.workspaceHost, createdWorkspaceIds)
        throw error
      }
      this.projects = nextProjects
      this.dirty = false
      return cloneManagedProject(created)
    })
  }

  /**
   * 更新项目名称和/或路径列表；新增路径仅扩展目录与沙箱边界不吸收旧会话，
   * 移除路径时自动将落在该路径下的本项目会话迁回新主路径，保证会话始终跟着项目走。
   */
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
          : await validateProjectPaths({
              projects: this.projects,
              rawPaths: input.paths,
              current,
              workDirectory: input.workDirectory,
            })
      await this.reconcileProjectPathWorkspaces(current, nextName, nextPaths)
      const updated: DesktopManagedProject = {
        ...current,
        name: nextName,
        paths: nextPaths,
        sessionIds: [...current.sessionIds],
        updatedAt: new Date().toISOString(),
      }
      this.projects = this.projects.map(project => (project.id === updated.id ? updated : project))
      this.dirty = true
      await this.persist()
      return cloneManagedProject(updated)
    })
  }

  /** 将在某项目路径下新创建或分叉的会话登记到所属项目名下，维护会话严格归属项目。 */
  attachSessionForWorkspacePath(input: {
    readonly workspacePath: string
    readonly sessionId: string
    readonly sourceSessionId?: string | undefined
    readonly workDirectory?: string | undefined
  }): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoadedAndReconciled(input.workDirectory)
      const target = await this.findProjectForSessionAttach(
        input.workspacePath,
        input.sourceSessionId,
      )
      if (target === undefined) return
      const nextProjects = this.projects.map(project => {
        if (project.id === target.id) {
          return {
            ...project,
            sessionIds: insertProjectSessionId(
              project.sessionIds,
              input.sessionId,
              input.sourceSessionId,
            ),
            updatedAt: new Date().toISOString(),
          }
        }
        if (!project.sessionIds.includes(input.sessionId)) return project
        return {
          ...project,
          sessionIds: project.sessionIds.filter(id => id !== input.sessionId),
        }
      })
      await this.persistSnapshot(nextProjects)
      this.projects = nextProjects
      this.dirty = false
    })
  }

  /** 将已永久删除的会话从所属项目名下移除；正在执行项目整体删除时跳过以避免重入死锁。 */
  detachSession(sessionId: string): Promise<void> {
    if (this.deletingSessionIds.has(sessionId)) return Promise.resolve()
    return this.enqueue(async () => {
      if (!this.loaded) {
        this.projects = await this.readFromDisk()
        this.loaded = true
      }
      if (!this.projects.some(project => project.sessionIds.includes(sessionId))) return
      const nextProjects = this.projects.map(project =>
        project.sessionIds.includes(sessionId)
          ? {
              ...project,
              sessionIds: project.sessionIds.filter(id => id !== sessionId),
              updatedAt: new Date().toISOString(),
            }
          : project,
      )
      await this.persistSnapshot(nextProjects)
      this.projects = nextProjects
      this.dirty = false
    })
  }

  /** 在受管项目内部按指定锚点调整会话显示顺序并持久化，支持跨路径会话自由排序。 */
  reorderSession(input: {
    readonly projectId: string
    readonly sessionId: string
    readonly beforeSessionId: string | null
    readonly workDirectory?: string | undefined
  }): Promise<DesktopManagedProject> {
    return this.enqueue(async () => {
      await this.ensureLoadedAndReconciled(input.workDirectory)
      const target = this.projects.find(project => project.id === input.projectId)
      if (target === undefined) throw new Error('目标项目不存在')
      const nextSessionIds = reorderProjectSessionIds(
        target.sessionIds,
        input.sessionId,
        input.beforeSessionId,
      )
      const updated: DesktopManagedProject = {
        ...target,
        sessionIds: nextSessionIds,
        updatedAt: new Date().toISOString(),
      }
      const nextProjects = this.projects.map(project =>
        project.id === updated.id ? updated : project,
      )
      await this.persistSnapshot(nextProjects)
      this.projects = nextProjects
      this.dirty = false
      return cloneManagedProject(updated)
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
      if (beforeProjectId === projectId) return this.projects.map(cloneManagedProject)
      const remaining = this.projects.filter(project => project.id !== projectId)
      const insertAt =
        beforeProjectId === null
          ? remaining.length
          : remaining.findIndex(project => project.id === beforeProjectId)
      const nextProjects = [...remaining.slice(0, insertAt), moving, ...remaining.slice(insertAt)]
      await this.persistSnapshot(nextProjects)
      this.projects = nextProjects
      this.dirty = false
      return this.projects.map(cloneManagedProject)
    })
  }

  /**
   * 删除受管项目并按用户策略处理项目名下的全部会话（含活跃、已归档及子代理会话）：
   * - `delete-sessions`：停止并永久删除该项目拥有的全部会话；
   * - `move-to-work`：停止并原子将该项目拥有的全部会话迁入 Work 目录（保留原归档态）。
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
      const pathKeys = await collectProjectPathKeys(target.paths)
      const affectedSessionIds = await this.collectOwnedDeleteSessionIds(target)
      for (const sessionId of affectedSessionIds) this.deletingSessionIds.add(sessionId)
      try {
        if (input.sessionAction === 'delete-sessions') {
          for (const sessionId of affectedSessionIds) {
            await this.sessionHost.deleteSession(sessionId)
          }
        } else {
          const workWorkspace = await ensureWorkWorkspace(this.workspaceHost, input.workDirectory)
          for (const sessionId of affectedSessionIds) {
            await this.sessionHost.relocateSessionToWorkspace(
              sessionId,
              workWorkspace.id,
              workWorkspace.path,
            )
          }
        }
      } finally {
        for (const sessionId of affectedSessionIds) this.deletingSessionIds.delete(sessionId)
      }
      await removeWorkspacesByPathKeys(this.workspaceHost, pathKeys)
      this.projects = this.projects.filter(project => project.id !== target.id)
      this.dirty = true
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
    const allWorkspaces = this.workspaceHost.list()
    const claimedKeys = new Set<string>()
    const claimedSessionIds = new Set<string>()
    for (const workspace of allWorkspaces) {
      if (workKey !== null && comparePathKey(workspace.path) === workKey) {
        for (const id of workspace.sessionIds) claimedSessionIds.add(id)
      }
    }
    for (const project of this.projects) {
      for (const sessionId of project.sessionIds) claimedSessionIds.add(sessionId)
      for (const path of project.paths) {
        claimedKeys.add(comparePathKey(path))
        claimedKeys.add(await resolveCanonicalKeyIfPresent(path))
      }
    }
    let changed = await this.migrateLegacyProjectSessions(allWorkspaces, claimedSessionIds)
    for (const workspace of allWorkspaces) {
      const wsKey = comparePathKey(workspace.path)
      if (workKey !== null && wsKey === workKey) continue
      if (claimedKeys.has(wsKey)) continue
      claimedKeys.add(wsKey)
      const adoptedSessions = workspace.sessionIds.filter(id => !claimedSessionIds.has(id))
      for (const id of adoptedSessions) claimedSessionIds.add(id)
      const uniqueName = allocateUniqueName(
        normalizeManagedProjectName(workspace.title) || defaultProjectNameFromPath(workspace.path),
        this.projects,
      )
      this.projects.push({
        id: workspace.id,
        name: uniqueName,
        paths: [workspace.path],
        sessionIds: adoptedSessions,
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
      })
      changed = true
    }
    if (changed || this.dirty) {
      this.dirty = true
      await this.persist()
    }
  }

  private async migrateLegacyProjectSessions(
    allWorkspaces: readonly ProjectRegistryWorkspaceView[],
    claimedSessionIds: Set<string>,
  ): Promise<boolean> {
    if (this.legacySessionMigrationIds.size === 0) return false
    // 仅对旧版 v1 projects.json 做一次性会话归属迁移，此后项目独立持有 sessionIds。
    let changed = false
    for (let idx = 0; idx < this.projects.length; idx += 1) {
      const project = this.projects[idx]!
      if (!this.legacySessionMigrationIds.has(project.id)) continue
      const pathKeys = await collectProjectPathKeys(project.paths)
      const matchingWorkspaces = allWorkspaces.filter(ws => pathKeys.has(comparePathKey(ws.path)))
      const migrated = matchingWorkspaces
        .flatMap(ws => ws.sessionIds)
        .filter(id => {
          if (claimedSessionIds.has(id)) return false
          claimedSessionIds.add(id)
          return true
        })
      this.projects[idx] = { ...project, sessionIds: migrated }
      changed = true
    }
    this.legacySessionMigrationIds.clear()
    return changed
  }

  private async findProjectForSessionAttach(
    workspacePath: string,
    sourceSessionId?: string,
  ): Promise<DesktopManagedProject | undefined> {
    if (sourceSessionId !== undefined) {
      const bySource = this.projects.find(project => project.sessionIds.includes(sourceSessionId))
      if (bySource !== undefined) return bySource
    }
    const targetKey = await resolveCanonicalKeyIfPresent(workspacePath)
    for (const project of this.projects) {
      for (const path of project.paths) {
        if (comparePathKey(path) === targetKey) return project
        if ((await resolveCanonicalKeyIfPresent(path)) === targetKey) return project
      }
    }
    return undefined
  }

  private readColdProjectsSync(): DesktopManagedProject[] {
    try {
      return parseStoredProjectsDocument(readFileSync(this.filePath, 'utf8'))
    } catch {
      return []
    }
  }

  private async readFromDisk(): Promise<DesktopManagedProject[]> {
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const parsed = parseStoredProjectsDocumentDetailed(raw)
    if (parsed.corrupt) {
      // 保留损坏的原始 projects.json 副本；若备份失败则抛出异常并维持未加载态，避免后续和解覆写丢失原始文件。
      const backupPath = `${this.filePath}.corrupt.${String(Date.now())}`
      try {
        await rename(this.filePath, backupPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      return []
    }
    this.legacySessionMigrationIds.clear()
    for (const id of parsed.legacySessionMigrationIds) this.legacySessionMigrationIds.add(id)
    return parsed.projects
  }

  private async persist(): Promise<void> {
    await this.persistSnapshot(this.projects)
    this.dirty = false
  }

  private async persistSnapshot(snapshot: readonly DesktopManagedProject[]): Promise<void> {
    const document: StoredProjectsDocument = {
      version: PROJECTS_SCHEMA_VERSION,
      projects: snapshot,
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

  private async reconcileProjectPathWorkspaces(
    current: DesktopManagedProject,
    nextName: string,
    nextPaths: readonly string[],
  ): Promise<void> {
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
    // 先确保新主路径工作区就绪，再把落在已移除路径上的本项目会话迁回主路径，最后删除已移除路径工作区。
    if (existingNextPaths.length > 0) {
      await syncAddedWorkspaces({
        workspaceHost: this.workspaceHost,
        projectName: nextName,
        paths: existingNextPaths,
        primaryPath: nextPaths[0]!,
      })
    }
    if (removedKeys.size > 0) {
      await this.relocateSessionsOffRemovedPaths(current, existingNextPaths[0], removedKeys)
      await removeWorkspacesByPathKeys(this.workspaceHost, removedKeys)
    }
  }

  private async relocateSessionsOffRemovedPaths(
    project: DesktopManagedProject,
    primaryPath: string | undefined,
    removedKeys: ReadonlySet<string>,
  ): Promise<void> {
    if (primaryPath === undefined || project.sessionIds.length === 0) return
    const primaryKey = await resolveCanonicalKeyIfPresent(primaryPath)
    const primaryWorkspace = this.workspaceHost
      .list()
      .find(ws => comparePathKey(ws.path) === primaryKey)
    if (primaryWorkspace === undefined) return
    const ownedSet = new Set(project.sessionIds)
    const storedHeaders = await this.sessionHost.listStoredHeaders()
    const subagentIds = collectOwnedSubagentIds(ownedSet, storedHeaders)
    const headerById = new Map(storedHeaders.map(header => [header.id, header]))
    const removedWsSessionIds = new Set<string>()
    for (const workspace of this.workspaceHost.list()) {
      if (!removedKeys.has(comparePathKey(workspace.path))) continue
      for (const id of workspace.sessionIds) removedWsSessionIds.add(id)
    }
    for (const sessionId of [...project.sessionIds, ...subagentIds]) {
      const header = headerById.get(sessionId)
      const onRemovedHeader =
        header?.cwd !== undefined &&
        (removedKeys.has(comparePathKey(header.cwd)) ||
          removedKeys.has(await resolveCanonicalKeyIfPresent(header.cwd)))
      if (!onRemovedHeader && !removedWsSessionIds.has(sessionId)) continue
      await this.sessionHost.relocateSessionToWorkspace(
        sessionId,
        primaryWorkspace.id,
        primaryWorkspace.path,
      )
    }
  }

  private async collectOwnedDeleteSessionIds(target: DesktopManagedProject): Promise<string[]> {
    const ownedPrimary = [...new Set(target.sessionIds)]
    if (ownedPrimary.length === 0) return []
    const storedHeaders = await this.sessionHost.listStoredHeaders()
    const subagentIds = collectOwnedSubagentIds(new Set(ownedPrimary), storedHeaders)
    // 先处理普通主会话、再处理隶属于这些主会话的 subagent 子代理，不影响同目录无关会话。
    return [...ownedPrimary, ...subagentIds]
  }
}
