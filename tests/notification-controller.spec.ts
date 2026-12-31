/**
 * 系统原生通知控制器、后台会话阶段流与通知设置持久化回归测试：
 * - 验证 `installNotificationController` 校验 sender 与通知载荷、点击拉起窗口并回传导航目标；
 * - 验证验证模式（`isVerifyMode`）下自动静默不弹出原生通知，释放时关闭所有活跃通知并移除监听；
 * - 验证 `DesktopSettingsStore` 对通知字段的默认值、补丁校验、持久化与旧版 v7 向前兼容。
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_NOTIFICATION_CHANNELS } from '../src/shared/notifications.ts'

const mocked = vi.hoisted(() => {
  const instances: Array<{
    readonly options: Record<string, unknown>
    readonly show: ReturnType<typeof vi.fn>
    readonly close: ReturnType<typeof vi.fn>
    emit(event: string, ...args: unknown[]): boolean
  }> = []
  return {
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    instances,
    isSupported: vi.fn(() => true),
  }
})

vi.mock('electron', async () => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events')
  class MockNotification extends NodeEventEmitter {
    static isSupported = mocked.isSupported
    readonly options: Record<string, unknown>
    readonly show = vi.fn()
    readonly close = vi.fn(() => {
      this.emit('close')
    })

    constructor(options: Record<string, unknown>) {
      super()
      this.options = options
      mocked.instances.push(this)
    }
  }

  return {
    Notification: MockNotification,
    ipcMain: {
      handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
        mocked.handlers.set(channel, handler)
      },
      removeHandler: (channel: string) => {
        mocked.handlers.delete(channel)
      },
    },
  }
})

import { installNotificationController } from '../src/main/notifications/notification-controller.ts'
import type { MydshRuntimeSupervisor } from '../src/main/runtime/runtime-supervisor.ts'
import {
  DESKTOP_SETTINGS_VERSION,
  DesktopSettingsStore,
  DesktopSettingsValidationError,
} from '../src/main/settings/desktop-settings.ts'

const tempDirs: string[] = []

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mydsh-notif-test-'))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  mocked.handlers.clear()
  mocked.instances.length = 0
  mocked.isSupported.mockReturnValue(true)
})

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('主进程 installNotificationController 通知路由与清理路径', () => {
  it('校验通知载荷、派发系统通知、点击聚焦并回传目标，同时转发后台阶段流与释放清理', async () => {
    const sentFrames: Array<{ channel: string; payload: unknown }> = []
    const win = Object.assign(new EventEmitter(), {
      webContents: {
        id: 1,
        send: vi.fn((channel: string, payload: unknown) => {
          sentFrames.push({ channel, payload })
        }),
      },
      isDestroyed: () => false,
    }) as unknown as BrowserWindow

    let followSignal: AbortSignal | undefined
    const runtime = {
      subscribe: (listener: (state: { kind: string }) => void) => {
        listener({ kind: 'ready' })
        return () => undefined
      },
      call: vi.fn(async (endpoint: string) => {
        if (endpoint === 'mydshActivity/list') {
          return {
            ok: true,
            value: [{ sessionId: 'sess-1', phase: 'tool', toolName: 'bash', updatedAt: 1000 }],
          }
        }
        return { ok: false, error: { message: '未知接口' } }
      }),
      follow: vi.fn(
        async (
          _endpoint: string,
          _payload: unknown,
          signal: AbortSignal,
          onValue: (value: unknown) => Promise<void>,
        ) => {
          followSignal = signal
          await onValue({
            sessionId: 'sess-1',
            phase: 'thinking',
            detail: '思考中…',
            updatedAt: 2000,
          })
          await new Promise<void>(resolve => {
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
        },
      ),
    } as unknown as MydshRuntimeSupervisor

    const focusWindow = vi.fn()
    const assertSender = vi.fn()
    const controller = installNotificationController({
      window: win,
      runtime,
      focusWindow,
      assertSender,
    })

    const fakeEvent = {} as IpcMainInvokeEvent
    const showHandler = mocked.handlers.get(DESKTOP_NOTIFICATION_CHANNELS.show)!
    const listHandler = mocked.handlers.get(DESKTOP_NOTIFICATION_CHANNELS.activityList)!

    // 校验后台阶段列表与事件流转发。
    expect(await listHandler(fakeEvent)).toEqual([
      { sessionId: 'sess-1', phase: 'tool', toolName: 'bash', updatedAt: 1000 },
    ])
    expect(
      sentFrames.some(frame => frame.channel === DESKTOP_NOTIFICATION_CHANNELS.activityEvent),
    ).toBe(true)

    // 拒绝非法通知载荷。
    await expect(showHandler(fakeEvent, { id: '', title: '标题', body: '内容' })).rejects.toThrow(
      '不能为空',
    )
    await expect(
      showHandler(fakeEvent, {
        id: 'n1',
        title: '标题',
        body: '内容',
        target: { kind: 'bad', sessionId: 's1' },
      }),
    ).rejects.toThrow('定位目标无效')

    // 派发系统通知并在点击后拉起窗口并发送导航目标。
    const shown = await showHandler(fakeEvent, {
      id: 'approval:sess-1:k1',
      title: '待提权审批：bash',
      body: '重构任务 · 执行脚本',
      urgency: 'critical',
      target: { kind: 'session', sessionId: 'sess-1', projectId: 'proj-1' },
    })
    expect(shown).toEqual({ shown: true })
    expect(mocked.instances).toHaveLength(1)
    expect(mocked.instances[0]?.show).toHaveBeenCalledTimes(1)
    expect(mocked.instances[0]?.options.urgency).toBe('critical')

    mocked.instances[0]?.emit('click')
    expect(focusWindow).toHaveBeenCalledTimes(1)
    expect(sentFrames).toContainEqual({
      channel: DESKTOP_NOTIFICATION_CHANNELS.activated,
      payload: { kind: 'session', sessionId: 'sess-1', projectId: 'proj-1' },
    })

    // 释放控制器关闭活跃通知、中止阶段流并移除所有 IPC 处理器。
    controller.dispose()
    expect(mocked.instances[0]?.close).toHaveBeenCalledTimes(1)
    expect(followSignal?.aborted).toBe(true)
    expect(mocked.handlers.size).toBe(0)
  })

  it('在 verify 模式下自动静默不弹出原生系统通知', async () => {
    const win = Object.assign(new EventEmitter(), {
      webContents: { id: 1, send: vi.fn() },
      isDestroyed: () => false,
    }) as unknown as BrowserWindow
    const runtime = {
      subscribe: () => () => undefined,
      call: vi.fn(),
      follow: vi.fn(),
    } as unknown as MydshRuntimeSupervisor

    const controller = installNotificationController({
      window: win,
      runtime,
      isVerifyMode: true,
      focusWindow: vi.fn(),
      assertSender: vi.fn(),
    })
    const showHandler = mocked.handlers.get(DESKTOP_NOTIFICATION_CHANNELS.show)!
    const result = await showHandler({} as IpcMainInvokeEvent, {
      id: 'complete:1',
      title: '会话已完成回复',
      body: '测试会话',
    })
    expect(result).toEqual({ shown: false })
    expect(mocked.instances).toHaveLength(0)
    controller.dispose()
  })
})

describe('DesktopSettingsStore 通知开关与策略持久化', () => {
  it('默认开启双通道通知与后台系统通知，支持补丁更新与旧版 v7 文件无损兼容', () => {
    const dir = createTempDir()
    const store = new DesktopSettingsStore(dir)
    expect(store.read()).toMatchObject({
      notificationsEnabled: true,
      notifyOnApproval: true,
      notifyOnComplete: true,
      osNotificationMode: 'background',
      toastPosition: 'top-right',
    })

    const updated = store.update({
      notifyOnComplete: false,
      osNotificationMode: 'always',
      toastPosition: 'top-left',
    })
    expect(updated).toMatchObject({
      notificationsEnabled: true,
      notifyOnApproval: true,
      notifyOnComplete: false,
      osNotificationMode: 'always',
      toastPosition: 'top-left',
    })

    // 重新加载后保持持久化结果。
    const reloaded = new DesktopSettingsStore(dir)
    expect(reloaded.read()).toMatchObject({
      notifyOnComplete: false,
      osNotificationMode: 'always',
      toastPosition: 'top-left',
    })

    // 拒绝非法策略值。
    expect(() => reloaded.update({ osNotificationMode: 'invalid' })).toThrow(
      DesktopSettingsValidationError,
    )
    expect(() => reloaded.update({ toastPosition: 'bottom-right' })).toThrow(
      DesktopSettingsValidationError,
    )
    expect(() => reloaded.update({ notificationsEnabled: 'yes' })).toThrow(
      DesktopSettingsValidationError,
    )

    // 写入缺少新增通知字段的旧版 v7 文件，验证向前兼容且不告警。
    const legacyDir = createTempDir()
    writeFileSync(
      join(legacyDir, 'desktop-settings.json'),
      JSON.stringify({
        version: DESKTOP_SETTINGS_VERSION,
        themeMode: 'classic',
        colorScheme: 'system',
        fontFamily: 'system',
        fontSize: 14,
        editorFontSize: 13,
        editorLineHeight: 'standard',
        editorLigatures: false,
        islandGap: 12,
        accentColor: '#4d6bfe',
        canvasTransparency: 0.32,
        islandChromeTransparency: 0.18,
        islandContentTransparency: 0.1,
        contentScrimOpacity: 0.82,
        backgroundLayers: [],
      }),
      'utf8',
    )
    const legacyStore = new DesktopSettingsStore(legacyDir)
    const legacySnapshot = legacyStore.read()
    expect(legacySnapshot.warning).toBeUndefined()
    expect(legacySnapshot.notificationsEnabled).toBe(true)
    expect(legacySnapshot.osNotificationMode).toBe('background')
    expect(legacySnapshot.toastPosition).toBe('top-right')
  })
})
