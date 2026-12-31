/**
 * 主进程项目变更事件转发控制器。
 * 运行在 Electron 主进程；订阅后台 Runtime 的 `mydshWorkspace/events` 流，
 * 将项目 Git 变更通知转发至受信任主窗口 renderer，并在窗口关闭或应用退出时中止订阅。
 */

import type { BrowserWindow } from 'electron'
import { DESKTOP_PROJECT_EVENT_CHANNEL } from '../../shared/project-events.ts'
import type { MydshRuntimeSupervisor } from './runtime-supervisor.ts'

/** 安装项目变更事件转发控制器所需的窗口与运行时依赖。 */
export interface ProjectEventsControllerOptions {
  readonly window: BrowserWindow
  readonly runtime: MydshRuntimeSupervisor
}

/** 已安装的项目事件转发控制器句柄。 */
export interface ProjectEventsController {
  dispose(): void
}

/**
 * 安装项目事件转发订阅；Runtime 重启重新进入 `ready` 时自动重建事件流。
 * 调用方应在窗口或应用退出时调用 `dispose()` 以释放订阅与后台流。
 */
export function installProjectEventsController(
  options: ProjectEventsControllerOptions,
): ProjectEventsController {
  const { window: win, runtime } = options
  // 保存初始 webContents 引用，避免窗口销毁触发 closed 时访问已失效的 getter。
  const contents = win.webContents
  let isDisposed = false
  let activeStream: AbortController | undefined

  const stopActiveStream = (): void => {
    activeStream?.abort()
    activeStream = undefined
  }

  const startEventStream = (): void => {
    const controller = new AbortController()
    activeStream = controller
    void runtime
      .follow('mydshWorkspace/events', { args: {} }, controller.signal, value => {
        if (!isDisposed && !win.isDestroyed() && !contents.isDestroyed()) {
          contents.send(DESKTOP_PROJECT_EVENT_CHANNEL, value)
        }
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          console.warn('项目事件流已断开：', error)
        }
      })
  }

  const unsubscribe = runtime.subscribe(state => {
    stopActiveStream()
    if (state.kind === 'ready' && !isDisposed) {
      startEventStream()
    }
  })

  const dispose = (): void => {
    if (isDisposed) return
    isDisposed = true
    unsubscribe()
    stopActiveStream()
    win.removeListener('closed', dispose)
  }

  win.once('closed', dispose)
  return { dispose }
}
