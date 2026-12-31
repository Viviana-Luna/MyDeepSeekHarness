// @vitest-environment jsdom
/**
 * 对话视图核心渲染、命令合并、剪贴板与流式回复单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖代码围栏换行与原样复制、命令运行/压缩/错误合并、空会话 Plan 开关态保持、
 * Markdown 块级结构与图片附件加载、消息操作栏裁剪与复制回退、等待/重试/流式/定稿原位切换，
 * 以及加载/错误/空态展示。
 * 剪贴板描述符与 `window.dshDesktop` 在每次用例结束后由 `afterEach` 恢复。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConversationView } from '../src/renderer/src/features/conversation/ConversationView.tsx'
import type { DesktopBridge } from '../src/renderer/src/platform/contracts.ts'
import {
  buildSessionEvent,
  createClipboardStubController,
} from './renderer-session-views-fixtures.ts'

const clipboardStub = createClipboardStubController()

afterEach(() => {
  cleanup()
  delete window.dshDesktop
  clipboardStub.restore()
})

describe('对话视图核心渲染与流式回复', () => {
  it('围栏代码块支持切换自动换行并保留缩进与末尾换行符复制原文', async () => {
    const writeText = vi.fn(async () => {})
    clipboardStub.mockWriteText(writeText)

    render(
      <ConversationView
        history={[
          buildSessionEvent('assistant/message', 1, 100, {
            message: { content: [{ type: 'text', text: '## 示例\n\n```sh\n  echo 示例\n\n```' }] },
          }),
        ]}
      />,
    )

    expect(screen.getByRole('heading', { name: '示例', level: 2 })).toBeTruthy()
    const wrapButton = screen.getByRole('button', { name: '自动换行' })
    fireEvent.click(wrapButton)
    expect(wrapButton.getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: '复制代码' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('  echo 示例\n'))
    expect(screen.getByText('已复制代码')).toBeTruthy()
  })

  it('合并命令执行与完成状态，隐藏重复压缩注入并支持展开压缩摘要与错误详情', () => {
    const initialHistory = [
      buildSessionEvent('command/run', 10, 100, {
        commandId: '压缩-1',
        name: 'compact',
        args: '',
        source: { kind: 'user' },
      }),
    ]
    const view = render(<ConversationView sessionId="会话-1" history={initialHistory} />)
    expect(screen.getByText('正在压缩…').closest('[data-state]')?.getAttribute('data-state')).toBe(
      'running',
    )

    view.rerender(
      <ConversationView
        sessionId="会话-1"
        history={[
          ...initialHistory,
          buildSessionEvent('compaction/summary', 11, 110, {
            sourceCommandId: '压缩-1',
            shadowedSeqs: [1, 2, 3],
            shadowedTokenCount: 123,
            summary: [{ type: 'text', text: '保留的压缩摘要' }],
          }),
          buildSessionEvent('user/message', 12, 120, {
            source: { kind: 'plugin', plugin: 'compact', sourceCommandId: '压缩-1' },
            content: [{ type: 'text', text: '不重复显示的压缩注入' }],
          }),
          buildSessionEvent('command/done', 13, 130, {
            commandId: '压缩-1',
            kind: 'success',
            sourceEventSeq: 11,
          }),
          buildSessionEvent('command/run', 14, 140, {
            commandId: '计划-1',
            name: 'plan',
            args: '',
            source: { kind: 'user' },
          }),
          buildSessionEvent('command/done', 15, 150, {
            commandId: '计划-1',
            kind: 'success',
            text: '已进入计划模式',
          }),
          buildSessionEvent('command/run', 16, 160, {
            commandId: '导出-1',
            name: 'export',
            args: '',
            source: { kind: 'user' },
          }),
          buildSessionEvent('command/done', 17, 170, {
            commandId: '导出-1',
            kind: 'error',
            text: '导出失败\n没有可写入的目标目录',
          }),
        ]}
      />,
    )

    expect(view.container.querySelectorAll('[data-command-id]')).toHaveLength(3)
    expect(screen.queryByText('正在压缩…')).toBeNull()
    expect(screen.queryByText('不重复显示的压缩注入')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /已压缩 3 条历史记录（约 123 tokens）/u }))
    expect(screen.getByText('保留的压缩摘要')).toBeTruthy()
    expect(screen.getByText('已进入 Plan 模式')).toBeTruthy()

    const errorRow = screen.getByRole('button', { name: /export.*导出失败/u })
    expect(errorRow.closest('[data-error]')?.getAttribute('data-error')).toBe('true')
    fireEvent.click(errorRow)
    expect(view.container.querySelector('[data-command-id="导出-1"] pre')?.textContent).toContain(
      '没有可写入的目标目录',
    )
  })

  it('仅含 Plan 切换命令的空会话保留空态舞台，且进入文案不会被 /plan off 提示词误判', () => {
    const emptyPlanOnly = [
      buildSessionEvent('command/run', 1, 100, {
        commandId: 'plan-open',
        name: 'plan',
        args: '',
        source: { kind: 'user' },
      }),
      buildSessionEvent('command/done', 2, 110, {
        commandId: 'plan-open',
        kind: 'success',
        text: 'Plan mode on. Use /plan off to leave.',
      }),
    ]
    const emptyStage = <div data-testid="empty-preset-stage">预设与 ACP 入口</div>

    const view = render(
      <ConversationView sessionId="会话-空" history={emptyPlanOnly} emptyState={emptyStage} />,
    )
    expect(screen.getByTestId('empty-preset-stage')).toBeTruthy()

    view.rerender(
      <ConversationView
        sessionId="会话-空"
        history={[
          buildSessionEvent('user/message', 1, 100, {
            source: { kind: 'user' },
            content: [{ type: 'text', text: '先看一下结构' }],
          }),
          buildSessionEvent('command/run', 2, 110, {
            commandId: 'plan-on',
            name: 'plan',
            args: '',
            source: { kind: 'user' },
          }),
          buildSessionEvent('command/done', 3, 120, {
            commandId: 'plan-on',
            kind: 'success',
            text: 'Plan mode on. Use /plan off to leave.',
          }),
          buildSessionEvent('command/run', 4, 130, {
            commandId: 'plan-off',
            name: 'plan',
            args: 'off',
            source: { kind: 'user' },
          }),
          buildSessionEvent('command/done', 5, 140, {
            commandId: 'plan-off',
            kind: 'success',
            text: 'Plan mode off.',
          }),
        ]}
        emptyState={emptyStage}
      />,
    )
    expect(screen.queryByTestId('empty-preset-stage')).toBeNull()
    expect(screen.getByText('已进入 Plan 模式')).toBeTruthy()
    expect(screen.getByText('已退出 Plan 模式')).toBeTruthy()
  })

  it('正确渲染 Markdown 标题、表格与代码块，并按需拉取展示用户图片附件', async () => {
    const call = vi.fn(async () => 'data:image/png;base64,iVBORw0KGgo=')
    window.dshDesktop = { version: 19, host: { call } } as unknown as DesktopBridge

    const { container } = render(
      <ConversationView
        sessionId="会话-1"
        history={[
          buildSessionEvent('user/message', 1, 100, {
            source: { kind: 'user' },
            content: [{ type: 'image', attachment: { attachmentId: '图片-1', name: '截图.png' } }],
          }),
          buildSessionEvent('assistant/message', 2, 110, {
            message: {
              id: '回答-1',
              content: [
                {
                  type: 'text',
                  text: '## 结构\n\n| 目录 | 作用 |\n| --- | --- |\n| src | 源码 |\n\n```text\n├─ main\n└─ renderer\n```',
                },
              ],
            },
          }),
        ]}
      />,
    )

    expect(screen.getByRole('heading', { name: '结构' })).toBeTruthy()
    expect(screen.getByRole('table').textContent).toContain('源码')
    expect(container.querySelector('pre code')?.textContent).toBe('├─ main\n└─ renderer\n')
    await waitFor(() => {
      expect(screen.getByRole('img', { name: '截图.png' }).getAttribute('src')).toContain(
        'data:image/png',
      )
    })
    expect(call).toHaveBeenCalledWith('getSessionAttachment', {
      sessionId: '会话-1',
      attachmentId: '图片-1',
    })
  })

  it('消息操作区仅保留复制正文按钮且不复制推理内容，不渲染角色标签或赞踩按钮', async () => {
    const writeText = vi.fn(async () => undefined)
    clipboardStub.mockWriteText(writeText)

    render(
      <ConversationView
        sessionId="会话-1"
        history={[
          buildSessionEvent('user/message', 1, 100, {
            source: { kind: 'user' },
            content: [{ type: 'text', text: '用户提问' }],
          }),
          buildSessionEvent('assistant/message', 2, 110, {
            message: {
              id: 'assistant-message-1',
              content: [
                { type: 'reasoning', text: '不应复制的内部推理' },
                { type: 'text', text: '可以复制的最终回答' },
              ],
            },
          }),
        ]}
      />,
    )

    const userRow = screen.getByText('用户提问').closest('li')
    const assistantRow = screen.getByText('可以复制的最终回答').closest('li')
    if (!userRow || !assistantRow) throw new Error('预期存在用户与助手消息行')
    expect(screen.queryByText('你')).toBeNull()
    expect(screen.queryByText('DSH')).toBeNull()

    fireEvent.click(within(userRow).getByRole('button', { name: '复制' }))
    fireEvent.click(within(assistantRow).getByRole('button', { name: '复制' }))
    await waitFor(() => {
      expect(writeText).toHaveBeenNthCalledWith(1, '用户提问')
      expect(writeText).toHaveBeenNthCalledWith(2, '可以复制的最终回答')
    })

    const userActions = userRow.querySelector<HTMLElement>('[aria-label="消息操作"]')
    const assistantActions = assistantRow.querySelector<HTMLElement>('[aria-label="消息操作"]')
    if (!userActions || !assistantActions) throw new Error('预期存在消息操作栏')
    expect(within(userActions).getAllByRole('button')).toHaveLength(1)
    expect(within(assistantActions).getAllByRole('button')).toHaveLength(1)
    expect(within(assistantRow).queryByRole('button', { name: '好的回答' })).toBeNull()
    expect(within(assistantRow).queryByRole('button', { name: '有问题的回答' })).toBeNull()
  })

  it('Async Clipboard API 写入拒绝时无缝回退至 execCommand 并清理临时 textarea', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('剪贴板权限被拒绝')
    })
    const execCommand = vi.fn(() => true)
    clipboardStub.mockWriteText(writeText)
    clipboardStub.mockExecCommand(execCommand)

    render(
      <ConversationView
        history={[
          buildSessionEvent('user/message', 1, 100, {
            source: { kind: 'user' },
            content: [{ type: 'text', text: '需要复制的内容' }],
          }),
        ]}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('需要复制的内容'))
    await waitFor(() => expect(execCommand).toHaveBeenCalledWith('copy'))
    expect(screen.getByRole('button', { name: '已复制' })).toBeTruthy()
    expect(screen.queryByText('无法写入系统剪贴板')).toBeNull()
    expect(document.querySelector('textarea[readonly]')).toBeNull()
  })

  it('发送等待态由单一光脉冲指示，事件接管后不重复渲染且结束后移除', () => {
    const view = render(<ConversationView history={[]} pendingSend loading />)
    expect(screen.getByRole('status').textContent).toContain('正在构思回复')
    expect(document.querySelectorAll('[data-optical-pulse="true"]')).toHaveLength(1)

    view.rerender(<ConversationView history={[]} running />)
    expect(screen.getByRole('status').textContent).toContain('正在构思回复')

    const history = [
      buildSessionEvent('turn/start', 1, 100, { turn: 1 }),
      buildSessionEvent('user/message', 2, 110, {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '开始' }],
      }),
    ]
    view.rerender(<ConversationView history={history} running />)
    expect(screen.getAllByRole('status')).toHaveLength(1)
    expect(document.querySelectorAll('[data-optical-pulse="true"]')).toHaveLength(1)

    view.rerender(<ConversationView history={history} />)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('工具过程增量更新期间复用既有列表行 DOM 节点，不触发重复入场', () => {
    const history = [
      buildSessionEvent('turn/start', 1, 100, { turn: 1 }),
      buildSessionEvent('step/start', 2, 110, { turn: 1, step: 1 }),
      buildSessionEvent('user/message', 3, 120, {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '读取文件' }],
      }),
      buildSessionEvent('tool/call', 4, 130, {
        turn: 1,
        step: 1,
        callId: '工具-1',
        name: 'read',
        arguments: '{"path":"a.ts"}',
      }),
    ]
    const view = render(<ConversationView history={history} running />)
    const originalRow = document.querySelector('[data-tool-disclosure]')?.parentElement
    expect(originalRow).toBeTruthy()

    view.rerender(
      <ConversationView
        history={[
          ...history,
          buildSessionEvent('assistant/chunk', 5, 140, {
            turn: 1,
            step: 1,
            chunk: { type: 'reasoning-delta', index: 0, text: '继续检查' },
          }),
        ]}
        running
      />,
    )
    expect(document.querySelector('[data-tool-disclosure]')?.parentElement).toBe(originalRow)
  })

  it('完整经历首字等待、模型重试与发起、流式分片直至最终消息原位定稿', () => {
    const waitingHistory = [
      buildSessionEvent('turn/start', 1, 1_700_000_000_000, { turn: 1 }),
      buildSessionEvent('step/start', 2, 1_700_000_000_050, { turn: 1, step: 1 }),
      buildSessionEvent('user/message', 3, 1_700_000_000_100, {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '读取说明' }],
      }),
    ]
    const streamingHistory = [
      ...waitingHistory,
      buildSessionEvent('assistant/chunk', 4, 1_700_000_000_200, {
        turn: 1,
        step: 1,
        chunk: { type: 'text-delta', index: 0, text: '开始' },
      }),
      buildSessionEvent('assistant/chunk', 5, 1_700_000_000_250, {
        turn: 1,
        step: 1,
        chunk: { type: 'text-delta', index: 0, text: '读取' },
      }),
    ]
    const settledHistory = [
      ...streamingHistory,
      buildSessionEvent('assistant/message', 6, 1_700_000_000_300, {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: '最终读取结果' }] },
      }),
    ]

    const view = render(<ConversationView history={waitingHistory} running />)
    expect(screen.getByRole('status').textContent).toContain('正在构思回复')
    expect(document.querySelectorAll('[data-message-status="waiting"]')).toHaveLength(1)

    const retryHistory = [
      ...waitingHistory,
      buildSessionEvent('llm/retry', 7, 1_700_000_000_200, {
        turn: 1,
        step: 1,
        retryId: '重连-1',
        retry: 3,
        maxRetries: 5,
        delayMs: 4000,
        failure: {
          code: 'NETWORK',
          message: '发送请求或等待响应失败：other side closed (UND_ERR_SOCKET)',
        },
      }),
    ]
    view.rerender(<ConversationView history={retryHistory} running />)
    expect(screen.getByRole('status').textContent).toContain('正在重试请求（3 / 5）')
    expect(screen.getByText(/可使用停止按钮取消/u)).toBeTruthy()
    fireEvent.click(screen.getByText('查看上次失败原因'))
    expect(screen.getByText(/other side closed/u)).toBeTruthy()

    view.rerender(
      <ConversationView
        history={[
          ...retryHistory,
          buildSessionEvent('llm/retry-started', 8, 1_700_000_004_200, {
            turn: 1,
            step: 1,
            retryId: '重连-1',
            retry: 3,
          }),
        ]}
        running
      />,
    )
    expect(document.querySelector('[data-model-retry="requesting"]')).toBeTruthy()

    view.rerender(<ConversationView history={retryHistory} running={false} />)
    expect(document.querySelector('[data-model-retry]')).toBeNull()

    view.rerender(<ConversationView history={streamingHistory} running />)
    expect(screen.getByText('开始读取')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('生成中')
    expect(document.querySelectorAll('[data-streaming-cursor="true"]')).toHaveLength(1)
    expect(document.querySelectorAll('[data-message-status="streaming"]')).toHaveLength(1)
    expect(screen.queryByText('DSH')).toBeNull()

    view.rerender(<ConversationView history={settledHistory} running />)
    expect(screen.getByText('读取说明')).toBeTruthy()
    expect(screen.getByText('最终读取结果')).toBeTruthy()
    expect(screen.queryByText('开始读取')).toBeNull()
    expect(document.querySelector('[data-streaming-cursor="true"]')).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    expect(document.querySelectorAll('[data-message-status="settled"]')).toHaveLength(2)
    expect(document.querySelectorAll('[data-message-status="settled"][aria-busy]')).toHaveLength(0)
  })

  it('准确区分加载中、错误告警与空会话占位提示', () => {
    const view = render(<ConversationView history={[]} loading />)
    expect(screen.getByRole('status').textContent).toContain('正在读取对话')

    view.rerender(<ConversationView history={[]} error="连接已断开" />)
    expect(screen.getByRole('alert').textContent).toContain('连接已断开')

    view.rerender(<ConversationView history={[]} />)
    expect(screen.getByText('这个对话还没有消息')).toBeTruthy()
  })
})
