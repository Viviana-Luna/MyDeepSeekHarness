/**
 * 系统原生通知与后台原生会话实时阶段转发控制器：运行在 Electron 主进程。
 * 校验受信任本地 renderer 发送方和通知字段边界，通过 Electron `Notification` 派发系统通知，
 * 并在用户点击通知时拉起主窗口并通知 renderer 精准切换到目标项目与会话。
 */
import { ipcMain, Notification, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  DESKTOP_NOTIFICATION_CHANNELS,
  parseDesktopNotificationRequest,
  type DesktopNotificationRequest,
} from '../../shared/notifications.ts'
import type { MydshRuntimeSupervisor } from '../runtime/runtime-supervisor.ts'

const MAX_ACTIVE_NOTIFICATIONS = 16

function dispatchNativeNotification(options: {
  readonly request: DesktopNotificationRequest
  readonly activeNotifications: Map<string, Notification>
  readonly win: BrowserWindow
  readonly isDisposed: () => boolean
  readonly focusWindow: () => void
}): { readonly shown: boolean } {
  const { request, activeNotifications, win, isDisposed, focusWindow } = options
  const existing = activeNotifications.get(request.id)
  if (existing !== undefined) {
    existing.close()
    activeNotifications.delete(request.id)
  }
  if (activeNotifications.size >= MAX_ACTIVE_NOTIFICATIONS) {
    const oldestKey = activeNotifications.keys().next().value
    if (oldestKey !== undefined) {
      activeNotifications.get(oldestKey)?.close()
      activeNotifications.delete(oldestKey)
    }
  }
  const notification = new Notification({
    title: request.title,
    body: request.body,
    urgency: request.urgency === 'critical' ? 'critical' : 'normal',
  })
  activeNotifications.set(request.id, notification)
  notification.once('close', () => {
    if (activeNotifications.get(request.id) === notification) {
      activeNotifications.delete(request.id)
    }
  })
  notification.once('click', () => {
    if (isDisposed() || win.isDestroyed()) return
    focusWindow()
    if (request.target !== undefined) {
      win.webContents.send(DESKTOP_NOTIFICATION_CHANNELS.activated, request.target)
    }
  })
  notification.show()
  return { shown: true }
}

/** 安装系统通知与后台会话阶段流控制器并返回清理句柄。 */
export function installNotificationController(options: {
  readonly window: BrowserWindow
  readonly runtime: MydshRuntimeSupervisor
  readonly isVerifyMode?: boolean
  readonly focusWindow: () => void
  assertSender(event: IpcMainInvokeEvent): void
}): { dispose(): void } {
  const { window: win, runtime, isVerifyMode = false, focusWindow, assertSender } = options
  let disposed = false
  let stream: AbortController | undefined
  const activeNotifications = new Map<string, Notification>()

  const unsubscribe = runtime.subscribe(state => {
    stream?.abort()
    stream = undefined
    if (state.kind !== 'ready' || disposed) return
    const controller = new AbortController()
    stream = controller
    void runtime
      .follow('mydshActivity/events', { args: {} }, controller.signal, async value => {
        if (!disposed && !win.isDestroyed()) {
          win.webContents.send(DESKTOP_NOTIFICATION_CHANNELS.activityEvent, value)
        }
      })
      .catch(error => {
        if (!controller.signal.aborted) console.warn('后台会话阶段流已断开：', error)
      })
  })

  ipcMain.handle(DESKTOP_NOTIFICATION_CHANNELS.show, async (event, rawRequest: unknown) => {
    assertSender(event)
    if (disposed || win.isDestroyed()) return { shown: false }
    const request = parseDesktopNotificationRequest(rawRequest)
    if (isVerifyMode || !Notification.isSupported()) return { shown: false }
    return dispatchNativeNotification({
      request,
      activeNotifications,
      win,
      isDisposed: () => disposed,
      focusWindow,
    })
  })

  ipcMain.handle(DESKTOP_NOTIFICATION_CHANNELS.activityList, async event => {
    assertSender(event)
    if (disposed) return []
    const result = (await runtime.call('mydshActivity/list', { args: {} })) as {
      ok: boolean
      value?: unknown
      error?: { message: string }
    }
    if (!result.ok) throw new Error(result.error?.message ?? '获取会话实时阶段失败')
    return result.value
  })

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    unsubscribe()
    stream?.abort()
    for (const notification of activeNotifications.values()) {
      notification.close()
    }
    activeNotifications.clear()
    win.removeListener('closed', dispose)
    ipcMain.removeHandler(DESKTOP_NOTIFICATION_CHANNELS.show)
    ipcMain.removeHandler(DESKTOP_NOTIFICATION_CHANNELS.activityList)
  }

  win.once('closed', dispose)
  return { dispose }
}
