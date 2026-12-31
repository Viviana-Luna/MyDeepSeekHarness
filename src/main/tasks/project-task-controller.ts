/**
 * 项目脚本任务主进程服务与 IPC 控制器（运行在 Electron 主进程）：
 * 统一协调每个项目的混合 `.mydsh/` 脚本视图（`.mydsh/scripts.json` 惰性原子持久化与
 * `.mydsh/scripts/` 独立脚本文件扫描）、旧集中式 `userData/project-tasks.json` 平滑读取与迁移，
 * 以及终端执行前的工作目录边界复核和 Windows 批处理路径安全校验。
 * 持有项目级串行写锁状态、任务归属索引与 4 个 IPC 处理器，由 `dispose()` 注销全部通道。
 */
import { randomUUID } from 'node:crypto'
import { realpath as fsRealpath } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { promisify } from 'node:util'
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  DESKTOP_PROJECT_TASK_CHANNELS,
  DESKTOP_PROJECT_TASK_LIMITS,
  type DesktopProjectTaskDefinition,
  type DesktopProjectTaskEvent,
  type DesktopProjectTaskSaveRequest,
  type ProjectTaskLaunch,
} from '../../shared/project-tasks.ts'
import {
  assertSafeWindowsBatchPath,
  resolveStandaloneScriptRunner,
  scanStandaloneProjectScripts,
  type ScannedStandaloneScript,
} from './project-script-scanner.ts'
import {
  isPathInsideRoot,
  parseProjectId,
  parseProjectTaskId,
  parseProjectTaskSaveRequest,
  readLegacyProjectTasks,
  readProjectScriptsConfig,
  resolveRealProjectRoot,
  writeLegacyProjectTasks,
  writeProjectScriptsConfig,
} from './project-task-storage.ts'

export type { ProjectTaskLaunch } from '../../shared/project-tasks.ts'

const resolveNativeRealpath = promisify(fsRealpath.native)
const STANDALONE_MANAGEMENT_ERROR = '独立脚本文件请在项目目录 .mydsh/scripts 中管理'

/** 主进程项目脚本任务控制器对外句柄。 */
export interface ProjectTaskController {
  resolveLaunch(projectId: unknown, taskId: unknown): Promise<ProjectTaskLaunch>
  dispose(): void
}

/** 构造 `ProjectTaskService` 时的可选平台与随包工具链配置。 */
export interface ProjectTaskServiceRuntimeOptions {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly resolveBundleRoot?: () => string | undefined
}

/** 安装项目脚本 IPC 控制器所需的宿主依赖。 */
export interface ProjectTaskControllerOptions {
  readonly window: BrowserWindow
  readonly storagePath: string
  readonly assertSender: (event: IpcMainInvokeEvent) => void
  readonly resolveProjectDirectory: (projectId: unknown) => string
  readonly resolveBundleRoot?: () => string | undefined
}

interface EffectiveConfigSnapshot {
  readonly fromProjectConfig: boolean
  readonly tasks: DesktopProjectTaskDefinition[]
}

function cloneTaskDefinition(
  definition: DesktopProjectTaskDefinition,
): DesktopProjectTaskDefinition {
  return {
    ...definition,
    args: [...definition.args],
    env: { ...definition.env },
  }
}

class KeyedAsyncMutex {
  private readonly tails = new Map<string, Promise<void>>()

  async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    let unlock!: () => void
    const current = new Promise<void>(done => {
      unlock = done
    })
    const nextTail = previous.catch(() => undefined).then(() => current)
    this.tails.set(key, nextTail)
    await previous.catch(() => undefined)
    try {
      return await work()
    } finally {
      unlock()
      if (this.tails.get(key) === nextTail) this.tails.delete(key)
    }
  }
}

class LegacyTaskRegistry {
  private writeTail: Promise<void> = Promise.resolve()
  private loaded?: Promise<Map<string, DesktopProjectTaskDefinition[]>>

  constructor(private readonly storagePath: string) {}

  readAll(): Promise<Map<string, DesktopProjectTaskDefinition[]>> {
    this.loaded ??= readLegacyProjectTasks(this.storagePath)
    return this.loaded
  }

  async mutate(
    transform: (
      current: ReadonlyMap<string, DesktopProjectTaskDefinition[]>,
    ) => Map<string, DesktopProjectTaskDefinition[]> | null,
  ): Promise<void> {
    const apply = async (): Promise<void> => {
      const current = await this.readAll()
      const next = transform(current)
      if (next === null) return
      await writeLegacyProjectTasks(this.storagePath, next)
      this.loaded = Promise.resolve(next)
    }
    const chained = this.writeTail.catch(() => undefined).then(apply)
    this.writeTail = chained.catch(() => undefined)
    await chained
  }

