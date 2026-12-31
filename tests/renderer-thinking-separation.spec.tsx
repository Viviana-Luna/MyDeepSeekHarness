// @vitest-environment jsdom
/**
 * 回归验证非 ACP 对话的思考块（Think）与正文输出卡片分离：
 * - 同条 assistant 消息同时包含 reasoning 与 text 时，Think 渲染在独立的过程行 <li>，不嵌套进正文气泡卡片；
 * - 穿插工具调用时，Think、工具条、正文说明与最终回答按时间顺序分立，过程项共享紧凑间距；
 * - 单条消息内多段交替的 reasoning/text 拆分为独立行，消息操作栏仅挂在最后一段正文卡片上；
 * - 已完成轮次折叠与展开时，最终回答的思考块同样独立呈现在最终正文卡片上方。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ConversationView } from '../src/renderer/src/features/conversation/ConversationView.tsx'
import {
  buildVisibleConversationRows,
  computeCompletedTurns,
  isCompactProcessRow,
} from '../src/renderer/src/features/conversation/conversation-rows.ts'
import {
  normalizeSessionEvents,
  projectConversation,
  type CanonicalSessionEvent,
} from '../src/shared/session-projection.ts'

function event(type: string, seq: number, data: unknown): CanonicalSessionEvent {
  return { type, seq, time: 1_700_000_000_000 + seq * 100, data }
}

afterEach(cleanup)

describe('非 ACP 模式 Thinking 与正文输出分离', () => {
  it('穿插工具调用时将思考块从正文气泡卡片拆出，并保持过程轨道紧凑间距', () => {
    const history = [
      event('turn/start', 1, { turn: 1 }),
      event('user/message', 2, {
        turn: 1,
        source: { kind: 'user' },
        content: [{ type: 'text', text: '排查配置问题' }],
      }),
      event('assistant/message', 3, {
        turn: 1,
        message: {
          content: [
            { type: 'reasoning', text: '先检查配置文件路径。' },
            { type: 'text', text: '我先读取配置文件确认字段。' },
          ],
        },
      }),
      event('tool/call', 4, {
        turn: 1,
        callId: 'c1',
        name: 'read',
        arguments: '{"path":"config.yaml"}',
      }),
      event('tool/result', 5, {
        turn: 1,
        message: {
          source: { callId: 'c1' },
          content: [{ type: 'tool-result', content: [{ type: 'text', text: 'ok' }] }],
        },
      }),
      event('assistant/message', 6, {
        turn: 1,
        message: {
          content: [
            { type: 'reasoning', text: '配置缺少超时字段，需要说明原因。' },
            { type: 'text', text: '已确认问题：缺少超时配置。' },
          ],
        },
      }),
    ]

    const normalized = normalizeSessionEvents(history)
    const items = projectConversation(normalized, { running: true })
    const rows = buildVisibleConversationRows(
      items,
      computeCompletedTurns(normalized, items),
      new Set(),
    )
    expect(rows.map(row => row.kind)).toEqual([
      'item', // user
      'assistant-reasoning', // step 1 think
      'assistant-text', // step 1 prose
      'item', // tool
      'assistant-reasoning', // step 2 think
      'assistant-text', // step 2 prose
    ])
    // 工具条与紧随其后的思考条同属紧凑过程轨道，正文卡片不属于紧凑过程轨道
    expect(isCompactProcessRow(rows[1])).toBe(true)
    expect(isCompactProcessRow(rows[2])).toBe(false)
    expect(isCompactProcessRow(rows[3])).toBe(true)
    expect(isCompactProcessRow(rows[4])).toBe(true)
    expect(isCompactProcessRow(rows[5])).toBe(false)

    const { container } = render(<ConversationView history={history} running />)
    const listItems = [...container.querySelectorAll('#conversation-view > ol > li')]
    expect(listItems).toHaveLength(6)

    const thinkRows = [...container.querySelectorAll('[data-reasoning-row="true"]')]
    expect(thinkRows).toHaveLength(2)
    // 每个正文卡片内都不应嵌套思考折叠块
    const textRows = [...container.querySelectorAll('[data-assistant-part="text"]')]
    expect(textRows).toHaveLength(2)
    for (const textRow of textRows) {
      expect(textRow.querySelector('[data-thinking-disclosure]')).toBeNull()
    }
    expect(textRows[0]?.textContent).toContain('我先读取配置文件确认字段。')
    expect(textRows[1]?.textContent).toContain('已确认问题：缺少超时配置。')
  })

  it('单条消息内交替出现多段思考与正文时分别独立成行，操作栏仅挂在最后一段正文卡片', () => {
    const history = [
      event('turn/start', 1, { turn: 1 }),
      event('assistant/message', 2, {
        turn: 1,
        message: {
          content: [
            { type: 'reasoning', text: '第一段思考' },
            { type: 'text', text: '第一段正文' },
            { type: 'reasoning', text: '第二段思考' },
            { type: 'text', text: '第二段正文' },
          ],
        },
      }),
      event('turn/end', 3, { turn: 1, reason: { kind: 'completed' } }),
    ]

    const { container } = render(<ConversationView history={history} />)
    // 正常结束后默认收起过程摘要，相邻正文合并为 1 张完整回答卡片、不显示思考条
    const toggle = screen.getByRole('button', { name: '思考过程' })
    expect(container.querySelectorAll('[data-thinking-disclosure]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-assistant-part="text"]')).toHaveLength(1)
    expect(container.querySelectorAll('[aria-label="消息操作"]')).toHaveLength(1)

    // 展开过程后两段 Think 独立于对应正文卡片上方呈现，不嵌套在气泡卡片内
    fireEvent.click(toggle)
    const listItems = [...container.querySelectorAll('#conversation-view > ol > li')]
    expect(listItems).toHaveLength(5)
    expect(listItems[1]?.getAttribute('data-reasoning-row')).toBe('true')
    expect(listItems[2]?.getAttribute('data-assistant-part')).toBe('text')
    expect(listItems[3]?.getAttribute('data-reasoning-row')).toBe('true')
    expect(listItems[4]?.getAttribute('data-assistant-part')).toBe('text')
    expect(listItems[4]?.querySelector('[aria-label="消息操作"]')).not.toBeNull()
    expect(listItems[2]?.querySelector('[aria-label="消息操作"]')).toBeNull()
  })

  it('流式思考转向正文输出时保持 Think 独立不跳入气泡，纯思考中断时不渲染空气泡卡片', () => {
    const reasoningChunk = event('assistant/chunk', 1, {
      turn: 1,
      step: 1,
      chunk: { type: 'reasoning-delta', index: 0, text: '先梳理依赖关系' },
    })
    const view = render(<ConversationView history={[reasoningChunk]} running />)
    const activeThink = view.container.querySelector('[data-reasoning-row="true"]')
    expect(activeThink?.getAttribute('data-message-status')).toBe('streaming')
    expect(
      activeThink?.querySelector('[data-thinking-disclosure][data-active="true"]'),
    ).toBeTruthy()
    expect(view.container.querySelector('[data-assistant-part="text"]')).toBeNull()

    // 收到正文分片后，Think 仍在独立过程行，正文在下方新建独立助手卡片
    const textChunk = event('assistant/chunk', 2, {
      turn: 1,
      step: 1,
      chunk: { type: 'text-delta', index: 1, text: '梳理结果如下' },
    })
    view.rerender(<ConversationView history={[reasoningChunk, textChunk]} running />)
    const textRow = view.container.querySelector('[data-assistant-part="text"]')
    expect(textRow).not.toBeNull()
    expect(textRow?.querySelector('[data-thinking-disclosure]')).toBeNull()
    expect(view.container.querySelectorAll('[data-reasoning-row="true"]')).toHaveLength(1)

    // 仅含思考内容被中断时，以紧凑过程行呈现 Think 与中断提示，不渲染空助手正文气泡
    view.rerender(<ConversationView history={[reasoningChunk]} running={false} />)
    expect(view.container.querySelector('[data-assistant-part="text"]')).toBeNull()
    expect(view.container.querySelector('[data-reasoning-row="true"]')).not.toBeNull()
    expect(screen.getByText('回复已停止')).toBeTruthy()
  })

  it('保留活动空思考块、多段正文稳定 key、正文后接思考的尾部状态及同步展开 Think 面板', () => {
    // 1) 刚开启尚未收到文本的活跃思考块仍保留为独立 Think 过程行。
    const emptyActiveReasoning = [
      {
        type: 'assistant' as const,
        seq: 10,
        latestSeq: 10,
        revision: 1,
        turn: 1,
        step: 1,
        time: 1_700_000_000_100,
        status: 'streaming' as const,
        text: '',
        blocks: [{ type: 'reasoning' as const, index: 0, text: '', complete: false }],
      },
    ]
    const emptyRows = buildVisibleConversationRows(emptyActiveReasoning, new Map(), new Set())
    expect(emptyRows).toHaveLength(1)
    expect(emptyRows[0]?.kind).toBe('assistant-reasoning')
    if (emptyRows[0]?.kind === 'assistant-reasoning') {
      expect(emptyRows[0].active).toBe(true)
    }

    // 2) 首段正文后追加已结束的思考块且仍处于 streaming/interrupted 时，尾部补充状态行且首段正文 key 稳定不变。
    const baseTextItem = {
      type: 'assistant' as const,
      seq: 20,
      latestSeq: 20,
      revision: 1,
      turn: 1,
      step: 1,
      time: 1_700_000_000_200,
      status: 'streaming' as const,
      text: '第一段正文',
      blocks: [{ type: 'text' as const, index: 0, text: '第一段正文', complete: true }],
    }
    const firstKey = buildVisibleConversationRows([baseTextItem], new Map(), new Set())[0]?.key

    const withReasoningAndText = {
      ...baseTextItem,
      blocks: [
        { type: 'text' as const, index: 0, text: '第一段正文', complete: true },
        { type: 'reasoning' as const, index: 1, text: '中间思考', complete: true },
        { type: 'text' as const, index: 2, text: '第二段正文', complete: false },
      ],
    }
    const multiRows = buildVisibleConversationRows([withReasoningAndText], new Map(), new Set())
    expect(multiRows.map(row => row.kind)).toEqual([
      'assistant-text',
      'assistant-reasoning',
      'assistant-text',
    ])
    expect(multiRows[0]?.key).toBe(firstKey)

    const tailReasoningStreaming = {
      ...baseTextItem,
      blocks: [
        { type: 'text' as const, index: 0, text: '第一段正文', complete: true },
        { type: 'reasoning' as const, index: 1, text: '等待下一步输出', complete: true },
      ],
    }
    const streamingTailRows = buildVisibleConversationRows(
      [tailReasoningStreaming],
      new Map(),
      new Set(),
    )
    expect(streamingTailRows.map(row => row.kind)).toEqual([
      'assistant-text',
      'assistant-reasoning',
      'assistant-status',
    ])

    const interruptedTailRows = buildVisibleConversationRows(
      [{ ...tailReasoningStreaming, status: 'interrupted' as const }],
      new Map(),
      new Set(),
    )
    expect(interruptedTailRows.map(row => row.kind)).toEqual([
      'assistant-text',
      'assistant-reasoning',
      'assistant-status',
    ])

    // 3) 点击 Think 摘要栏同步展开并立刻渲染内部正文，无空帧闪烁。
    const { container } = render(
      <ConversationView
        history={[
          event('assistant/message', 1, {
            turn: 1,
            message: {
              content: [{ type: 'reasoning', text: '第一行预览\n\n第二行详细推导内容' }],
            },
          }),
        ]}
        running
      />,
    )
    const summary = container.querySelector('[data-thinking-disclosure] > summary')!
    expect(screen.queryByText('第二行详细推导内容')).toBeNull()
    fireEvent.click(summary)
    expect(screen.getByText('第二行详细推导内容')).toBeTruthy()
  })
})
