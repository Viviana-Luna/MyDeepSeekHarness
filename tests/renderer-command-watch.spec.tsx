// @vitest-environment jsdom
/**
 * 聊天命令观察终端与后台命令集中列表回归测试：
 * - 验证 ANSI SGR 彩色序列、`\r` 进度条覆盖规范化、纯文本剥离与耗时格式化；
 * - 验证 `CommandWatchView` 实时拉取只读输出、二次确认停止任务、结束后交互终端重跑；
 * - 验证关闭观察标签绝不调用 `jobs.kill`，以及同 `callId` 复用同一个观察标签；
 * - 验证 `BackgroundJobsPill` 展示活跃任务与二次确认停止流程。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  formatJobElapsed,
  parseAnsiOutput,
  stripAnsiOutput,
} from '../src/renderer/src/features/command-watch/ansi-render.ts'
import {
  AcpCommandJobsPill,
  extractAcpTerminalTasks,
} from '../src/renderer/src/features/command-watch/AcpCommandJobsPill.tsx'
import { BackgroundJobsPill } from '../src/renderer/src/features/command-watch/BackgroundJobsPill.tsx'
import { AcpComposerReadings } from '../src/renderer/src/features/acp/AcpComposerReadings.tsx'
import type { AcpTimelineItem } from '../src/renderer/src/features/acp/acp-types.ts'
import { CommandWatchProvider } from '../src/renderer/src/features/command-watch/CommandWatchProvider.tsx'
import {
  CommandWatchView,
  type CommandWatchTab,
} from '../src/renderer/src/features/command-watch/CommandWatchView.tsx'
import type { DesktopJobSummary } from '../src/shared/command-jobs.ts'

const mockStore = vi.hoisted(() => ({
  getSnapshot: () => ({
    projects: [{ id: 'proj-1', projectAccessId: 'access-1', name: '示例项目' }],
  }),
  selectedProject: () => ({ id: 'proj-1', projectAccessId: 'access-1', name: '示例项目' }),
  setView: vi.fn(),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => mockStore,
}))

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

describe('BackgroundJobsPill 后台命令集中入口与液态玻璃浮层契约', () => {
  it('仅展示当前会话运行中的后台命令并自动隐藏已结束任务，支持二次确认停止与打开观察标签', async () => {
    const now = Date.now()
    const jobs: DesktopJobSummary[] = [
      {
        id: 'pwsh-killed',
        kind: 'pwsh',
        label: 'node .\\server-old.mjs',
        owner: 'sess-1',
        status: 'killed',
        startedAt: now - 5_000,
        finishedAt: now - 2_000,
        outputTotal: 120,
        outputEarliest: 0,
      },
      {
        id: 'pwsh-running',
        kind: 'pwsh',
        label: 'node .\\server-live.mjs',
        owner: 'sess-1',
        callId: 'call-live',
        status: 'running',
        startedAt: now - 60_000,
        outputTotal: 240,
        outputEarliest: 0,
      },
      {
        id: 'pwsh-other-session',
        kind: 'pwsh',
        label: 'node .\\other-session.mjs',
        owner: 'sess-other',
        status: 'running',
        startedAt: now - 1_000,
        outputTotal: 10,
        outputEarliest: 0,
      },
    ]
    const kill = vi.fn(async () => ({ status: 'requested' as const }))
    ;(window as { dshDesktop?: unknown }).dshDesktop = {
      jobs: {
        list: vi.fn(async () => jobs),
        readAt: vi.fn(async () => ({ chunks: [], next: 0, lossy: false })),
        kill,
        onEvent: vi.fn(() => () => undefined),
      },
    }
    mockStore.setView.mockClear()

    render(
      <CommandWatchProvider>
        <BackgroundJobsPill sessionId="sess-1" />
      </CommandWatchProvider>,
    )

    const pill = await screen.findByRole('button', { name: '后台命令 · 1 运行中' })
    fireEvent.click(pill)

    const dialog = screen.getByRole('dialog', { name: '后台命令列表' })
    expect(within(dialog).getByText('1 项运行中')).toBeTruthy()
    expect(within(dialog).queryByText('node .\\other-session.mjs')).toBeNull()
    expect(within(dialog).queryByText('node .\\server-old.mjs')).toBeNull()

    const items = within(dialog).getAllByRole('listitem')
    expect(items).toHaveLength(1)
    expect(items[0]?.textContent).toContain('node .\\server-live.mjs')

    // 点击停止先弹出二次确认条，确认后才调用 jobs.kill。
    fireEvent.click(
      within(dialog).getByRole('button', { name: '停止后台命令 node .\\server-live.mjs' }),
    )
    expect(kill).not.toHaveBeenCalled()
    expect(within(dialog).getByRole('alertdialog', { name: '确认停止后台命令' })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '确认停止' }))
    await waitFor(() => {
      expect(kill).toHaveBeenCalledWith('pwsh-running', expect.any(String))
    })

    // 点击运行中命令条目会切换至命令观察视图并关闭浮层。
    fireEvent.click(within(dialog).getByRole('button', { name: /^node \.\\server-live\.mjs/u }))
    expect(mockStore.setView).toHaveBeenCalledWith('command-watch')
  })

  it('浮层样式声明独立高 z-index、统一液态玻璃令牌与完整无障碍降级', () => {
    const cssPath = resolve(
      process.cwd(),
      'src/renderer/src/features/command-watch/BackgroundJobsPill.module.css',
    )
    const css = readFileSync(cssPath, 'utf8')
    const panelMatch = /\.panel\s*\{([\s\S]*?)\}/u.exec(css)
    expect(panelMatch).not.toBeNull()
    const panelBlock = panelMatch?.[1] ?? ''
    expect(panelBlock).toMatch(/z-index:\s*120\b/u)
    expect(panelBlock).toContain('--glass-popup-tint')
    expect(panelBlock).toContain('--glass-popup-bg')
    expect(panelBlock).toContain('--glass-popup-backdrop')
    expect(panelBlock).toContain('--glass-popup-border')
    expect(panelBlock).toContain('--glass-popup-shadow')
    expect(css).toContain('prefers-reduced-transparency: reduce')
    expect(css).toContain('prefers-contrast: more')
    expect(css).toContain('forced-colors: active')
    expect(css).toContain('prefers-reduced-motion: reduce')
  })
})

describe('AcpCommandJobsPill 与 ACP 输入框下方终端任务胶囊', () => {
  it('仅提取运行中或待确认的终端类工具调用，自动忽略已完成命令以保持底部清爽', () => {
    const now = Date.now()
    const timeline: AcpTimelineItem[] = [
      {
        kind: 'tool',
        id: 'tool:read-1',
        toolCallId: 'read-1',
        toolName: 'read_file',
        title: '读取 package.json',
        toolKind: 'read',
        status: 'completed',
        inputPreview: JSON.stringify({ path: 'package.json' }),
        outputText: '{"name":"mydsh"}',
        diffs: [],
        startedAt: now - 12_000,
        updatedAt: now - 11_000,
      },
      {
        kind: 'tool',
        id: 'tool:cmd-done',
        toolCallId: 'cmd-done',
        toolName: 'run_command',
        title: '执行 pnpm run test',
        toolKind: 'execute',
        status: 'completed',
        inputPreview: JSON.stringify({ CommandLine: 'pnpm run test', cwd: '/repo' }),
        outputText: 'All passed\nExit code: 0',
        diffs: [],
        startedAt: now - 10_000,
        updatedAt: now - 5_000,
      },
      {
        kind: 'tool',
        id: 'tool:cmd-live',
        toolCallId: 'cmd-live',
        toolName: 'run_command',
        title: '执行 pnpm run build',
        toolKind: 'execute',
        status: 'in_progress',
        inputPreview: JSON.stringify({ CommandLine: 'pnpm run build', cwd: '/repo' }),
        outputText: 'Compiling...',
        diffs: [],
        startedAt: now - 30_000,
        updatedAt: now - 1_000,
      },
    ]

    const tasks = extractAcpTerminalTasks(timeline, '/repo')
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      toolCallId: 'cmd-live',
      command: 'pnpm run build',
      status: 'running',
      startedAt: now - 30_000,
      finishedAt: undefined,
    })

    // 仅含已完成命令时，底部提取列表为空且胶囊自动隐藏
    expect(extractAcpTerminalTasks(timeline.slice(0, 2), '/repo')).toEqual([])
  })

  it('无用量/额度时仍会在 ACP 读数条展示运行中终端任务胶囊，支持二次确认中断并点击打开观察标签', async () => {
    const now = Date.now()
    const tasks = extractAcpTerminalTasks(
      [
        {
          kind: 'tool',
          id: 'tool:cmd-old',
          toolCallId: 'cmd-old',
          toolName: 'bash',
          title: 'npm test',
          toolKind: 'execute',
          status: 'failed',
          inputPreview: JSON.stringify({ command: 'npm test' }),
          outputText: 'failed\nExit code: 1',
          diffs: [],
          startedAt: now - 4_000,
          updatedAt: now - 2_000,
        },
        {
          kind: 'tool',
          id: 'tool:cmd-run',
          toolCallId: 'cmd-run',
          toolName: 'bash',
          title: 'pnpm run verify',
          toolKind: 'execute',
          status: 'in_progress',
          inputPreview: JSON.stringify({ command: 'pnpm run verify' }),
          outputText: 'running...',
          diffs: [],
          startedAt: now - 15_000,
          updatedAt: now - 500,
        },
      ],
      '/repo',
    )
    const onCancelTurn = vi.fn()
    mockStore.setView.mockClear()

    render(
      <CommandWatchProvider>
        <AcpComposerReadings
          usage={null}
          quota={null}
          trailing={
            <AcpCommandJobsPill
              sessionId="acp-sess-1"
              projectId="proj-1"
              tasks={tasks}
              canCancelTurn
              onCancelTurn={onCancelTurn}
            />
          }
        />
      </CommandWatchProvider>,
    )

    const pill = screen.getByRole('button', { name: '终端任务 · 1 运行中' })
    fireEvent.click(pill)

    const dialog = screen.getByRole('dialog', { name: 'ACP 终端任务列表' })
    expect(within(dialog).getByText('1 项运行中')).toBeTruthy()
    const rows = within(dialog).getAllByRole('listitem')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.textContent).toContain('pnpm run verify')
    expect(within(dialog).queryByText('npm test')).toBeNull()

    // 首次点击停止只展开二次确认，点击「确认中断」才触发 onCancelTurn。
    fireEvent.click(within(dialog).getByRole('button', { name: '停止终端任务 pnpm run verify' }))
    expect(onCancelTurn).not.toHaveBeenCalled()
    expect(within(dialog).getByRole('alertdialog', { name: '确认中断终端任务' })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '确认中断' }))
    expect(onCancelTurn).toHaveBeenCalledTimes(1)

    // 再次展开并点击任务条目会打开只读观察标签页。
    fireEvent.click(screen.getByRole('button', { name: '终端任务 · 1 运行中' }))
    const reopened = screen.getByRole('dialog', { name: 'ACP 终端任务列表' })
    fireEvent.click(within(reopened).getByRole('button', { name: /^pnpm run verify/u }))
    expect(mockStore.setView).toHaveBeenCalledWith('command-watch')
  })

  it('ACP 托管终端在观察标签页内按偏移流式拉取中途输出，并在二次确认后精准调用 killTerminal', async () => {
    const remoteCall = vi.fn(async (method: string, payload: unknown) => {
      if (method === 'mydshAcp/readTerminalOutput') {
        expect(payload).toEqual({
          request: { sessionId: 'acp-sess-1', terminalId: 'term-42', from: 0 },
        })
        return {
          chunks: [
            { at: 0, text: 'step 1: building\n', channel: 'stdout' },
            { at: 17, text: 'step 2: testing\n', channel: 'stdout' },
          ],
          next: 33,
          lossy: false,
        }
      }
      if (method === 'mydshAcp/killTerminal') {
        return true
      }
      return undefined
    })
    ;(window as { dshDesktop?: unknown }).dshDesktop = {
      remote: { call: remoteCall, cancelCall: vi.fn(), follow: vi.fn() },
    }

    const tab: CommandWatchTab = {
      id: 'acp:acp-sess-1:call-1',
      source: 'acp',
      projectId: 'proj-1',
      acpSessionId: 'acp-sess-1',
      callId: 'call-1',
      terminalId: 'term-42',
      command: 'pnpm run build && pnpm test',
      cwd: '/repo',
      title: 'pnpm run build',
      fallbackStatus: 'running',
      startedAt: Date.now() - 1_500,
    }

    render(
      <CommandWatchView
        tab={tab}
        liveJob={null}
        outputRevision={0}
        visible
        onKillJob={vi.fn(async () => undefined)}
        onRerunCommand={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('step 1: building')).toBeTruthy()
      expect(screen.getByText('step 2: testing')).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: '停止任务' }))
    expect(remoteCall).not.toHaveBeenCalledWith('mydshAcp/killTerminal', expect.anything())
    fireEvent.click(screen.getByRole('button', { name: '确认停止' }))
    await waitFor(() => {
      expect(remoteCall).toHaveBeenCalledWith('mydshAcp/killTerminal', {
        request: { sessionId: 'acp-sess-1', terminalId: 'term-42' },
      })
    })
  })

  it('ACP 底部胶囊遇到带 terminalId 的托管终端时精准终止单终端而非中断整轮对话', async () => {
    const remoteCall = vi.fn(async () => true)
    ;(window as { dshDesktop?: unknown }).dshDesktop = {
      remote: { call: remoteCall, cancelCall: vi.fn(), follow: vi.fn() },
    }
    const onCancelTurn = vi.fn()
    const now = Date.now()
    const tasks = extractAcpTerminalTasks(
      [
        {
          kind: 'tool',
          id: 'tool:term-99',
          toolCallId: 'call-99',
          toolName: 'bash',
          title: 'node server.js',
          toolKind: 'execute',
          status: 'in_progress',
          inputPreview: JSON.stringify({ command: 'node server.js' }),
          outputText: null,
          diffs: [],
          terminalId: 'term-99',
          startedAt: now - 3_000,
          updatedAt: now - 200,
        },
      ],
      '/repo',
      {
        'term-99': {
          terminalId: 'term-99',
          command: 'node server.js',
          cwd: '/repo',
          status: 'running',
          startedAt: now - 3_000,
          outputTotal: 12,
        },
      },
    )

    render(
      <CommandWatchProvider>
        <AcpCommandJobsPill
          sessionId="acp-sess-99"
          projectId="proj-1"
          tasks={tasks}
          canCancelTurn
          onCancelTurn={onCancelTurn}
        />
      </CommandWatchProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '终端任务 · 1 运行中' }))
    const dialog = screen.getByRole('dialog', { name: 'ACP 终端任务列表' })
    fireEvent.click(within(dialog).getByRole('button', { name: '停止终端任务 node server.js' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '确认停止' }))

    await waitFor(() => {
      expect(remoteCall).toHaveBeenCalledWith('mydshAcp/killTerminal', {
        request: { sessionId: 'acp-sess-99', terminalId: 'term-99' },
      })
    })
    expect(onCancelTurn).not.toHaveBeenCalled()
  })
})
