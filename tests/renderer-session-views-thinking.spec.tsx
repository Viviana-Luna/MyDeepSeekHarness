// @vitest-environment jsdom
/**
 * 对话视图 Think 折叠、轮次过程收纳、工具与上下文披露单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖 Think 懒加载正文与展开态保持、reasoning 结束后切换正文生成态、完成轮次的过程折叠与失败保留、
 * 工具调用结果合并、`apply_patch` 补丁预览，以及运行时快照与技能目录上下文披露行。
 * 每次用例结束后通过 `cleanup` 回收渲染树。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ConversationView } from '../src/renderer/src/features/conversation/ConversationView.tsx'
import { buildSessionEvent } from './renderer-session-views-fixtures.ts'

afterEach(cleanup)

describe('对话视图 Think、过程折叠与工具披露', () => {
  it('Think 默认折叠并按需渲染正文，展开状态跨越流式更新与定稿保持稳定', async () => {
    const baseHistory = [
      buildSessionEvent('turn/start', 1, 1_700_000_000_000, { turn: 2 }),
      buildSessionEvent('step/start', 2, 1_700_000_000_050, { turn: 2, step: 1 }),
      buildSessionEvent('user/message', 3, 1_700_000_000_100, {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '分析当前问题' }],
      }),
    ]
    const firstChunk = [
      ...baseHistory,
      buildSessionEvent('assistant/chunk', 4, 1_700_000_000_200, {
        turn: 2,
        step: 1,
        chunk: { type: 'reasoning-delta', index: 0, text: '先检查协议\n当前步骤' },
      }),
    ]
    const secondChunk = [
      ...firstChunk,
      buildSessionEvent('assistant/chunk', 5, 1_700_000_000_250, {
        turn: 2,
        step: 1,
        chunk: { type: 'reasoning-delta', index: 0, text: '\n最新进展' },
      }),
    ]
    const settled = [
      ...secondChunk,
      buildSessionEvent('assistant/message', 6, 1_700_000_000_300, {
        turn: 2,
        step: 1,
        message: {
          content: [
            { type: 'reasoning', text: '最终推理首行\n最终推理次行' },
            { type: 'text', text: '最终回答仍然显示' },
          ],
        },
      }),
    ]

    const view = render(<ConversationView history={firstChunk} running />)

    let details = screen.getByText('Think').closest('details') as HTMLDetailsElement | null
    expect(details).not.toBeNull()
    expect(details?.open).toBe(false)
    expect(screen.getByRole('status').textContent).toContain('正在思考')
    expect(details?.querySelectorAll('[data-variant="star"] i')).toHaveLength(9)

    const initialSummary = screen.getByText('Think').closest('summary') as HTMLElement
    expect(initialSummary.textContent).toContain('当前步骤')
    expect(initialSummary.nextElementSibling).toBeNull()

    fireEvent.click(initialSummary)
    expect(details?.open).toBe(true)
    await waitFor(() => {
      expect(initialSummary.nextElementSibling?.textContent).toBe('先检查协议\n当前步骤')
    })

    view.rerender(<ConversationView history={secondChunk} running />)
    details = screen.getByText('Think').closest('details') as HTMLDetailsElement | null
    expect(details?.open).toBe(true)
    const updatedSummary = screen.getByText('Think').closest('summary') as HTMLElement
    expect(updatedSummary.nextElementSibling?.textContent).toBe('先检查协议\n当前步骤\n最新进展')
    expect(updatedSummary.textContent).toContain('最新进展')

    view.rerender(<ConversationView history={settled} running />)
    details = screen.getByText('Think').closest('details') as HTMLDetailsElement | null
    expect(details?.open).toBe(true)
    expect(screen.getByText('最终回答仍然显示')).toBeTruthy()
    expect(document.querySelectorAll('[data-message-status="settled"]')).toHaveLength(2)

    const settledSummary = screen.getByText('Think').closest('summary') as HTMLElement
    expect(settledSummary.querySelector('[data-variant="star"]')).toBeNull()
    expect(settledSummary.textContent).toContain('最终推理首行')
    expect(settledSummary.nextElementSibling?.textContent).toBe('最终推理首行\n最终推理次行')

    fireEvent.click(settledSummary)
    expect(details?.open).toBe(false)
    await waitFor(() => expect(settledSummary.nextElementSibling).toBeNull())

    fireEvent.click(settledSummary)
    expect(details?.open).toBe(true)
    await waitFor(() => {
      expect(settledSummary.nextElementSibling?.textContent).toBe('最终推理首行\n最终推理次行')
    })
  })

  it('reasoning 块结束并输出正文分片后状态切至生成中而非正在思考', () => {
    const history = [
      buildSessionEvent('turn/start', 1, 1_700_000_000_000, { turn: 3 }),
      buildSessionEvent('step/start', 2, 1_700_000_000_050, { turn: 3, step: 1 }),
      buildSessionEvent('user/message', 3, 1_700_000_000_100, {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '继续分析' }],
      }),
      buildSessionEvent('assistant/chunk', 4, 1_700_000_000_150, {
        turn: 3,
        step: 1,
        chunk: { type: 'reasoning-delta', index: 0, text: '推理完成' },
      }),
      buildSessionEvent('assistant/chunk', 5, 1_700_000_000_180, {
        turn: 3,
        step: 1,
        chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: '推理完成' } },
      }),
      buildSessionEvent('assistant/chunk', 6, 1_700_000_000_200, {
        turn: 3,
        step: 1,
        chunk: { type: 'text-delta', index: 1, text: '正文开始' },
      }),
    ]

    render(<ConversationView history={history} running />)
    expect(screen.getByText('Think')).toBeTruthy()
    const status = screen.getByRole('status')
    expect(status.textContent).toContain('生成中')
    expect(status.textContent).not.toContain('正在思考')
    expect(screen.getByText('正文开始')).toBeTruthy()
  })

  it('后续空 text block-start 已到达时停止将前一段推理标为正在思考', () => {
    const history = [
      buildSessionEvent('turn/start', 1, 1_700_000_000_000, { turn: 4 }),
      buildSessionEvent('step/start', 2, 1_700_000_000_050, { turn: 4, step: 1 }),
      buildSessionEvent('user/message', 3, 1_700_000_000_100, {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '继续' }],
      }),
      buildSessionEvent('assistant/chunk', 4, 1_700_000_000_150, {
        turn: 4,
        step: 1,
        chunk: { type: 'reasoning-delta', index: 0, text: '上一段推理' },
      }),
      buildSessionEvent('assistant/chunk', 5, 1_700_000_000_180, {
        turn: 4,
        step: 1,
        chunk: { type: 'block-start', index: 1, blockType: 'text' },
      }),
    ]

    render(<ConversationView history={history} running />)
    expect(screen.getByText('Think')).toBeTruthy()
    const status = screen.getByRole('status')
    expect(status.textContent).toContain('生成中')
    expect(status.textContent).not.toContain('正在思考')
  })

  it('轮次完成后自动折叠中间过程消息且仅在最终回答保留消息操作栏与时间戳', () => {
    const runningHistory = [
      buildSessionEvent('turn/start', 1, 100, { turn: 1 }),
      buildSessionEvent('assistant/message', 2, 110, {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: '先读取说明' }] },
      }),
      buildSessionEvent('tool/call', 3, 120, {
        turn: 1,
        callId: '读取',
        name: 'read',
        arguments: '{"path":"README.md"}',
      }),
      buildSessionEvent('tool/result', 4, 130, {
        turn: 1,
        message: {
          source: { callId: '读取' },
          content: [{ type: 'tool-result', content: [{ type: 'text', text: '读取完成' }] }],
        },
      }),
      buildSessionEvent('assistant/message', 5, 140, {
        turn: 1,
        step: 2,
        message: {
          content: [
            { type: 'reasoning', text: '核对后得到结论' },
            { type: 'text', text: '最终回答' },
          ],
        },
      }),
    ]

    const view = render(<ConversationView sessionId="过程会话" history={runningHistory} running />)
    expect(screen.getByText('先读取说明')).toBeTruthy()
    expect(screen.getByText('Think')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '1 次工具调用 · 1 条消息' })).toBeNull()
    expect(view.container.querySelector('[aria-label="消息操作"], time')).toBeNull()

    view.rerender(
      <ConversationView
        sessionId="过程会话"
        history={[
          ...runningHistory,
          buildSessionEvent('turn/end', 6, 150, { turn: 1, reason: { kind: 'completed' } }),
        ]}
      />,
    )

    const processToggle = screen.getByRole('button', { name: '1 次工具调用 · 1 条消息' })
    expect(processToggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('先读取说明')).toBeNull()
    expect(screen.queryByText('Think')).toBeNull()
    expect(screen.getByText('最终回答')).toBeTruthy()
    expect(view.container.querySelectorAll('[aria-label="消息操作"]')).toHaveLength(1)
    expect(document.querySelector('time')?.closest('[aria-label="消息操作"]')).toBeTruthy()

    fireEvent.click(processToggle)
    expect(processToggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('先读取说明')).toBeTruthy()
    expect(screen.getByText('Read')).toBeTruthy()
    expect(screen.getByText('Think')).toBeTruthy()
    expect(
      screen.getByText('先读取说明').closest('li')?.querySelector('[aria-label="消息操作"], time'),
    ).toBeNull()
    expect(view.container.querySelectorAll('[aria-label="消息操作"]')).toHaveLength(1)

    fireEvent.click(processToggle)
    expect(screen.queryByText('Read')).toBeNull()
    expect(screen.getByText('最终回答')).toBeTruthy()
  })

  it('轮次因错误终止时不折叠过程记录，完整展示思考、半成品文本与错误信息', () => {
    render(
      <ConversationView
        history={[
          buildSessionEvent('turn/start', 1, 100, { turn: 1 }),
          buildSessionEvent('assistant/message', 2, 110, {
            turn: 1,
            message: {
              content: [
                { type: 'reasoning', text: '检查连接' },
                { type: 'text', text: '暂未完成' },
              ],
            },
          }),
          buildSessionEvent('turn/end', 3, 120, {
            turn: 1,
            reason: { kind: 'error', error: { message: '模型连接中断' } },
          }),
        ]}
      />,
    )

    expect(screen.getByText('Think')).toBeTruthy()
    expect(screen.getByText('暂未完成')).toBeTruthy()
    expect(screen.getByText('模型连接中断')).toBeTruthy()
    expect(document.querySelector('[data-turn-process]')).toBeNull()
  })

  it('将配对的 tool/call 与 tool/result 合并为单条默认折叠的披露行', () => {
    render(
      <ConversationView
        history={[
          buildSessionEvent('turn/start', 1, 1_700_000_000_000, { turn: 1 }),
          buildSessionEvent('user/message', 2, 1_700_000_000_100, {
            content: [{ type: 'text', text: '读取说明' }],
          }),
          buildSessionEvent('assistant/message', 3, 1_700_000_000_300, {
            turn: 1,
            message: { content: [{ type: 'text', text: '开始读取' }] },
          }),
          buildSessionEvent('tool/call', 4, 1_700_000_000_400, {
            turn: 1,
            callId: 'call-1',
            name: 'read',
            arguments: '{"path":"README.md"}',
          }),
          buildSessionEvent('tool/result', 5, 1_700_000_000_500, {
            turn: 1,
            message: {
              source: { callId: 'call-1' },
              content: [{ type: 'tool-result', content: [{ type: 'text', text: '读取完成' }] }],
            },
          }),
        ]}
      />,
    )

    expect(screen.getByText('开始读取')).toBeTruthy()
    const toolDetails = screen.getByText('Read').closest('details') as HTMLDetailsElement | null
    expect(toolDetails).not.toBeNull()
    expect(toolDetails?.open).toBe(false)
    expect(toolDetails?.querySelector('summary')?.textContent).toContain('README.md')

    fireEvent.click(toolDetails?.querySelector('summary') as HTMLElement)
    expect(toolDetails?.open).toBe(true)
    expect(screen.getByText('读取完成')).toBeTruthy()
  })

  it('为 apply_patch 工具渲染请求补丁增删预览，并保留原始输入与返回结果', () => {
    const patch =
      '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-旧内容\n+新内容\n*** End Patch'

    render(
      <ConversationView
        history={[
          buildSessionEvent('turn/start', 1, 100, { turn: 1 }),
          buildSessionEvent('tool/call', 2, 110, {
            turn: 1,
            step: 1,
            callId: '补丁-1',
            name: 'apply_patch',
            arguments: { patch },
          }),
          buildSessionEvent('tool/result', 3, 120, {
            turn: 1,
            step: 1,
            message: {
              source: { callId: '补丁-1' },
              content: [{ type: 'tool-result', content: [{ type: 'text', text: '文件已更新' }] }],
            },
          }),
        ]}
      />,
    )

    const toolDetails = screen.getByText('apply_patch').closest('details') as HTMLDetailsElement
    expect(toolDetails.querySelector('summary')?.textContent).toContain('src/app.ts')

    fireEvent.click(toolDetails.querySelector('summary') as HTMLElement)
    const preview = within(toolDetails).getByRole('region', { name: '请求的文件补丁预览' })
    expect(within(preview).getByText('*** Update File: src/app.ts')).toBeTruthy()
    expect(within(preview).getByText('-旧内容').getAttribute('data-kind')).toBe('deletion')
    expect(within(preview).getByText('+新内容').getAttribute('data-kind')).toBe('addition')
    expect(within(toolDetails).getByText('输入')).toBeTruthy()
    expect(within(toolDetails).getByText('文件已更新')).toBeTruthy()
  })

  it('将插件快照与技能目录渲染为默认折叠的上下文注入披露行，展开可见分段明细', () => {
    render(
      <ConversationView
        history={[
          buildSessionEvent('user/message', 1, 100, {
            source: {
              kind: 'plugin',
              plugin: '@deepseek-ai/dsh-system-prompt',
              form: 'snapshot',
              sections: [{ name: 'sandbox:policy', text: '工作区可写' }],
            },
            content: [{ type: 'text', text: '运行时上下文正文' }],
          }),
          buildSessionEvent('user/message', 2, 110, {
            source: {
              kind: 'skill-catalog',
              form: 'catalog',
              entries: [{ name: 'archify', description: '创建架构图' }],
            },
            content: [{ type: 'text', text: '技能目录正文' }],
          }),
        ]}
      />,
    )

    expect(screen.queryByText('你')).toBeNull()
    const disclosures = document.querySelectorAll<HTMLDetailsElement>(
      '[data-context-disclosure="true"]',
    )
    expect(disclosures).toHaveLength(2)
    expect([...disclosures].every(node => !node.open)).toBe(true)
    expect(disclosures[0]?.querySelector('summary')?.textContent).toContain(
      '@deepseek-ai/dsh-system-prompt',
    )
    expect(disclosures[1]?.querySelector('summary')?.textContent).toContain('skill-catalog')

    fireEvent.click(disclosures[0]?.querySelector('summary') as HTMLElement)
    expect(disclosures[0]?.open).toBe(true)
    expect(within(disclosures[0]!).getByText('sandbox:policy')).toBeTruthy()
    expect(within(disclosures[0]!).getByText('工作区可写')).toBeTruthy()

    fireEvent.click(disclosures[1]?.querySelector('summary') as HTMLElement)
    expect(disclosures[1]?.open).toBe(true)
    expect(within(disclosures[1]!).getByText('archify')).toBeTruthy()
    expect(within(disclosures[1]!).getByText('创建架构图')).toBeTruthy()
  })
})