  async pruneProjectSafely(projectId: string): Promise<void> {
    try {
      await this.mutate(current => {
        if (!current.has(projectId)) return null
        const next = new Map(current)
        next.delete(projectId)
        return next
      })
    } catch (error) {
      // 项目内 `.mydsh/scripts.json` 已原子落盘，旧集中存储清理失败仅记录告警，不回滚已提交保存。
      console.warn('清理旧项目任务存储失败（项目内配置已保存）：', error)
    }
  }
}

class TaskOwnershipIndex {
  private readonly configOwnersByTaskId = new Map<string, Set<string>>()
  private readonly fileTaskIdsByProject = new Map<string, Set<string>>()

  replaceProjectIndex(
    projectId: string,
    configTasks: readonly DesktopProjectTaskDefinition[],
    fileTasks: readonly DesktopProjectTaskDefinition[],
  ): void {
    for (const [taskId, owners] of this.configOwnersByTaskId.entries()) {
      owners.delete(projectId)
      if (owners.size === 0) this.configOwnersByTaskId.delete(taskId)
    }
    for (const task of configTasks) this.addConfigOwner(task.id, projectId)
    this.setFileTaskIds(
      projectId,
      fileTasks.map(task => task.id),
    )
  }

  addConfigOwner(taskId: string, projectId: string): void {
    const owners = this.configOwnersByTaskId.get(taskId) ?? new Set<string>()
    owners.add(projectId)
    this.configOwnersByTaskId.set(taskId, owners)
  }

  removeConfigOwner(taskId: string, projectId: string): void {
    const owners = this.configOwnersByTaskId.get(taskId)
    if (owners === undefined) return
    owners.delete(projectId)
    if (owners.size === 0) this.configOwnersByTaskId.delete(taskId)
  }

  setFileTaskIds(projectId: string, ids: readonly string[]): void {
    this.fileTaskIdsByProject.set(projectId, new Set(ids))
  }

  hasCachedFileTask(projectId: string, taskId: string): boolean {
    return this.fileTaskIdsByProject.get(projectId)?.has(taskId) ?? false
  }

  hasFileTaskAnywhere(taskId: string): boolean {
    for (const ids of this.fileTaskIdsByProject.values()) {
      if (ids.has(taskId)) return true
    }
    return false
  }

  getKnownConfigOwners(taskId: string): ReadonlySet<string> {
    return this.configOwnersByTaskId.get(taskId) ?? new Set<string>()
  }
}

function buildUpsertedTaskList(
  existing: readonly DesktopProjectTaskDefinition[],
  request: DesktopProjectTaskSaveRequest,
): {
  readonly nextTasks: DesktopProjectTaskDefinition[]
  readonly saved: DesktopProjectTaskDefinition
} {
  const nextTasks = [...existing]
  const existingIndex =
    request.taskId === undefined ? -1 : nextTasks.findIndex(task => task.id === request.taskId)
  if (request.taskId !== undefined && existingIndex === -1) {
    throw new Error('要编辑的项目任务不存在')
  }
  if (
    request.taskId === undefined &&
    nextTasks.length >= DESKTOP_PROJECT_TASK_LIMITS.maxTasksPerProject
  ) {
    throw new Error(
      `每个项目最多保存 ${String(DESKTOP_PROJECT_TASK_LIMITS.maxTasksPerProject)} 个任务`,
    )
  }
  const saved: DesktopProjectTaskDefinition = {
    id: request.taskId ?? randomUUID(),
    projectId: request.projectId,
    name: request.name,
    executable: request.executable,
    args: [...request.args],
    cwd: request.cwd,
    env: { ...request.env },
    allowConcurrent: request.allowConcurrent,
    source: 'config',
  }
  if (existingIndex === -1) nextTasks.push(saved)
  else nextTasks[existingIndex] = saved
  return { nextTasks, saved }
}

function parseOrderedTaskIds(input: unknown): string[] {
  if (!Array.isArray(input) || input.some(item => typeof item !== 'string')) {
    throw new Error('项目任务顺序无效')
  }
  return input.map(parseProjectTaskId)
}

function reorderTaskList(
  tasks: readonly DesktopProjectTaskDefinition[],
  orderedIds: readonly string[],
): DesktopProjectTaskDefinition[] {
  const uniqueIds = new Set(orderedIds)
  if (
    orderedIds.length !== tasks.length ||
    uniqueIds.size !== orderedIds.length ||
    tasks.some(task => !uniqueIds.has(task.id))
  ) {
    throw new Error('项目任务顺序必须完整包含当前项目的全部任务')
  }
  const lookup = new Map(tasks.map(task => [task.id, task]))
  return orderedIds.map(id => lookup.get(id) as DesktopProjectTaskDefinition)
}

