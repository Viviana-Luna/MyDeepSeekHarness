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

async function callRuntime<T>(
  runtime: MydshRuntimeSupervisor,
  endpoint: string,
  args: Record<string, unknown>,
  fallbackError: string,
): Promise<T> {
  const result = (await runtime.call(endpoint, { args })) as {
    ok: boolean
    value?: T
    error?: { message?: string }
  }
  if (!result.ok) throw new Error(result.error?.message ?? fallbackError)
  return result.value as T
}

function readOptionalSessionId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.length > 512 || value.includes('\0')) {
    throw new Error('父会话标识无效')
  }
  return value
}

function requireSessionId(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.length > 512 ||
    value.includes('\0')
  ) {
    throw new Error(`${label}无效`)
  }
  return value.trim()
}

function registerNativeSubagentHandlers(
  runtime: MydshRuntimeSupervisor,
  assertSender: (event: IpcMainInvokeEvent) => void,
): void {
  ipcMain.handle(
    DESKTOP_ORCHESTRATION_CHANNELS.listNativeSubagents,
    async (event, parentSessionId: unknown) => {
      assertSender(event)
      const parent = requireSessionId(parentSessionId, '父会话标识')
      return callRuntime(
        runtime,
        'mydshOrchestration/listNativeSubagents',
        { parentSessionId: parent },
        '读取原生子代理列表失败',
      )
    },
  )
  ipcMain.handle(
    DESKTOP_ORCHESTRATION_CHANNELS.readNativeSubagent,
    async (event, parentSessionId: unknown, childSessionId: unknown) => {
      assertSender(event)
      const parent = requireSessionId(parentSessionId, '父会话标识')
      const child = requireSessionId(childSessionId, '子代理会话标识')
      return callRuntime(
        runtime,
        'mydshOrchestration/readNativeSubagent',
        { parentSessionId: parent, childSessionId: child },
        '读取原生子代理详情失败',
      )
    },
  )
  ipcMain.handle(
    DESKTOP_ORCHESTRATION_CHANNELS.interruptNativeSubagent,
    async (event, parentSessionId: unknown, childSessionId: unknown) => {
      assertSender(event)
      const parent = requireSessionId(parentSessionId, '父会话标识')
      const child = requireSessionId(childSessionId, '子代理会话标识')
      return callRuntime(
        runtime,
        'mydshOrchestration/interruptNativeSubagent',
        { parentSessionId: parent, childSessionId: child },
        '中止原生子代理失败',
      )
    },
  )
}

function registerOrchestrationHandlers(
  runtime: MydshRuntimeSupervisor,
  assertSender: (event: IpcMainInvokeEvent) => void,
): void {
  ipcMain.handle(DESKTOP_ORCHESTRATION_CHANNELS.readSettings, async event => {
    assertSender(event)
    return callRuntime(runtime, 'mydshOrchestration/readSettings', {}, '读取多 Agent 编排配置失败')
  })
  ipcMain.handle(DESKTOP_ORCHESTRATION_CHANNELS.updateSettings, async (event, patch: unknown) => {
    assertSender(event)
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
      throw new Error('编排配置更新参数无效')
    }
    return callRuntime(
      runtime,
      'mydshOrchestration/updateSettings',
      { patch },
      '保存多 Agent 编排配置失败',
    )
  })
  ipcMain.handle(
    DESKTOP_ORCHESTRATION_CHANNELS.listRuns,
    async (event, parentSessionId?: unknown) => {
      assertSender(event)
      const parsed = readOptionalSessionId(parentSessionId)
      return callRuntime(
        runtime,
        'mydshOrchestration/listRuns',
        parsed === undefined ? {} : { parentSessionId: parsed },
        '读取子代理运行列表失败',
      )
    },
  )
  ipcMain.handle(DESKTOP_ORCHESTRATION_CHANNELS.cancelRun, async (event, runId: unknown) => {
    assertSender(event)
    if (typeof runId !== 'string' || runId.trim() === '' || runId.length > 256) {
      throw new Error('子代理运行标识无效')
    }
    return callRuntime(
      runtime,
      'mydshOrchestration/cancelRun',
      { runId: runId.trim() },
      '中止子代理任务失败',
    )
  })
  registerNativeSubagentHandlers(runtime, assertSender)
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
  registerOrchestrationHandlers(runtime, assertSender)

  const dispose = () => {
    if (disposed) return
    disposed = true
    unsubscribeRuntime()
    stopStream()
    ipcMain.removeHandler(DESKTOP_ORCHESTRATION_CHANNELS.readSettings)
    ipcMain.removeHandler(DESKTOP_ORCHESTRATION_CHANNELS.updateSettings)
    ipcMain.removeHandler(DESKTOP_ORCHESTRATION_CHANNELS.listRuns)
    ipcMain.removeHandler(DESKTOP_ORCHESTRATION_CHANNELS.cancelRun)
    ipcMain.removeHandler(DESKTOP_ORCHESTRATION_CHANNELS.listNativeSubagents)
    ipcMain.removeHandler(DESKTOP_ORCHESTRATION_CHANNELS.readNativeSubagent)
    ipcMain.removeHandler(DESKTOP_ORCHESTRATION_CHANNELS.interruptNativeSubagent)
  }
  window.once('closed', dispose)
  return { dispose }
}
