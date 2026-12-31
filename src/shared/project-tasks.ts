/**
 * 项目脚本任务（`.mydsh/scripts.json` 配置任务与 `.mydsh/scripts/` 独立脚本文件）共享 IPC 契约。
 *
 * 供主进程项目任务控制器、preload 桥接与 renderer 任务面板共同引用，不承载任何运行副作用或句柄。
 */

/** 项目脚本任务的读写、删除、排序与变更广播 IPC 通道表。 */
export const DESKTOP_PROJECT_TASK_CHANNELS = Object.freeze({
  list: 'dsh-desktop:project-tasks:list',
  save: 'dsh-desktop:project-tasks:save',
  remove: 'dsh-desktop:project-tasks:remove',
  reorder: 'dsh-desktop:project-tasks:reorder',
  event: 'dsh-desktop:project-tasks:event',
})

/** 项目根目录下存放脚本配置与独立脚本文件的标准相对路径。 */
export const PROJECT_TASK_STORAGE_PATHS = Object.freeze({
  directory: '.mydsh',
  configFile: '.mydsh/scripts.json',
  scriptsDirectory: '.mydsh/scripts',
})

/** 项目脚本数量、字段长度、参数条目与环境变量配额上限。 */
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

/** 项目脚本来源：`config` 表示结构化配置定义，`file` 表示 `.mydsh/scripts/` 下的独立文件。 */
export type DesktopProjectTaskSource = 'config' | 'file'

/** 展示与持久化使用的项目脚本完整定义。 */
export interface DesktopProjectTaskDefinition {
  id: string
  projectId: string
  name: string
  executable: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  allowConcurrent: boolean
  /** 脚本来源，缺省时按结构化配置（`config`）解释。 */
  source?: DesktopProjectTaskSource
  /** 独立脚本文件相对项目根目录的路径，仅在 `source === 'file'` 时提供。 */
  scriptPath?: string
}

/** 新增或修改结构化项目脚本时的请求载荷。 */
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

/** 主进程向 renderer 推送的项目脚本变更事件。 */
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

/** 终端控制器实际拉起项目脚本子进程时使用的受信任启动规格。 */
export interface ProjectTaskLaunch {
  taskId: string
  name: string
  executable: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  allowConcurrent: boolean
}
