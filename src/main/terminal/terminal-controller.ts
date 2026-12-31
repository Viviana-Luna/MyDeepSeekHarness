/**
 * 桌面终端 IPC 转发控制器：运行在 Electron 主进程，校验发送窗口并把终端生命周期操作桥接到后台 Runtime。
 * PTY 进程、输出缓冲与回收由后台 Runtime 拥有；本模块拥有主进程 IPC 处理器、Runtime 状态订阅及事件跟踪流，
 * 在窗口关闭或调用 `dispose()` 时统一中止并卸载。
 */

import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { ProjectTaskLaunch } from '../../shared/project-tasks.ts'
import {
  DESKTOP_TERMINAL_CHANNELS,
  type DesktopTerminalCreateRequest,
} from '../../shared/terminal.ts'
import { isRecord } from '../../shared/validation.ts'
import type { MydshRuntimeSupervisor } from '../runtime/runtime-supervisor.ts'

type TerminalRpcMethod = 'create' | 'ready' | 'write' | 'resize' | 'close'
type ClipboardAction = 'copy' | 'paste'

interface TerminalRpcEnvelope {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly message?: string }
}

/** 安装终端 IPC 桥接控制器所需的宿主窗口与 Runtime 依赖。 */
export interface TerminalControllerOptions {
  readonly window: BrowserWindow
  readonly runtime: MydshRuntimeSupervisor
  assertSender(event: IpcMainInvokeEvent): void
  resolveTaskLaunch(projectId: unknown, taskId: unknown): Promise<ProjectTaskLaunch>
}

/** 终端 IPC 控制器的生命周期释放句柄。 */
export interface TerminalController {
  dispose(): void
}

const MANAGED_TERMINAL_CHANNELS = [
  DESKTOP_TERMINAL_CHANNELS.create,
  DESKTOP_TERMINAL_CHANNELS.ready,
  DESKTOP_TERMINAL_CHANNELS.write,
  DESKTOP_TERMINAL_CHANNELS.resize,
  DESKTOP_TERMINAL_CHANNELS.close,
  DESKTOP_TERMINAL_CHANNELS.clipboard,
] as const

async function invokeTerminalRpc(
  runtime: MydshRuntimeSupervisor,
  method: TerminalRpcMethod,
  args: Record<string, unknown>,
): Promise<unknown> {
  const response = (await runtime.call(`mydshTerminal/${method}`, { args })) as TerminalRpcEnvelope
  if (!response.ok) throw new Error(response.error?.message ?? '终端操作失败')
  return response.value
}

function isClipboardAction(value: unknown): value is ClipboardAction {
  return value === 'copy' || value === 'paste'
}

function createTerminalEventBridge(
  win: BrowserWindow,
  runtime: MydshRuntimeSupervisor,
): { dispose(): void } {
  let closed = false
  let activeStream: AbortController | undefined

  const stopStream = (): void => {
    activeStream?.abort()
    activeStream = undefined
  }

  const startStream = (): void => {
    const controller = new AbortController()
    activeStream = controller
    void runtime
      .follow('mydshTerminal/events', { args: {} }, controller.signal, async payload => {
        if (closed || win.isDestroyed()) return
        win.webContents.send(DESKTOP_TERMINAL_CHANNELS.event, payload)
      })
      .catch(error => {
        if (!controller.signal.aborted) console.warn('终端事件流已断开：', error)
      })
  }

  const unsubscribe = runtime.subscribe(state => {
    stopStream()
    if (state.kind === 'ready' && !closed) startStream()
  })

  return {
    dispose() {
      if (closed) return
      closed = true
      unsubscribe()
      stopStream()
    },
  }
}

function registerTerminalHandlers(
  options: TerminalControllerOptions,
  isDisposed: () => boolean,
): void {
  const { window: win, runtime, assertSender, resolveTaskLaunch } = options

  const ensureActive = (event: IpcMainInvokeEvent): void => {
    assertSender(event)
    if (isDisposed()) throw new Error('终端窗口已关闭')
  }

  ipcMain.handle(
    DESKTOP_TERMINAL_CHANNELS.create,
    async (event, input: DesktopTerminalCreateRequest) => {
      assertSender(event)
      if (!isRecord(input)) throw new Error('终端创建参数无效')
      const task =
        input.taskId === undefined ? null : await resolveTaskLaunch(input.projectId, input.taskId)
      // 解析项目任务期间页面可能发生导航或窗口已关闭，需在转发 Runtime 前再次复核发送方与存活态。
      ensureActive(event)
      return invokeTerminalRpc(runtime, 'create', {
        ownerId: event.sender.id,
        request: input,
        task,
      })
    },
  )

  ipcMain.handle(DESKTOP_TERMINAL_CHANNELS.ready, (event, id: unknown) => {
    ensureActive(event)
    return invokeTerminalRpc(runtime, 'ready', { ownerId: event.sender.id, id })
  })

  ipcMain.handle(DESKTOP_TERMINAL_CHANNELS.write, (event, id: unknown, input: unknown) => {
    ensureActive(event)
    return invokeTerminalRpc(runtime, 'write', { ownerId: event.sender.id, id, input })
  })

  ipcMain.handle(
    DESKTOP_TERMINAL_CHANNELS.resize,
    (event, id: unknown, columns: unknown, rows: unknown) => {
      ensureActive(event)
      return invokeTerminalRpc(runtime, 'resize', { ownerId: event.sender.id, id, columns, rows })
    },
  )

  ipcMain.handle(DESKTOP_TERMINAL_CHANNELS.close, (event, id: unknown) => {
    ensureActive(event)
    return invokeTerminalRpc(runtime, 'close', { ownerId: event.sender.id, id })
  })

  ipcMain.handle(DESKTOP_TERMINAL_CHANNELS.clipboard, (event, action: unknown) => {
    assertSender(event)
    if (isDisposed() || win.isDestroyed()) throw new Error('终端窗口已关闭')
    if (!isClipboardAction(action)) throw new Error('终端剪贴板操作无效')
    // 复用 Chromium 原生编辑命令触发 copy/paste 事件，让 xterm 自主处理选区与括号粘贴，
    // 不读取系统剪贴板也不放开页面级异步剪贴板权限。
    event.sender[action]()
  })
}

/**
 * 为指定窗口安装桌面终端 IPC 通道与 Runtime 事件流转发，并在窗口关闭或调用 `dispose()` 时释放全部资源。
 */
export function installTerminalController(options: TerminalControllerOptions): TerminalController {
  const { window: win, runtime } = options
  let disposed = false
  const eventBridge = createTerminalEventBridge(win, runtime)

  registerTerminalHandlers(options, () => disposed)

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    eventBridge.dispose()
    win.removeListener('closed', dispose)
    for (const channel of MANAGED_TERMINAL_CHANNELS) ipcMain.removeHandler(channel)
  }

  win.once('closed', dispose)
  return { dispose }
}
