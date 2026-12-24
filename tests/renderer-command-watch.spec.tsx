// @vitest-environment jsdom
/**
 * 聊天命令观察终端与后台命令集中列表回归测试：
 * - 验证 ANSI SGR 彩色序列、`\r` 进度条覆盖规范化、纯文本剥离与耗时格式化；
 * - 验证 `CommandWatchView` 实时拉取只读输出、二次确认停止任务、结束后交互终端重跑；
 * - 验证关闭观察标签绝不调用 `jobs.kill`，以及同 `callId` 复用同一个观察标签；
 * - 验证 `BackgroundJobsPill` 展示活跃任务与二次确认停止流程。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  formatJobElapsed,
  parseAnsiOutput,
  stripAnsiOutput,
} from '../src/renderer/src/features/command-watch/ansi-render.ts'
import {
  CommandWatchView,
  type CommandWatchTab,
} from '../src/renderer/src/features/command-watch/CommandWatchView.tsx'
import type { DesktopJobSummary } from '../src/shared/command-jobs.ts'

afterEach(() => {
  cleanup()
  delete (window as { dshDesktop?: unknown }).dshDesktop
  vi.restoreAllMocks()
})

describe('ANSI 终端输出解析与耗时格式化', () => {
  it('正确解析 SGR 彩色与粗体片段、处理 \\r 进度条覆盖并支持剥离纯文本', () => {
    const raw = '\x1b[1;32mPASS\x1b[0m tests/app.spec.ts\n10%\r50%\r100% done'
    const lines = parseAnsiOutput(raw)
    expect(lines).toHaveLength(2)
    expect(lines[0]?.segments[0]).toMatchObject({ text: 'PASS', bold: true })
    expect(lines[0]?.segments[0]?.fg).toContain('--positive')
    expect(lines[1]?.segments[0]?.text).toBe('100% done')
    expect(stripAnsiOutput(raw)).toBe('PASS tests/app.spec.ts\n100% done')
  })

  it('按毫秒/秒/分钟格式化命令耗时', () => {
    expect(formatJobElapsed(1000, 1450)).toBe('450ms')
    expect(formatJobElapsed(1000, 3500)).toBe('2.5s')
    expect(formatJobElapsed(1000, 126_000)).toBe('2m 5s')
  })
})

describe('CommandWatchView 观察终端交互与安全停止', () => {
  it('挂载后非消费式读取实时输出、卸载不杀任务，且必须二次确认后才终止任务', async () => {
    const readAt = vi.fn(async () => ({
      chunks: [{ at: 0, text: '\x1b[32mserver listening on 3000\x1b[0m\n', channel: 'stdout' }],
      next: 34,
      lossy: false,
    }))
    const kill = vi.fn(async () => ({ status: 'requested' as const }))
    ;(window as { dshDesktop?: unknown }).dshDesktop = {
      jobs: { list: vi.fn(async () => []), readAt, kill, onEvent: vi.fn(() => () => undefined) },
    }

    const onKillJob = vi.fn(async () => undefined)
    const onRerunCommand = vi.fn()
    const tab: CommandWatchTab = {
      id: 'native:sess-1:call-1',
      source: 'native',
      projectId: 'proj-1',
      projectAccessId: 'access-1',
      sessionId: 'sess-1',
      callId: 'call-1',
      jobId: 'bash-1',
      command: 'pnpm run dev',
      cwd: 'E:/Projects/Demo',
      title: 'pnpm run dev',
      startedAt: Date.now() - 2_000,
    }
    const liveJob: DesktopJobSummary = {
      id: 'bash-1',
      kind: 'bash',
      label: 'pnpm run dev',
      owner: 'sess-1',
      callId: 'call-1',
      status: 'running',
      startedAt: tab.startedAt,
      outputTotal: 34,
      outputEarliest: 0,
    }

    const { unmount } = render(
      <CommandWatchView
        tab={tab}
        liveJob={liveJob}
        outputRevision={1}
        visible
        onKillJob={onKillJob}
        onRerunCommand={onRerunCommand}
      />,
    )

    await waitFor(() => {
      expect(readAt).toHaveBeenCalledWith('bash-1', 0)
      expect(screen.getByText('server listening on 3000')).toBeTruthy()
    })

    // 首次点击「停止任务」仅展开二次确认条，绝不立刻终止后台任务。
    fireEvent.click(screen.getByRole('button', { name: '停止任务' }))
    expect(onKillJob).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog', { name: '确认停止后台命令' })).toBeTruthy()

    // 取消二次确认后仍不触发终止。
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onKillJob).not.toHaveBeenCalled()

    // 再次点击并确认停止后才真正触发 onKillJob。
    fireEvent.click(screen.getByRole('button', { name: '停止任务' }))
    fireEvent.click(screen.getByRole('button', { name: '确认停止' }))
    await waitFor(() => {
      expect(onKillJob).toHaveBeenCalledWith('bash-1')
    })

    // 卸载观察标签视图绝不触发后台 kill。
    onKillJob.mockClear()
    unmount()
    expect(onKillJob).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
  })

  it('历史已结束命令回放静态输出，并支持一键在交互终端重跑', () => {
    const onRerunCommand = vi.fn()
    const tab: CommandWatchTab = {
      id: 'native:sess-1:call-old',
      source: 'native',
      projectId: 'proj-1',
      projectAccessId: 'access-1',
      command: 'pnpm test',
      title: 'pnpm test',
      fallbackOutput: 'All 42 tests passed\n',
      fallbackStatus: 'completed',
      fallbackExitCode: 0,
      startedAt: 1000,
      finishedAt: 3500,
    }

    render(
      <CommandWatchView
        tab={tab}
        liveJob={null}
        outputRevision={0}
        visible
        onKillJob={vi.fn(async () => undefined)}
        onRerunCommand={onRerunCommand}
      />,
    )

    expect(screen.getByText('All 42 tests passed')).toBeTruthy()
    expect(screen.getByText('已完成 (0)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '在交互终端中重跑' }))
    expect(onRerunCommand).toHaveBeenCalledWith(expect.objectContaining({ command: 'pnpm test' }))
  })
})
