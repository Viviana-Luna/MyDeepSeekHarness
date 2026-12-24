/**
 * 后台与命令任务观测主进程 IPC 控制器：
 * 校验受信任本地 renderer 发送方与参数边界，仅暴露任务列表、非消费式输出读取、
 * 受控终止及任务事件流转发；关闭窗口时释放订阅但绝不终止后台任务进程。
 */
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { DESKTOP_JOBS_CHANNELS } from '../../shared/command-jobs.ts'
import type { MydshRuntimeSupervisor } from '../runtime/runtime-supervisor.ts'

function requireJobId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 160) {
    throw new Error('命令任务标识无效')
  }
  return value.trim()
}

/** 安装窗口级命令任务观测 IPC 控制器并返回清理句柄。 */
export function installJobsController(options: {
  readonly window: BrowserWindow
  readonly runtime: MydshRuntimeSupervisor
  assertSender(event: IpcMainInvokeEvent): void
}): { dispose(): void } {
  const { window: win, runtime, assertSender } = options
  let disposed = false
  let stream: AbortController | undefined

  const call = async (method: string, args: Record<string, unknown>): Promise<unknown> => {
    const result = (await runtime.call(`mydshJobs/${method}`, { args })) as {
      ok: boolean
      value?: unknown
      error?: { message: string }
    }
    if (!result.ok) throw new Error(result.error?.message ?? '命令任务操作失败')
    return result.value
  }

  const unsubscribe = runtime.subscribe(state => {
    stream?.abort()
    stream = undefined
    if (state.kind !== 'ready' || disposed) return
    const controller = new AbortController()
    stream = controller
    void runtime
      .follow('mydshJobs/events', { args: {} }, controller.signal, async value => {
        if (!disposed && !win.isDestroyed()) {
          win.webContents.send(DESKTOP_JOBS_CHANNELS.event, value)
        }
      })
      .catch(error => {
        if (!controller.signal.aborted) console.warn('命令任务事件流已断开：', error)
      })
  })

  ipcMain.handle(DESKTOP_JOBS_CHANNELS.list, async event => {
    assertSender(event)
    if (disposed) throw new Error('窗口已关闭')
    return call('list', {})
  })

  ipcMain.handle(DESKTOP_JOBS_CHANNELS.readAt, async (event, id: unknown, from: unknown) => {
    assertSender(event)
    if (disposed) throw new Error('窗口已关闭')
    const jobId = requireJobId(id)
    if (!Number.isSafeInteger(from) || Number(from) < 0) {
      throw new Error('任务输出读取偏移必须为非负整数')
    }
    return call('readAt', { id: jobId, from: Number(from) })
  })

  ipcMain.handle(DESKTOP_JOBS_CHANNELS.kill, async (event, id: unknown, reason?: unknown) => {
    assertSender(event)
    if (disposed) throw new Error('窗口已关闭')
    const jobId = requireJobId(id)
    const cleanReason =
      typeof reason === 'string' && reason.trim() !== '' ? reason.trim().slice(0, 200) : null
    return call('kill', { id: jobId, reason: cleanReason })
  })

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    unsubscribe()
    stream?.abort()
    win.removeListener('closed', dispose)
    ipcMain.removeHandler(DESKTOP_JOBS_CHANNELS.list)
    ipcMain.removeHandler(DESKTOP_JOBS_CHANNELS.readAt)
    ipcMain.removeHandler(DESKTOP_JOBS_CHANNELS.kill)
  }

  win.once('closed', dispose)
  return { dispose }
}