async function resolveConfigTaskLaunch(
  task: DesktopProjectTaskDefinition,
  projectRoot: string,
): Promise<ProjectTaskLaunch> {
  const requestedCwd = task.cwd === '' ? projectRoot : resolve(projectRoot, task.cwd)
  const realCwd = await resolveNativeRealpath(requestedCwd).catch(() => {
    throw new Error('项目任务工作目录不存在')
  })
  if (!isPathInsideRoot(projectRoot, realCwd) || !(await stat(realCwd)).isDirectory()) {
    throw new Error('项目任务工作目录越过了项目根目录')
  }
  return {
    taskId: task.id,
    name: task.name,
    executable: task.executable,
    args: [...task.args],
    cwd: realCwd,
    env: { ...task.env },
    allowConcurrent: task.allowConcurrent,
  }
}

function buildStandaloneTaskLaunch(params: {
  readonly matched: ScannedStandaloneScript
  readonly projectRoot: string
  readonly platform: NodeJS.Platform
  readonly env: NodeJS.ProcessEnv
  readonly bundleRoot?: string
}): ProjectTaskLaunch {
  const { matched, projectRoot, platform, env, bundleRoot } = params
  const extension = extname(matched.relativeScriptPath).toLowerCase()
  if (extension === '.bat' || extension === '.cmd') {
    if (platform !== 'win32') throw new Error('Windows 批处理脚本仅支持在 Windows 运行')
    assertSafeWindowsBatchPath(matched.realPath)
  }
  const runner = resolveStandaloneScriptRunner({
    relativeScriptPath: matched.relativeScriptPath,
    absoluteScriptPath: matched.realPath,
    platform,
    env,
    ...(bundleRoot === undefined ? {} : { bundleRoot }),
  })
  return {
    taskId: matched.definition.id,
    name: matched.definition.name,
    executable: runner.executable,
    args: runner.args,
    cwd: projectRoot,
    env: { ...runner.env },
    allowConcurrent: false,
  }
}

/**
 * 混合模式项目脚本管理服务：
 * 优先从项目内 `.mydsh/scripts.json` 与 `.mydsh/scripts/` 读取任务，缺省回退旧存储；
 * 仅在结构化保存或重排时惰性创建 `.mydsh/`，并在落盘后自动清理旧集中存储条目。
 */
export class ProjectTaskService {
  private readonly writeLocks = new KeyedAsyncMutex()
  private readonly legacyStore: LegacyTaskRegistry
  private readonly ownership = new TaskOwnershipIndex()
  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly resolveBundleRoot: (() => string | undefined) | undefined

  constructor(
    storagePath: string,
    private readonly resolveProjectDirectory: (projectId: unknown) => string,
    private readonly publish: (event: DesktopProjectTaskEvent) => void,
    runtimeOptions: ProjectTaskServiceRuntimeOptions = {},
  ) {
    this.legacyStore = new LegacyTaskRegistry(storagePath)
    this.platform = runtimeOptions.platform ?? process.platform
    this.env = runtimeOptions.env ?? process.env
    this.resolveBundleRoot = runtimeOptions.resolveBundleRoot
  }

  /** 列出指定项目的全部脚本（结构化配置在前、`.mydsh/scripts/` 文件脚本在后），不创建 `.mydsh/`。 */
  async list(projectIdInput: unknown): Promise<readonly DesktopProjectTaskDefinition[]> {
    const projectId = parseProjectId(projectIdInput)
    const projectDirectory = this.resolveProjectDirectory(projectId)
    const { tasks: configTasks } = await this.loadConfigTasks(projectId, projectDirectory)
    const standalone = await this.scanStandalone(projectId, projectDirectory)
    const fileTasks = standalone.map(item => item.definition)
    this.ownership.replaceProjectIndex(projectId, configTasks, fileTasks)
    return [...configTasks, ...fileTasks].map(cloneTaskDefinition)
  }

