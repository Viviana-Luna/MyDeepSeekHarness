/**
 * 对话流状态投影与渲染单元测试（运行在 Vitest jsdom 环境）：
 * 校验分页或重连截断历史下的运行态推导、模型重试提示切换、中断标记保留与消息原位结算；
 * 每个用例后清理挂载的 DOM 视图。
 */
// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { ConversationView } from '../src/renderer/src/features/conversation/ConversationView.tsx'
import {
  projectConversation,
  type CanonicalSessionEvent,
} from '../src/shared/session-projection.ts'

function makeSessionEvent(type: string, seq: number, data: unknown): CanonicalSessionEvent {
  return {
    type,
    seq,
    time: 1_700_000_000_000 + seq * 100,
    data,
  }
}

const STREAMING_REASONING_CHUNK = makeSessionEvent('assistant/chunk', 104.5, {
  turn: 12,
  step: 79,
  chunk: { type: 'reasoning-delta', index: 0, text: '正在核对检查结果' },
})

function queryActiveThinkingDisclosure(): Element | null {
  return document.querySelector('[data-thinking-disclosure][data-active="true"]')
}

afterEach(cleanup)

describe('分页截断与重连场景下的回复状态渲染', () => {
  it.each([
    {
      scenario: '尾页仅含步骤开始与分片而缺少 turn/start',
      events: [
        makeSessionEvent('step/start', 104, { turn: 12, step: 79 }),
        STREAMING_REASONING_CHUNK,
      ],
    },
    {
      scenario: '断线重连后只收到当前尝试的增量分片',
      events: [STREAMING_REASONING_CHUNK],
    },
    {
      scenario: '尾页从前一步完整回复衔接进入下一步流式分片',
      events: [
        makeSessionEvent('assistant/message', 100, {
          turn: 12,
          step: 78,
          message: { content: [{ type: 'reasoning', text: '先检查已有结果' }] },
        }),
        makeSessionEvent('step/end', 101, { turn: 12, step: 78 }),
        makeSessionEvent('step/start', 104, { turn: 12, step: 79 }),
        STREAMING_REASONING_CHUNK,
      ],
    },
  ])('$scenario 时维持流式运行态且不误报已停止', ({ events }) => {
    const projected = projectConversation(events, { running: true })
    expect(projected.at(-1)).toMatchObject({
      type: 'assistant',
      turn: 12,
      step: 79,
      status: 'streaming',
    })

    render(<ConversationView history={events} running />)
    expect(screen.queryByText('回复已停止')).toBeNull()
    expect(queryActiveThinkingDisclosure()).toBeTruthy()
  })

  it('无 turn/start 时正确展示重试等待状态，新分片到达后切回活跃输出', () => {
    const retryingHistory = [
      makeSessionEvent('step/start', 100, { turn: 12, step: 79 }),
      makeSessionEvent('user/message', 101, {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '继续检查' }],
      }),
      makeSessionEvent('llm/retry', 102, {
        turn: 12,
        step: 79,
        retryId: '重试-1',
        retry: 1,
        maxRetries: 5,
        delayMs: 4000,
        failure: { code: 'NETWORK', message: '连接中断' },
      }),
    ]

    const view = render(<ConversationView history={retryingHistory} running />)
    expect(screen.getByRole('status').textContent).toContain('正在重试请求（1 / 5）')
    expect(screen.queryByText('回复已停止')).toBeNull()

    view.rerender(
      <ConversationView history={[...retryingHistory, STREAMING_REASONING_CHUNK]} running />,
    )
    expect(document.querySelector('[data-model-retry]')).toBeNull()
    expect(screen.queryByText('回复已停止')).toBeNull()
    expect(queryActiveThinkingDisclosure()).toBeTruthy()
  })

  it('运行结束、步骤关闭、轮次中止或跨入新步骤时均将残片标记为中断态', () => {
    const interruptedFixtures: readonly [events: CanonicalSessionEvent[], running: boolean][] = [
      [[STREAMING_REASONING_CHUNK], false],
      [
        [STREAMING_REASONING_CHUNK, makeSessionEvent('step/end', 105, { turn: 12, step: 79 })],
        true,
      ],
      [
        [
          STREAMING_REASONING_CHUNK,
          makeSessionEvent('turn/end', 105, { turn: 12, reason: { kind: 'aborted' } }),
        ],
        true,
      ],
      [
        [STREAMING_REASONING_CHUNK, makeSessionEvent('step/start', 105, { turn: 12, step: 80 })],
        true,
      ],
    ]

    for (const [events, running] of interruptedFixtures) {
      expect(projectConversation(events, { running }).at(-1)).toMatchObject({
        type: 'assistant',
        status: 'interrupted',
      })
    }

    const view = render(<ConversationView history={[STREAMING_REASONING_CHUNK]} running />)
    view.rerender(<ConversationView history={[STREAMING_REASONING_CHUNK]} running={false} />)
    expect(screen.getByText('回复已停止')).toBeTruthy()
    expect(queryActiveThinkingDisclosure()).toBeNull()
  })

  it('完整回复事件到达后原位结算为单条已落盘消息，且尊重核心下发的 interrupted 标记', () => {
    const finalMessage = makeSessionEvent('assistant/message', 105, {
      turn: 12,
      step: 79,
      message: { content: [{ type: 'text', text: '检查完成' }] },
    })

    const view = render(<ConversationView history={[STREAMING_REASONING_CHUNK]} running />)
    view.rerender(<ConversationView history={[STREAMING_REASONING_CHUNK, finalMessage]} running />)
    expect(screen.getByText('检查完成')).toBeTruthy()
    expect(screen.queryByText('回复已停止')).toBeNull()
    expect(document.querySelectorAll('[data-message-status="settled"]')).toHaveLength(1)

    const interruptedFinal: CanonicalSessionEvent = {
      ...finalMessage,
      data: { ...(finalMessage.data as Record<string, unknown>), interrupted: true },
    }
    view.rerender(
      <ConversationView history={[STREAMING_REASONING_CHUNK, interruptedFinal]} running />,
    )
    expect(screen.getByText('回复已停止')).toBeTruthy()
  })
})
