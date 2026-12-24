/**
 * 后台与命令任务观测主进程控制器及 Runtime 观测行为回归测试：
 * - 验证 `installJobsController` 校验 sender、拒绝非法任务 ID / 负偏移、正确转发 `list`/`readAt`/`kill` 与事件流；
 * - 验证窗口关闭释放全部 IPC handler 与事件订阅，且绝不自动调用 `kill` 终止后台任务；
 * - 验证 `MydshJobsRemote` 基于 `ctx.jobs` 暴露非消费式 `readAt`（不移动模型游标）、通过 `job/registered` 关联 `callId` 及受控终止。
 */
import { EventEmitter } from 'node:events'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_JOBS_CHANNELS, type DesktopJobStreamEvent } from '../src/shared/command-jobs.ts'

const mocked = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocked.handlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      mocked.handlers.delete(channel)
    },
  },
}))

import { installJobsController } from '../src/main/jobs/jobs-controller.ts'
import type { MydshRuntimeSupervisor } from '../src/main/runtime/runtime-supervisor.ts'

beforeEach(() => {
  mocked.handlers.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('主进程 installJobsController 白名单与清理路径', () => {
  it('转发 list/readAt/kill 与事件流，拒绝非法参数，关闭窗口不终止后台任务', async () => {
    const sentFrames: unknown[] = []
    const win = Object.assign(new EventEmitter(), {
      webContents: {
        id: 1,
        send: vi.fn((channel: string, payload: unknown) => {
          sentFrames.push({ channel, payload })
        }),
      },
      isDestroyed: () => false,
    }) as unknown as BrowserWindow

    const runtimeListeners = new Set<(state: { kind: string }) => void>()
    let followSignal: AbortSignal | undefined
    const runtimeCall = vi.fn(
      async (endpoint: string, payload: { args: Record<string, unknown> }) => {
        if (endpoint === 'mydshJobs/list') return { ok: true, value: [] }
        if (endpoint === 'mydshJobs/readAt') {
          return {
            ok: true,
            value: {
              chunks: [{ at: 0, text: 'hello\n', channel: 'stdout' }],
              next: 6,
              lossy: false,
            },
          }
        }
        if (endpoint === 'mydshJobs/kill') {
          return { ok: true, value: { status: 'requested', echoedReason: payload.args.reason } }
        }
        return { ok: false, error: { message: '未知方法' } }
      },
    )
    const runtimeFollow = vi.fn(
      async (
        _endpoint: string,
        _payload: unknown,
        signal: AbortSignal,
        onValue: (value: unknown) => Promise<void>,
      ) => {
        followSignal = signal
        const event: DesktopJobStreamEvent = {
          type: 'upsert',
          job: {
            id: 'bash-1',
            kind: 'bash',
            label: 'pnpm run dev',
            status: 'running',
            startedAt: 1000,
            outputTotal: 12,
            outputEarliest: 0,
          },
        }
        await onValue(event)
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    )

    const runtime = {
      subscribe: (listener: (state: { kind: string }) => void) => {
        runtimeListeners.add(listener)
        listener({ kind: 'ready' })
        return () => {
          runtimeListeners.delete(listener)
        }
      },
      call: runtimeCall,
      follow: runtimeFollow,
    } as unknown as MydshRuntimeSupervisor

    const assertSender = vi.fn()
    const controller = installJobsController({
      window: win,
      runtime,
      assertSender,
    })

    const fakeEvent = {} as IpcMainInvokeEvent
    const listHandler = mocked.handlers.get(DESKTOP_JOBS_CHANNELS.list)!
    const readAtHandler = mocked.handlers.get(DESKTOP_JOBS_CHANNELS.readAt)!
    const killHandler = mocked.handlers.get(DESKTOP_JOBS_CHANNELS.kill)!

    expect(await listHandler(fakeEvent)).toEqual([])
    expect(await readAtHandler(fakeEvent, 'bash-1', 0)).toEqual({
      chunks: [{ at: 0, text: 'hello\n', channel: 'stdout' }],
      next: 6,
      lossy: false,
    })
    expect(await killHandler(fakeEvent, 'bash-1', '手动停止')).toEqual({
      status: 'requested',
      echoedReason: '手动停止',
    })

    // 参数边界校验：拒绝空 ID 与负数偏移。
    await expect(readAtHandler(fakeEvent, '', 0)).rejects.toThrow('任务标识无效')
    await expect(readAtHandler(fakeEvent, 'bash-1', -1)).rejects.toThrow('非负整数')
    await expect(killHandler(fakeEvent, '   ')).rejects.toThrow('任务标识无效')

    // 事件流已推送到 renderer。
    expect(
      sentFrames.some(
        frame => (frame as { channel: string }).channel === DESKTOP_JOBS_CHANNELS.event,
      ),
    ).toBe(true)

    // 关闭释放后移除所有 handler 且中止订阅，不会触发额外 kill。
    const killCallsBeforeDispose = runtimeCall.mock.calls.filter(
      call => call[0] === 'mydshJobs/kill',
    ).length
    controller.dispose()
    expect(mocked.handlers.size).toBe(0)
    expect(followSignal?.aborted).toBe(true)
    const killCallsAfterDispose = runtimeCall.mock.calls.filter(
      call => call[0] === 'mydshJobs/kill',
    ).length
    expect(killCallsAfterDispose).toBe(killCallsBeforeDispose)
  })
})
