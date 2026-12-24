/**
 * 主进程多 Agent 编排 IPC 控制器：校验渲染进程来源，转发设置读写、子代理运行态查询与手动中止，
 * 并将后台编排实时事件流桥接推送至主窗口，退出或窗口关闭时自动释放全部处理器与订阅流。
 */
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { DESKTOP_ORCHESTRATION_CHANNELS } from '../../shared/multi-agent.ts'
import type { MydshRuntimeSupervisor } from '../runtime/runtime-supervisor.ts'

/** 安装主进程编排控制器的依赖选项。 */
export interface OrchestrationControllerOptions {
  readonly window: BrowserWindow
  readonly runtime: MydshRuntimeSupervisor
  readonly assertSender: (event: IpcMainInvokeEvent) => void
}

/** 已安装的编排控制器句柄。 */
export interface OrchestrationController {
  dispose(): void
}

function readOptionalSessionId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.length > 512 || value.includes('\0')) {
    throw new Error('父会话标识无效')
  }
  return value
}

/** 安装跨引擎多 Agent 编排私有 IPC 通道与实时事件流转发。 */
export function installOrchestrationController(
  options: OrchestrationControllerOptions,
): OrchestrationController {
  const { window, runtime, assertSender } = options
  const contents = window.webContents
  let streamAbort: AbortController | null = null
  let disposed = false

  const stopStream = () => {
    streamAbort?.abort()
    streamAbort = null
  }

  const startStream = () => {
    if (disposed || streamAbort !== null || runtime.getState().kind !== 'ready') return
    const abort = new AbortController()
    streamAbort = abort
    void runtime
      .follow('mydshOrchestration/events', { args: {} }, abort.signal, event => {
        if (!disposed && !window.isDestroyed()) {
          contents.send(DESKTOP_ORCHESTRATION_CHANNELS.event, event)
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (streamAbort === abort) streamAbort = null
      })
  }

  const unsubscribeRuntime = runtime.subscribe(state => {
    if (state.kind === 'ready') startStream()
    else stopStream()
  })
  if (runtime.getState().kind === 'ready') startStream()

  ipcMain.handle(DESKTOP_ORCHESTRATION_CHANNELS.readSettings, async event => {
    assertSender(event)
    return runtime.call('mydshOrchestration/readSettings', { args: {} })
  })
  ipcMain.handle(DESKTOP_ORCHESTRATION_CHANNELS.updateSettings, async (event, patch: unknown) => {
    assertSender(event)
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
      throw new Error('编排配置更新参数无效')
    }
    return runtime.call('mydshOrchestration/updateSettings', { args: { patch } })
  })
  ipcMain.handle(
    DESKTOP_ORCHESTRATION_CHANNELS.listRuns,
    async (event, parentSessionId?: unknown) => {
      assertSender(event)
      const parsed = readOptionalSessionId(parentSessionId)
      return runtime.call('mydshOrchestration/listRuns', {
        args: parsed === undefined ? {} : { parentSessionId: parsed },
      })
    },
  )
  ipcMain.handle(DESKTOP_ORCHESTRATION_CHANNELS.cancelRun, async (event, runId: unknown) => {
    assertSender(event)
    if (typeof runId !== 'string' || runId.trim() === '' || runId.length > 256) {
      throw new Error('子代理运行标识无效')
    }
    return runtime.call('mydshOrchestration/cancelRun', { args: { runId: runId.trim() } })
  })

  const dispose = () => {
    if (disposed) return
    disposed = true
    unsubscribeRuntime()
    stopStream()
    ipcMain.removeHandler(DESKTOP_ORCHESTRATION_CHANNELS.readSettings)
    ipcMain.removeHandler(DESKTOP_ORCHESTRATION_CHANNELS.updateSettings)
    ipcMain.removeHandler(DESKTOP_ORCHESTRATION_CHANNELS.listRuns)
    ipcMain.removeHandler(DESKTOP_ORCHESTRATION_CHANNELS.cancelRun)
  }
  window.once('closed', dispose)
  return { dispose }
}
