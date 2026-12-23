/**
 * 项目脚本任务主进程控制器：运行在 Electron 主进程。
 * 统一管理每个项目的混合 `.mydsh/` 脚本存储（`.mydsh/scripts.json` 惰性持久化 + `.mydsh/scripts/` 独立脚本扫描），
 * 兼容平滑读取旧 `userData/project-tasks.json`，并为终端控制器解析经过路径边界复核的启动规格。
 */
import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  DESKTOP_PROJECT_TASK_CHANNELS,
  DESKTOP_PROJECT_TASK_LIMITS,
  type DesktopProjectTaskDefinition,
  type DesktopProjectTaskEvent,
  type ProjectTaskLaunch,
} from '../../shared/project-tasks.ts'
import {
  resolveStandaloneScriptRunner,
  scanStandaloneProjectScripts,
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

/** 主进程项目脚本控制器对外句柄。 */
export interface ProjectTaskController {
  resolveLaunch(projectId: unknown, taskId: unknown): Promise<ProjectTaskLaunch>
  dispose(): void
}

function cloneDefinition(definition: DesktopProjectTaskDefinition): DesktopProjectTaskDefinition {
  return {
    ...definition,
    args: [...definition.args],
    env: { ...definition.env },
  }
}

/** 混合模式项目脚本服务：优先读取项目内 `.mydsh/`，缺省回退旧存储并在保存时惰性迁移。 */
export class ProjectTaskService {
  private readonly knownConfigTaskOwners = new Map<string, string>()
  private readonly knownFileTaskIds = new Set<string>()
  private legacyLoaded?: Promise<Map<string, DesktopProjectTaskDefinition[]>>

  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv

  constructor(
    private readonly storagePath: string,
    private readonly resolveProjectDirectory: (projectId: unknown) => string,
    private readonly publish: (event: DesktopProjectTaskEvent) => void,
    runtimeOptions: {
      readonly platform?: NodeJS.Platform
      readonly env?: NodeJS.ProcessEnv
    } = {},
  ) {
    this.platform = runtimeOptions.platform ?? process.platform
    this.env = runtimeOptions.env ?? process.env
  }

  /** 列出指定项目的全部脚本（结构化配置在前，`.mydsh/scripts/` 独立脚本在后），不创建 `.mydsh/`。 */
  async list(projectIdInput: unknown): Promise<readonly DesktopProjectTaskDefinition[]> {
    const id = parseProjectId(projectIdInput)
    const projectDirectory = this.resolveProjectDirectory(id)
    const { tasks: configTasks } = await this.loadEffectiveConfigTasks(id, projectDirectory)
    const standalone = await scanStandaloneProjectScripts({
      projectDirectory,
      projectId: id,
      platform: this.platform,
      env: this.env,
    })
    this.indexProjectTasks(
      id,
      configTasks,
      standalone.map(item => item.definition),
    )
    return [...configTasks, ...standalone.map(item => item.definition)].map(cloneDefinition)
  }

  /** 新增或更新指定项目的结构化脚本，并惰性创建写入项目内 `.mydsh/scripts.json`。 */
  async save(value: unknown): Promise<DesktopProjectTaskDefinition> {
    const request = parseProjectTaskSaveRequest(value)
    const projectDirectory = this.resolveProjectDirectory(request.projectId)
    if (request.taskId !== undefined && this.knownFileTaskIds.has(request.taskId)) {
      throw new Error('独立脚本文件请在项目目录 .mydsh/scripts 中管理')
    }
    const { tasks: existing } = await this.loadEffectiveConfigTasks(
      request.projectId,
      projectDirectory,
    )
    const tasks = [...existing]
    const index =
      request.taskId === undefined ? -1 : tasks.findIndex(task => task.id === request.taskId)
    if (request.taskId !== undefined && index === -1) throw new Error('要编辑的项目任务不存在')
    if (
      request.taskId === undefined &&
      tasks.length >= DESKTOP_PROJECT_TASK_LIMITS.maxTasksPerProject
    ) {
      throw new Error(
        `每个项目最多保存 ${String(DESKTOP_PROJECT_TASK_LIMITS.maxTasksPerProject)} 个任务`,
      )
    }
    const definition: DesktopProjectTaskDefinition = {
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
    if (index === -1) tasks.push(definition)
    else tasks[index] = definition
    await writeProjectScriptsConfig(projectDirectory, tasks)
    await this.pruneLegacyProject(request.projectId)
    this.knownConfigTaskOwners.set(definition.id, request.projectId)
    const snapshot = cloneDefinition(definition)
    this.publish({ type: 'snapshot', projectId: request.projectId, task: snapshot })
    return snapshot
  }

  /** 删除一条结构化脚本；禁止通过此入口删除 `.mydsh/scripts/` 独立脚本文件。 */
  async remove(taskIdInput: unknown): Promise<void> {
    const id = parseProjectTaskId(taskIdInput)
    if (this.knownFileTaskIds.has(id)) {
      throw new Error('独立脚本文件请在项目目录 .mydsh/scripts 中管理')
    }
    const ownerProjectId = await this.findConfigTaskOwner(id)
    if (ownerProjectId === null) throw new Error('项目任务不存在')
    const projectDirectory = this.resolveProjectDirectory(ownerProjectId)
    const { fromProjectConfig, tasks } = await this.loadEffectiveConfigTasks(
      ownerProjectId,
      projectDirectory,
    )
    if (!tasks.some(task => task.id === id)) throw new Error('项目任务不存在')
    const nextTasks = tasks.filter(task => task.id !== id)
    if (fromProjectConfig) {
      await writeProjectScriptsConfig(projectDirectory, nextTasks)
      await this.pruneLegacyProject(ownerProjectId)
    } else {
      // 仅存在于旧存储且尚未落盘 `.mydsh/` 时直接更新旧存储，保持对项目目录的零污染。
      const legacy = await this.loadLegacy()
      if (nextTasks.length === 0) legacy.delete(ownerProjectId)
      else legacy.set(ownerProjectId, nextTasks)
      await writeLegacyProjectTasks(this.storagePath, legacy)
    }
    this.knownConfigTaskOwners.delete(id)
    this.publish({ type: 'removed', projectId: ownerProjectId, taskId: id })
  }

  /** 调整指定项目内结构化脚本的展示顺序并写入 `.mydsh/scripts.json`。 */
  async reorder(projectIdInput: unknown, taskIdsInput: unknown): Promise<void> {
    const id = parseProjectId(projectIdInput)
    const projectDirectory = this.resolveProjectDirectory(id)
    if (!Array.isArray(taskIdsInput) || taskIdsInput.some(value => typeof value !== 'string')) {
      throw new Error('项目任务顺序无效')
    }
    const { tasks } = await this.loadEffectiveConfigTasks(id, projectDirectory)
    const ids = taskIdsInput.map(parseProjectTaskId)
    if (
      ids.length !== tasks.length ||
      new Set(ids).size !== ids.length ||
      tasks.some(task => !ids.includes(task.id))
    ) {
      throw new Error('项目任务顺序必须完整包含当前项目的全部任务')
    }
    const byId = new Map(tasks.map(task => [task.id, task]))
    const reordered = ids.map(
      candidateTaskId => byId.get(candidateTaskId) as DesktopProjectTaskDefinition,
    )
    await writeProjectScriptsConfig(projectDirectory, reordered)
    await this.pruneLegacyProject(id)
    this.publish({ type: 'reordered', projectId: id, taskIds: ids })
  }

  /** 为终端解析受信任的项目脚本启动参数（支持结构化脚本与 `.mydsh/scripts/` 独立脚本）。 */
  async resolveLaunch(projectIdInput: unknown, taskIdInput: unknown): Promise<ProjectTaskLaunch> {
    const requestedProjectId = parseProjectId(projectIdInput)
    const requestedTaskId = parseProjectTaskId(taskIdInput)
    const projectDirectory = this.resolveProjectDirectory(requestedProjectId)
    const root = await resolveRealProjectRoot(projectDirectory)
    const { tasks: configTasks } = await this.loadEffectiveConfigTasks(
      requestedProjectId,
      projectDirectory,
    )
    const configMatch = configTasks.find(task => task.id === requestedTaskId)
    if (configMatch !== undefined) {
      const requestedCwd = configMatch.cwd === '' ? root : resolve(root, configMatch.cwd)
      const cwd = await realpath(requestedCwd).catch(() => {
        throw new Error('项目任务工作目录不存在')
      })
      if (!isPathInsideRoot(root, cwd) || !(await stat(cwd)).isDirectory()) {
        throw new Error('项目任务工作目录越过了项目根目录')
      }
      return {
        taskId: configMatch.id,
        name: configMatch.name,
        executable: configMatch.executable,
        args: [...configMatch.args],
        cwd,
        env: { ...configMatch.env },
        allowConcurrent: configMatch.allowConcurrent,
      }
    }
    return this.resolveStandaloneLaunch(requestedProjectId, requestedTaskId, root)
  }

  private async resolveStandaloneLaunch(
    projectId: string,
    requestedTaskId: string,
    projectRoot: string,
  ): Promise<ProjectTaskLaunch> {
    const standalone = await scanStandaloneProjectScripts({
      projectDirectory: projectRoot,
      projectId,
      platform: this.platform,
      env: this.env,
    })
    const matched = standalone.find(item => item.definition.id === requestedTaskId)
    if (matched === undefined) throw new Error('项目任务不存在或不属于当前项目')
    const extension = extname(matched.relativeScriptPath).toLowerCase()
    if (this.platform !== 'win32' && (extension === '.bat' || extension === '.cmd')) {
      throw new Error('Windows 批处理脚本仅支持在 Windows 运行')
    }
    const runner = resolveStandaloneScriptRunner({
      relativeScriptPath: matched.relativeScriptPath,
      absoluteScriptPath: matched.realPath,
      platform: this.platform,
      env: this.env,
    })
    return {
      taskId: matched.definition.id,
      name: matched.definition.name,
      executable: runner.executable,
      args: runner.args,
      cwd: projectRoot,
      env: {},
      allowConcurrent: false,
    }
  }

  private async loadEffectiveConfigTasks(
    projectId: string,
    projectDirectory: string,
  ): Promise<{
    readonly fromProjectConfig: boolean
    readonly tasks: DesktopProjectTaskDefinition[]
  }> {
    const projectConfig = await readProjectScriptsConfig(projectDirectory, projectId)
    if (projectConfig.exists) {
      return { fromProjectConfig: true, tasks: projectConfig.tasks }
    }
    const legacy = await this.loadLegacy()
    return { fromProjectConfig: false, tasks: (legacy.get(projectId) ?? []).map(cloneDefinition) }
  }

  private indexProjectTasks(
    projectId: string,
    configTasks: readonly DesktopProjectTaskDefinition[],
    fileTasks: readonly DesktopProjectTaskDefinition[],
  ): void {
    for (const [taskId, owner] of this.knownConfigTaskOwners.entries()) {
      if (owner === projectId) this.knownConfigTaskOwners.delete(taskId)
    }
    for (const task of configTasks) this.knownConfigTaskOwners.set(task.id, projectId)
    for (const task of fileTasks) this.knownFileTaskIds.add(task.id)
  }

  private async findConfigTaskOwner(id: string): Promise<string | null> {
    const cached = this.knownConfigTaskOwners.get(id)
    if (cached !== undefined) return cached
    const legacy = await this.loadLegacy()
    for (const [storedProjectId, tasks] of legacy.entries()) {
      if (tasks.some(task => task.id === id)) return storedProjectId
    }
    return null
  }

  private loadLegacy(): Promise<Map<string, DesktopProjectTaskDefinition[]>> {
    this.legacyLoaded ??= readLegacyProjectTasks(this.storagePath)
    return this.legacyLoaded
  }

  private async pruneLegacyProject(projectId: string): Promise<void> {
    const legacy = await this.loadLegacy()
    if (!legacy.has(projectId)) return
    legacy.delete(projectId)
    await writeLegacyProjectTasks(this.storagePath, legacy)
  }
}

/** 安装项目脚本 IPC 处理器，并返回用于终端解析和退出的控制器句柄。 */
export function installProjectTaskController(options: {
  window: BrowserWindow
  storagePath: string
  assertSender: (event: IpcMainInvokeEvent) => void
  resolveProjectDirectory: (projectId: unknown) => string
}): ProjectTaskController {
  let disposed = false
  const service = new ProjectTaskService(
    options.storagePath,
    options.resolveProjectDirectory,
    event => {
      if (!disposed && !options.window.isDestroyed()) {
        options.window.webContents.send(DESKTOP_PROJECT_TASK_CHANNELS.event, event)
      }
    },
  )
  ipcMain.handle(DESKTOP_PROJECT_TASK_CHANNELS.list, (event, requestedProjectId) => {
    options.assertSender(event)
    return service.list(requestedProjectId)
  })
  ipcMain.handle(DESKTOP_PROJECT_TASK_CHANNELS.save, (event, request) => {
    options.assertSender(event)
    return service.save(request)
  })
  ipcMain.handle(DESKTOP_PROJECT_TASK_CHANNELS.remove, (event, id) => {
    options.assertSender(event)
    return service.remove(id)
  })
  ipcMain.handle(DESKTOP_PROJECT_TASK_CHANNELS.reorder, (event, requestedProjectId, taskIds) => {
    options.assertSender(event)
    return service.reorder(requestedProjectId, taskIds)
  })
  return {
    resolveLaunch: (requestedProjectId, requestedTaskId) =>
      service.resolveLaunch(requestedProjectId, requestedTaskId),
    dispose() {
      if (disposed) return
      disposed = true
      ipcMain.removeHandler(DESKTOP_PROJECT_TASK_CHANNELS.list)
      ipcMain.removeHandler(DESKTOP_PROJECT_TASK_CHANNELS.save)
      ipcMain.removeHandler(DESKTOP_PROJECT_TASK_CHANNELS.remove)
      ipcMain.removeHandler(DESKTOP_PROJECT_TASK_CHANNELS.reorder)
    },
  }
}
