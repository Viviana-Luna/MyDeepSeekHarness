/**
 * 跨引擎会话 ID 引用与「在新会话中继续」主进程 IPC 控制器：运行在 Electron 主进程。
 * 校验受信任本地 renderer 发送方与参数边界，转发候选查询、会话只读快照与交接提示词装配请求至后台 Runtime。
 */
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  DESKTOP_SESSION_HANDOFF_CHANNELS,
  parseDesktopHandoffBuildRequest,
  parseDesktopSessionReadOptions,
  parseUnifiedSessionRef,
} from '../../shared/session-handoff.ts'
import type { MydshRuntimeSupervisor } from '../runtime/runtime-supervisor.ts'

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

/** 安装会话 ID 引用与交接主进程 IPC 处理器并返回清理句柄。 */
export function installSessionHandoffController(options: {
  readonly window: BrowserWindow
  readonly runtime: MydshRuntimeSupervisor
  assertSender(event: IpcMainInvokeEvent): void
}): { dispose(): void } {
  const { window: win, runtime, assertSender } = options
  let disposed = false

  ipcMain.handle(
    DESKTOP_SESSION_HANDOFF_CHANNELS.listCandidates,
    async (event, rawQuery?: unknown, rawExcludeRefId?: unknown, rawCurrentCwd?: unknown) => {
      assertSender(event)
      if (disposed) return []
      const query = typeof rawQuery === 'string' ? rawQuery.slice(0, 256) : ''
      const excludeRefId =
        typeof rawExcludeRefId === 'string' && rawExcludeRefId.trim() !== ''
          ? rawExcludeRefId.trim().slice(0, 512)
          : null
      const currentCwd =
        typeof rawCurrentCwd === 'string' && rawCurrentCwd.trim() !== ''
          ? rawCurrentCwd.trim().slice(0, 1024)
          : null
      return callRuntime(
        runtime,
        'mydshSessionHandoff/listCandidates',
        { query, excludeRefId, currentCwd },
        '检索引用会话列表失败',
      )
    },
  )

  ipcMain.handle(
    DESKTOP_SESSION_HANDOFF_CHANNELS.readSnapshot,
    async (event, rawRefId: unknown, rawOptions?: unknown) => {
      assertSender(event)
      if (disposed) throw new Error('会话引用服务已关闭')
      const refId = typeof rawRefId === 'string' ? rawRefId.trim() : ''
      if (!parseUnifiedSessionRef(refId)) throw new Error('目标会话标识无效')
      const readOptions = parseDesktopSessionReadOptions(rawOptions)
      return callRuntime(
        runtime,
        'mydshSessionHandoff/readSnapshot',
        { refId, options: readOptions },
        '读取目标会话快照失败',
      )
    },
  )

  ipcMain.handle(
    DESKTOP_SESSION_HANDOFF_CHANNELS.buildHandoff,
    async (event, rawRequest: unknown) => {
      assertSender(event)
      if (disposed) throw new Error('会话交接服务已关闭')
      const request = parseDesktopHandoffBuildRequest(rawRequest)
      return callRuntime(
        runtime,
        'mydshSessionHandoff/buildHandoffPrompt',
        { request },
        '构造会话交接上下文失败',
      )
    },
  )

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    win.removeListener('closed', dispose)
    ipcMain.removeHandler(DESKTOP_SESSION_HANDOFF_CHANNELS.listCandidates)
    ipcMain.removeHandler(DESKTOP_SESSION_HANDOFF_CHANNELS.readSnapshot)
    ipcMain.removeHandler(DESKTOP_SESSION_HANDOFF_CHANNELS.buildHandoff)
  }

  win.once('closed', dispose)
  return { dispose }
}
