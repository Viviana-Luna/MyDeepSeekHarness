/**
 * 项目脚本任务（`.mydsh/scripts.json` 结构化脚本与 `.mydsh/scripts/` 独立脚本文件）共享 IPC 契约。
 * 供主进程控制器、preload 桥接与渲染进程面板共同引用，不承载具体运行副作用。
 */

/** 项目脚本 IPC 通道清单。 */
export const DESKTOP_PROJECT_TASK_CHANNELS = Object.freeze({
  list: 'dsh-desktop:project-tasks:list',
  save: 'dsh-desktop:project-tasks:save',
  remove: 'dsh-desktop:project-tasks:remove',
  reorder: 'dsh-desktop:project-tasks:reorder',
  event: 'dsh-desktop:project-tasks:event',
})

/** 项目根目录内 `.mydsh` 脚本目录与结构化配置文件相对路径。 */
export const PROJECT_TASK_STORAGE_PATHS = Object.freeze({
  directory: '.mydsh',
  configFile: '.mydsh/scripts.json',
  scriptsDirectory: '.mydsh/scripts',
})

/** 项目脚本字段与数量上限。 */
export const DESKTOP_PROJECT_TASK_LIMITS = Object.freeze({
  maxTasksPerProject: 50,
  maxScriptFilesPerProject: 100,
  maxNameLength: 80,
  maxExecutableLength: 512,
  maxArguments: 64,
  maxArgumentLength: 4_096,
  maxEnvironmentEntries: 32,
  maxEnvironmentValueLength: 4_096,
  maxRelativeCwdLength: 2_048,
})

/** 脚本来源：`config` 来自 `.mydsh/scripts.json` 或旧存储迁移；`file` 来自 `.mydsh/scripts/` 独立文件。 */
export type DesktopProjectTaskSource = 'config' | 'file'

/** 展示与持久化使用的项目脚本定义。 */
export interface DesktopProjectTaskDefinition {
  id: string
  projectId: string
  name: string
  executable: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  allowConcurrent: boolean
  /** 脚本来源，缺省按结构化配置处理。 */
  source?: DesktopProjectTaskSource
  /** 独立脚本文件相对项目根目录的路径（仅 `source === 'file'` 时提供）。 */
  scriptPath?: string
}

/** 新增或更新结构化项目脚本的请求载荷。 */
export interface DesktopProjectTaskSaveRequest {
  projectId: string
  taskId?: string
  name: string
  executable: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  allowConcurrent: boolean
}

/** 主进程向渲染进程推送的项目脚本变更事件。 */
export type DesktopProjectTaskEvent =
  | {
      type: 'snapshot'
      projectId: string
      task: DesktopProjectTaskDefinition
    }
  | {
      type: 'removed'
      projectId: string
      taskId: string
    }
  | {
      type: 'reordered'
      projectId: string
      taskIds: readonly string[]
    }

/** 终端控制器实际启动项目脚本时使用的受信任启动规格。 */
export interface ProjectTaskLaunch {
  taskId: string
  name: string
  executable: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  allowConcurrent: boolean
}
