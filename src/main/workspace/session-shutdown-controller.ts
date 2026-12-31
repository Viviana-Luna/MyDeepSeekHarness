/**
 * 主进程会话退出清理控制器：按顺序释放托盘、长按退出监听、菜单、控制器、实时流与运行核心，
 * 任一子系统同步抛错或异步清理拒绝时仍继续收尾并保证最终调用 `app.exit()`。
 */

import { app } from 'electron'
import type { installApplicationMenu } from '../app-menu.ts'
import type { HostIpcController } from '../host/host-ipc-controller.ts'
import type { LiveStreamsCoordinator } from '../host/live-streams-coordinator.ts'
import type { AppTrayController } from '../lifecycle/app-tray.ts'
import type { startWindowsDevDesktopGuard } from '../lifecycle/desktop-session-guard.ts'
import type { MacHoldToQuitController } from '../lifecycle/hold-to-quit.ts'
import type { installWindowCloseGuard } from '../lifecycle/window-close-guard.ts'
import { shutdownImportController } from '../runtime/import-controller.ts'
import type { MydshRuntimeSupervisor } from '../runtime/runtime-supervisor.ts'
import type { installWindowNavigationGuards } from '../security/window-navigation.ts'
import type { DesktopUpdateController } from '../updates/update-controller.ts'
import type { ProjectIpcController } from './project-ipc-controller.ts'

/** 非验收模式下等待异步退出清理的最长宽限时间（毫秒），超时后直接结束进程避免假死残留。 */
export const NON_VERIFY_SHUTDOWN_TIMEOUT_MS = 10_000

/** 退出控制器所需的共享主进程会话状态子集。 */
export interface ShutdownSessionState {
  quitting: boolean
  exitCode: number
  unsubscribeHostState: (() => void) | undefined
  verifyDeadlineTimer: NodeJS.Timeout | undefined
  shutdownPreparation: Promise<void> | undefined
}

/** 创建退出清理控制器所需的全部主进程句柄。 */
export interface ShutdownControllerOptions {
  readonly isVerifyMode: boolean
  readonly state: ShutdownSessionState
  readonly supervisor: Pick<MydshRuntimeSupervisor, 'shutdown'>
  readonly menu: Pick<ReturnType<typeof installApplicationMenu>, 'dispose'>
  readonly holdToQuit: Pick<MacHoldToQuitController, 'dispose'>
  readonly updateController: Pick<DesktopUpdateController, 'dispose'>
  readonly navigationGuards: Pick<
    ReturnType<typeof installWindowNavigationGuards>,
    'disposeWatcher'
  >
  readonly devDesktopGuard: Pick<ReturnType<typeof startWindowsDevDesktopGuard>, 'dispose'>
  readonly workspaceControllers: { dispose(): Promise<void> }
  readonly projectController: Pick<ProjectIpcController, 'dispose'>
  readonly appTray: Pick<AppTrayController, 'dispose'>
  readonly closeGuard: Pick<ReturnType<typeof installWindowCloseGuard>, 'dispose'>
  readonly hostIpc: Pick<HostIpcController, 'dispose'>
  readonly liveStreams: Pick<LiveStreamsCoordinator, 'stop'>
  readonly exitProcess?: (code: number) => void
  readonly timeoutMs?: number | undefined
}

function safeDispose(label: string, dispose: () => void): void {
  try {
    dispose()
  } catch (error) {
    console.warn(`退出清理${label}失败，将继续退出：`, error)
  }
}

async function waitForShutdownCleanup(
  tasks: readonly Promise<unknown>[],
  timeoutMs: number | undefined,
): Promise<void> {
  const settled = Promise.allSettled(tasks).then(results => {
    for (const result of results) {
      if (result.status === 'rejected') {
        console.warn('应用退出清理阶段出现异常，将继续退出：', result.reason)
      }
    }
  })
  if (timeoutMs === undefined) {
    await settled
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      settled,
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          console.warn(`应用退出清理超过 ${String(timeoutMs)}ms，将直接结束进程。`)
          resolve()
        }, timeoutMs)
        timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function disposeSyncSessionResources(options: ShutdownControllerOptions): {
  readonly workspaceDisposed: Promise<void>
  readonly hostIpcDisposed: Promise<void>
  readonly streamStopped: Promise<void>
} {
  const { state } = options
  safeDispose('系统托盘', () => options.appTray.dispose())
  safeDispose('长按退出监听', () => options.holdToQuit.dispose())
  safeDispose('应用菜单', () => options.menu.dispose())
  safeDispose('更新控制器', () => options.updateController.dispose())
  safeDispose('运行状态订阅', () => {
    state.unsubscribeHostState?.()
    state.unsubscribeHostState = undefined
  })
  if (state.verifyDeadlineTimer !== undefined) clearTimeout(state.verifyDeadlineTimer)
  safeDispose('导航守卫', () => options.navigationGuards.disposeWatcher())
  safeDispose('开发态会话守卫', () => options.devDesktopGuard.dispose())
  let workspaceDisposed: Promise<void> = Promise.resolve()
  safeDispose('工作区控制器', () => {
    workspaceDisposed = options.workspaceControllers.dispose()
  })
  safeDispose('项目控制器', () => options.projectController.dispose())
  safeDispose('窗口关闭守卫', () => options.closeGuard.dispose())
  let hostIpcDisposed: Promise<void> = Promise.resolve()
  safeDispose('宿主 IPC', () => {
    hostIpcDisposed = options.hostIpc.dispose()
  })
  let streamStopped: Promise<void> = Promise.resolve()
  safeDispose('实时事件流', () => {
    streamStopped = options.liveStreams.stop()
  })
  return { workspaceDisposed, hostIpcDisposed, streamStopped }
}

function resolveShutdownTimeoutMs(
  timeoutMs: number | undefined,
  isVerifyMode: boolean,
): number | undefined {
  if (timeoutMs !== undefined) return timeoutMs
  return isVerifyMode ? undefined : NON_VERIFY_SHUTDOWN_TIMEOUT_MS
}

/** 创建幂等退出函数：依次释放同步/异步资源并在收尾或超时后强制退出进程。 */
export function createShutdownController(
  options: ShutdownControllerOptions,
): (code: number) => Promise<void> {
  const { isVerifyMode, state } = options
  const exitProcess = options.exitProcess ?? ((code: number) => app.exit(code))
  const timeoutMs = resolveShutdownTimeoutMs(options.timeoutMs, isVerifyMode)

  const prepareShutdown = (): Promise<void> => {
    if (state.shutdownPreparation !== undefined) return state.shutdownPreparation
    state.quitting = true
    const { workspaceDisposed, hostIpcDisposed, streamStopped } =
      disposeSyncSessionResources(options)
    state.shutdownPreparation = waitForShutdownCleanup(
      [
        hostIpcDisposed,
        workspaceDisposed,
        streamStopped.then(() => {
          if (isVerifyMode) console.log('desktop-shell-verify-cleanup: streams')
        }),
        shutdownImportController(options.supervisor as MydshRuntimeSupervisor)
          .then(() => options.supervisor.shutdown())
          .catch((error: unknown) => {
            console.warn('停止 MyDSH 运行核心失败，将继续退出：', error)
          })
          .then(() => {
            if (isVerifyMode) console.log('desktop-shell-verify-cleanup: runtime')
          }),
      ],
      timeoutMs,
    )
    return state.shutdownPreparation
  }

  return async (code: number): Promise<void> => {
    state.exitCode = Math.max(state.exitCode, code)
    try {
      await prepareShutdown()
    } finally {
      exitProcess(state.exitCode)
    }
  }
}