  /** 新增或更新结构化项目脚本并原子写入 `.mydsh/scripts.json`；禁止通过本接口改写独立脚本文件。 */
  async save(value: unknown): Promise<DesktopProjectTaskDefinition> {
    const request = parseProjectTaskSaveRequest(value)
    return this.writeLocks.run(request.projectId, async () => {
      const projectDirectory = this.resolveProjectDirectory(request.projectId)
      if (
        request.taskId !== undefined &&
        (await this.isStandaloneTask(request.projectId, projectDirectory, request.taskId))
      ) {
        throw new Error(STANDALONE_MANAGEMENT_ERROR)
      }
      const { tasks: existing } = await this.loadConfigTasks(request.projectId, projectDirectory)
      const { nextTasks, saved } = buildUpsertedTaskList(existing, request)
      await writeProjectScriptsConfig(projectDirectory, nextTasks)
      await this.legacyStore.pruneProjectSafely(request.projectId)
      this.ownership.addConfigOwner(saved.id, request.projectId)
      const snapshot = cloneTaskDefinition(saved)
      this.publish({ type: 'snapshot', projectId: request.projectId, task: snapshot })
      return snapshot
    })
  }

  /** 删除一条结构化项目脚本；禁止删除 `.mydsh/scripts/` 独立脚本文件。 */
  async remove(taskIdInput: unknown, projectIdInput?: unknown): Promise<void> {
    const taskId = parseProjectTaskId(taskIdInput)
    const explicitProjectId = projectIdInput === undefined ? null : parseProjectId(projectIdInput)
    const ownerProjectId = explicitProjectId ?? (await this.resolveSingleConfigOwner(taskId))
    if (ownerProjectId === null) {
      if (this.ownership.hasFileTaskAnywhere(taskId)) throw new Error(STANDALONE_MANAGEMENT_ERROR)
      throw new Error('项目任务不存在')
    }
    await this.writeLocks.run(ownerProjectId, async () => {
      const projectDirectory = this.resolveProjectDirectory(ownerProjectId)
      if (await this.isStandaloneTask(ownerProjectId, projectDirectory, taskId)) {
        throw new Error(STANDALONE_MANAGEMENT_ERROR)
      }
      const { fromProjectConfig, tasks } = await this.loadConfigTasks(
        ownerProjectId,
        projectDirectory,
      )
      if (!tasks.some(task => task.id === taskId)) throw new Error('项目任务不存在')
      const remaining = tasks.filter(task => task.id !== taskId)
      await this.persistAfterRemoval(ownerProjectId, projectDirectory, fromProjectConfig, remaining)
      this.ownership.removeConfigOwner(taskId, ownerProjectId)
      this.publish({ type: 'removed', projectId: ownerProjectId, taskId })
    })
  }

  /** 重排指定项目的结构化脚本顺序并原子持久化至 `.mydsh/scripts.json`。 */
  async reorder(projectIdInput: unknown, taskIdsInput: unknown): Promise<void> {
    const projectId = parseProjectId(projectIdInput)
    const orderedIds = parseOrderedTaskIds(taskIdsInput)
    await this.writeLocks.run(projectId, async () => {
      const projectDirectory = this.resolveProjectDirectory(projectId)
      const { tasks } = await this.loadConfigTasks(projectId, projectDirectory)
      const reordered = reorderTaskList(tasks, orderedIds)
      await writeProjectScriptsConfig(projectDirectory, reordered)
      await this.legacyStore.pruneProjectSafely(projectId)
      this.publish({ type: 'reordered', projectId, taskIds: orderedIds })
    })
  }

  /** 为终端控制器解析经过路径与平台安全复核的脚本启动规格。 */
  async resolveLaunch(projectIdInput: unknown, taskIdInput: unknown): Promise<ProjectTaskLaunch> {
    const projectId = parseProjectId(projectIdInput)
    const taskId = parseProjectTaskId(taskIdInput)
    const projectDirectory = this.resolveProjectDirectory(projectId)
    const projectRoot = await resolveRealProjectRoot(projectDirectory)
    const { tasks: configTasks } = await this.loadConfigTasks(projectId, projectDirectory)
    const matchedConfig = configTasks.find(task => task.id === taskId)
    if (matchedConfig !== undefined) return resolveConfigTaskLaunch(matchedConfig, projectRoot)

    const standalone = await this.scanStandalone(projectId, projectRoot)
    const matchedStandalone = standalone.find(item => item.definition.id === taskId)
    if (matchedStandalone === undefined) throw new Error('项目任务不存在或不属于当前项目')
    const bundleRoot = this.resolveBundleRoot?.()
    return buildStandaloneTaskLaunch({
      matched: matchedStandalone,
      projectRoot,
      platform: this.platform,
      env: this.env,
      ...(bundleRoot === undefined ? {} : { bundleRoot }),
    })
  }

