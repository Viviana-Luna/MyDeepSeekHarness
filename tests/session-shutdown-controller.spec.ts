/**
 * 主进程退出清理控制器单元测试：验证同步释放抛错、异步清理拒绝或挂起超时时，
 * 托盘与剩余子系统仍被完整释放并最终保证调用 `exitProcess()`，不留下僵尸托盘进程。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { exit: vi.fn() },
}))

import {
  createShutdownController,
  type ShutdownControllerOptions,
  type ShutdownSessionState,
} from '../src/main/workspace/session-shutdown-controller.ts'

function createState(): ShutdownSessionState {
  return {
    quitting: false,
    exitCode: 0,
    unsubscribeHostState: vi.fn(),
    verifyDeadlineTimer: undefined,
    shutdownPreparation: undefined,
  }
}

function createFixture(overrides?: Partial<ShutdownControllerOptions>) {
  const state = createState()
  const exitProcess = vi.fn()
  const appTray = { dispose: vi.fn() }
  const holdToQuit = { dispose: vi.fn() }
  const menu = { dispose: vi.fn() }
  const updateController = { dispose: vi.fn() }
  const navigationGuards = { disposeWatcher: vi.fn() }
  const devDesktopGuard = { dispose: vi.fn() }
  const workspaceControllers = { dispose: vi.fn(async () => undefined) }
  const projectController = { dispose: vi.fn() }
  const closeGuard = { dispose: vi.fn() }
  const hostIpc = { dispose: vi.fn(async () => undefined) }
  const liveStreams = { stop: vi.fn(async () => undefined) }
  const supervisor = { shutdown: vi.fn(async () => undefined) }
  const options: ShutdownControllerOptions = {
    isVerifyMode: false,
    state,
    supervisor,
    menu,
    holdToQuit,
    updateController,
    navigationGuards,
    devDesktopGuard,
    workspaceControllers,
    projectController,
    appTray,
    closeGuard,
    hostIpc,
    liveStreams,
    exitProcess,
    ...overrides,
  }
  return {
    options,
    state,
    exitProcess,
    appTray,
    holdToQuit,
    closeGuard,
    supervisor,
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('createShutdownController', () => {
  it('单个同步释放抛错或异步清理拒绝时仍完成托盘清理并调用 exitProcess', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fixture = createFixture({
      menu: {
        dispose: () => {
          throw new Error('菜单释放失败')
        },
      },
      hostIpc: {
        dispose: async () => {
          throw new Error('IPC 释放失败')
        },
      },
      liveStreams: {
        stop: async () => {
          throw new Error('实时流停止失败')
        },
      },
    })
    const shutdown = createShutdownController(fixture.options)

    await shutdown(0)

    expect(fixture.state.quitting).toBe(true)
    expect(fixture.appTray.dispose).toHaveBeenCalledTimes(1)
    expect(fixture.holdToQuit.dispose).toHaveBeenCalledTimes(1)
    expect(fixture.closeGuard.dispose).toHaveBeenCalledTimes(1)
    expect(fixture.supervisor.shutdown).toHaveBeenCalledTimes(1)
    expect(fixture.exitProcess).toHaveBeenCalledWith(0)
  })

  it('非验收模式下若后台清理任务挂起超过宽限时间，仍自动结束进程避免卡死残留', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const fixture = createFixture({
      timeoutMs: 2_000,
      liveStreams: {
        stop: () => new Promise<void>(() => undefined),
      },
    })
    const shutdown = createShutdownController(fixture.options)

    const running = shutdown(0)
    await vi.advanceTimersByTimeAsync(2_000)
    await running

    expect(fixture.appTray.dispose).toHaveBeenCalledTimes(1)
    expect(fixture.exitProcess).toHaveBeenCalledWith(0)
  })
})
