/**
 * 主进程项目领域控制器集中装配模块：统一安装附件、任务、终端、后台命令、通知、
 * 会话交接、Git Worktree、工作区事件与文件树状态控制器，并返回统一的 `dispose()` 句柄列表。
 */
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { app, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { installAttachmentController } from '../attachments/attachment-controller.ts'
import { installChatAssetController } from '../attachments/chat-asset-controller.ts'
import { installFileWorkspaceStateController } from '../files/file-workspace-state-controller.ts'
import { installJobsController } from '../jobs/jobs-controller.ts'
import { focusPrimaryWindow } from '../lifecycle/app-lifecycle.ts'
import { installNotificationController } from '../notifications/notification-controller.ts'
import { installProjectEventsController } from '../runtime/project-events-controller.ts'
import type { MydshRuntimeSupervisor } from '../runtime/runtime-supervisor.ts'
import { installSessionHandoffController } from '../sessions/session-handoff-controller.ts'
import { installProjectTaskController } from '../tasks/project-task-controller.ts'
import { installTerminalController } from '../terminal/terminal-controller.ts'
import type { ProjectIpcController } from './project-ipc-controller.ts'
import { installWorktreeController } from './worktree-controller.ts'
import { installOrchestrationController } from '../orchestration/orchestration-controller.ts'
import { installGitHubController } from '../github/github-controller.ts'

/** 装配项目域控制器所需的宿主依赖。 */
export interface ProjectDomainControllersOptions {
  readonly win: BrowserWindow
  readonly isVerifyMode: boolean
  readonly supervisor: MydshRuntimeSupervisor
  readonly runtimeCall: (endpoint: string, args: Record<string, unknown>) => Promise<unknown>
  readonly projectController: ProjectIpcController
  readonly assertSender: (event: IpcMainInvokeEvent) => void
}

function installCollaborationControllers(
  options: ProjectDomainControllersOptions,
): ReadonlyArray<{ dispose(): void }> {
  const { win, supervisor, runtimeCall, projectController, assertSender } = options
  const resolveProjectDirectory = projectController.resolveProjectDirectory
  return [
    installSessionHandoffController({ window: win, runtime: supervisor, assertSender }),
    installWorktreeController({
      window: win,
      assertSender,
      resolveProjectDirectory,
      runtimeCall,
      onManagedProjectsMutated: async () => {
        const managed = await runtimeCall('mydshProjects/list', {})
        await projectController.syncFromManagedProjects(managed)
      },
    }),
    installOrchestrationController({ window: win, runtime: supervisor, assertSender }),
    installGitHubController({
      window: win,
      assertSender,
      resolveProjectDirectory,
      runtimeCall,
    }),
  ]
}

/** 安装全部项目与会话域 IPC 控制器，返回统一可释放句柄数组。 */
export function installProjectDomainControllers(
  options: ProjectDomainControllersOptions,
): ReadonlyArray<{ dispose(): void }> {
  const { win, isVerifyMode, supervisor, projectController, assertSender } = options
  // 主窗口挂载的独立领域控制器较多，每个控制器都在窗口关闭时独立登记一次性清理，需提高监听器阈值。
  if (win.getMaxListeners() < 24) win.setMaxListeners(24)
  const resolveProjectDirectory = projectController.resolveProjectDirectory
  const userData = app.getPath('userData')
  const resolveMydshHome = () => supervisor.installed?.mydshHome ?? join(homedir(), '.mydsh')
  const attachmentController = installAttachmentController({ window: win, assertSender })
  const chatAssetController = installChatAssetController({
    window: win,
    assertSender,
    resolveMydshHome,
    resolveAcpDataRoot: () => join(resolveMydshHome(), 'data', 'acp'),
    resolveConnectionSecretsDir: () => join(userData, 'connection-secrets'),
  })
  const projectTaskController = installProjectTaskController({
    window: win,
    storagePath: join(userData, 'project-tasks.json'),
    assertSender,
    resolveProjectDirectory,
    resolveBundleRoot: () => {
      const runtimeDirectory = supervisor.installed?.runtimeDirectory
      if (!runtimeDirectory) return undefined
      return runtimeDirectory.toLowerCase().endsWith('.asar')
        ? dirname(runtimeDirectory)
        : runtimeDirectory
    },
  })
  const terminalController = installTerminalController({
    window: win,
    assertSender,
    runtime: supervisor,
    resolveTaskLaunch: (projectId, taskId) =>
      projectTaskController.resolveLaunch(projectId, taskId),
  })
  const jobsController = installJobsController({ window: win, assertSender, runtime: supervisor })
  const notificationController = installNotificationController({
    window: win,
    runtime: supervisor,
    isVerifyMode,
    focusWindow: () => {
      focusPrimaryWindow(win)
    },
    assertSender,
  })
  const projectEventsController = installProjectEventsController({
    window: win,
    runtime: supervisor,
  })
  const fileWorkspaceStateController = installFileWorkspaceStateController({
    storagePath: join(userData, 'file-workspace-state.json'),
    assertSender,
    resolveProjectDirectory,
  })
  return [
    attachmentController,
    chatAssetController,
    terminalController,
    jobsController,
    notificationController,
    ...installCollaborationControllers(options),
    projectEventsController,
    projectTaskController,
    fileWorkspaceStateController,
  ]
}