  private async persistAfterRemoval(
    projectId: string,
    projectDirectory: string,
    fromProjectConfig: boolean,
    remaining: readonly DesktopProjectTaskDefinition[],
  ): Promise<void> {
    if (fromProjectConfig) {
      await writeProjectScriptsConfig(projectDirectory, remaining)
      await this.legacyStore.pruneProjectSafely(projectId)
      return
    }
    // 仅存在于旧集中存储且尚未创建 `.mydsh/` 时直接更新旧存储，避免污染项目目录。
    await this.legacyStore.mutate(current => {
      const next = new Map(current)
      if (remaining.length === 0) next.delete(projectId)
      else next.set(projectId, [...remaining])
      return next
    })
  }

  private async loadConfigTasks(
    projectId: string,
    projectDirectory: string,
  ): Promise<EffectiveConfigSnapshot> {
    const projectConfig = await readProjectScriptsConfig(projectDirectory, projectId)
    if (projectConfig.exists) return { fromProjectConfig: true, tasks: projectConfig.tasks }
    const legacy = await this.legacyStore.readAll()
    return {
      fromProjectConfig: false,
      tasks: (legacy.get(projectId) ?? []).map(cloneTaskDefinition),
    }
  }

  private scanStandalone(
    projectId: string,
    projectDirectory: string,
  ): Promise<ScannedStandaloneScript[]> {
    const bundleRoot = this.resolveBundleRoot?.()
    return scanStandaloneProjectScripts({
      projectDirectory,
      projectId,
      platform: this.platform,
      env: this.env,
      ...(bundleRoot === undefined ? {} : { bundleRoot }),
    })
  }

  private async isStandaloneTask(
    projectId: string,
    projectDirectory: string,
    taskId: string,
  ): Promise<boolean> {
    if (this.ownership.hasCachedFileTask(projectId, taskId)) return true
    const standalone = await this.scanStandalone(projectId, projectDirectory)
    const ids = standalone.map(item => item.definition.id)
    this.ownership.setFileTaskIds(projectId, ids)
    return ids.includes(taskId)
  }

  private async resolveSingleConfigOwner(taskId: string): Promise<string | null> {
    const owners = new Set<string>(this.ownership.getKnownConfigOwners(taskId))
    const legacy = await this.legacyStore.readAll()
    for (const [storedProjectId, tasks] of legacy.entries()) {
      if (tasks.some(task => task.id === taskId)) owners.add(storedProjectId)
    }
    if (owners.size === 0) return null
    if (owners.size > 1) {
      throw new Error('多个项目存在相同脚本 ID，请明确指定项目标识后再删除')
    }
    return [...owners][0] ?? null
  }
}

/**
 * 在主进程注册项目脚本任务的全部 IPC 通道并返回控制器句柄。
 * 所有调用均经 `assertSender` 复核来源；窗口销毁或应用退出时须执行 `dispose()` 注销处理器。
 */
export function installProjectTaskController(
  options: ProjectTaskControllerOptions,
): ProjectTaskController {
  let disposed = false
  const emitEvent = (event: DesktopProjectTaskEvent): void => {
    if (disposed || options.window.isDestroyed()) return
    options.window.webContents.send(DESKTOP_PROJECT_TASK_CHANNELS.event, event)
  }
  const runtimeOptions: ProjectTaskServiceRuntimeOptions =
    options.resolveBundleRoot === undefined ? {} : { resolveBundleRoot: options.resolveBundleRoot }
  const service = new ProjectTaskService(
    options.storagePath,
    options.resolveProjectDirectory,
    emitEvent,
    runtimeOptions,
  )

  const channels: readonly [string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown][] =
    [
      [
        DESKTOP_PROJECT_TASK_CHANNELS.list,
        (event, projectId) => {
          options.assertSender(event)
          return service.list(projectId)
        },
      ],
      [
        DESKTOP_PROJECT_TASK_CHANNELS.save,
        (event, request) => {
          options.assertSender(event)
          return service.save(request)
        },
      ],
      [
        DESKTOP_PROJECT_TASK_CHANNELS.remove,
        (event, taskId, projectId) => {
          options.assertSender(event)
          return service.remove(taskId, projectId)
        },
      ],
      [
        DESKTOP_PROJECT_TASK_CHANNELS.reorder,
        (event, projectId, taskIds) => {
          options.assertSender(event)
          return service.reorder(projectId, taskIds)
        },
      ],
    ]

  for (const [channel, handler] of channels) ipcMain.handle(channel, handler)

  return {
    resolveLaunch: (projectId, taskId) => service.resolveLaunch(projectId, taskId),
    dispose(): void {
      if (disposed) return
      disposed = true
      for (const [channel] of channels) ipcMain.removeHandler(channel)
    },
  }
}
