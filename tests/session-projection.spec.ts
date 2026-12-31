/**
 * Session 事件规范化与流式对话投影单元测试（运行在 Vitest Node 进程）：
 * 校验历史记录与压缩分片展开、消息/工具摘要投影、流式文本与推理分片合并以及权威最终消息覆盖；
 * 纯内存测试，无外部副作用。
 */
import { describe, expect, it } from 'vitest'
import { normalizeSessionEvents, projectConversation } from '../src/shared/session-projection.ts'

function makeEvent(
  type: string,
  seq: number,
  time: number,
  data: unknown,
): Record<string, unknown> {
  return { type, seq, time, data }
}

describe('Session 事件规范化', () => {
  it('兼容旧版 history 包装，按 seq 升序排重并跳过损坏记录', () => {
    const rawHistory = {
      events: [
        {
          event: makeEvent('assistant/message', 4, 140, {
            message: { content: [{ type: 'text', text: '完成' }] },
          }),
        },
        {
          event: makeEvent('user/message', 2, 120, { content: [{ type: 'text', text: '开始' }] }),
        },
        {
          event: makeEvent('user/message', 2, 121, { content: [{ type: 'text', text: '重复' }] }),
        },
        { event: { type: '损坏', seq: '3', time: 130, data: {} } },
      ],
    }

    expect(normalizeSessionEvents(rawHistory)).toEqual([
      makeEvent('user/message', 2, 120, { content: [{ type: 'text', text: '开始' }] }),
      makeEvent('assistant/message', 4, 140, {
        message: { content: [{ type: 'text', text: '完成' }] },
      }),
    ])
  })

  it('展开分页 event、text-chunks 压缩行以及 chunks 批量事件数组', () => {
    const rawPage = {
      records: [
        { type: 'event', event: makeEvent('turn/start', 1, 100, { turn: 1 }) },
        {
          type: 'chunks',
          event: {
            type: 'text-chunks',
            seq0: 2,
            time0: 105,
            data: { turn: 1, step: 1, index: 0, dt: [2], texts: ['你', '好'] },
          },
        },
        {
          type: 'chunks',
          events: [makeEvent('assistant/chunk', 4, 109, { turn: 1, chunk: { type: 'finish' } })],
        },
      ],
    }

    expect(normalizeSessionEvents(rawPage)).toEqual([
      makeEvent('turn/start', 1, 100, { turn: 1 }),
      makeEvent('assistant/chunk', 2, 105, {
        turn: 1,
        step: 1,
        chunk: { type: 'text-delta', index: 0, text: '你' },
      }),
      makeEvent('assistant/chunk', 3, 107, {
        turn: 1,
        step: 1,
        chunk: { type: 'text-delta', index: 0, text: '好' },
      }),
      makeEvent('assistant/chunk', 4, 109, { turn: 1, chunk: { type: 'finish' } }),
    ])
  })

  it('将 reasoning-chunks 压缩行展开为连续时间戳的 reasoning-delta 事件', () => {
    const rawReasoning = {
      records: [
        {
          type: 'reasoning-chunks',
          seq0: 8,
          time0: 200,
          data: { turn: 2, step: 3, index: 0, dt: [4], texts: ['先检查协议', '再核对事件'] },
        },
      ],
    }

    expect(normalizeSessionEvents(rawReasoning)).toEqual([
      makeEvent('assistant/chunk', 8, 200, {
        turn: 2,
        step: 3,
        chunk: { type: 'reasoning-delta', index: 0, text: '先检查协议' },
      }),
      makeEvent('assistant/chunk', 9, 204, {
        turn: 2,
        step: 3,
        chunk: { type: 'reasoning-delta', index: 0, text: '再核对事件' },
      }),
    ])
  })

  it('面对空值或损坏的压缩记录安全返回空数组', () => {
    expect(normalizeSessionEvents(null)).toEqual([])
    expect(
      normalizeSessionEvents({
        records: [{ type: 'chunks', event: { type: 'text-chunks' } }, 1, null],
      }),
    ).toEqual([])
  })
})

describe('对话流式与块状态投影', () => {
  it('投影用户消息、带推理块的助手消息与工具调用结果，并忽略孤立 chunk 与未知事件', () => {
    const events = [
      makeEvent('turn/start', 1, 100, { turn: 1 }),
      makeEvent('user/message', 2, 110, { content: [{ type: 'text', text: '读取文件' }] }),
      makeEvent('assistant/chunk', 3, 120, { turn: 1, chunk: { type: 'text-delta', text: '重' } }),
      makeEvent('assistant/message', 4, 130, {
        turn: 1,
        message: {
          id: 'assistant-message-4',
          content: [
            { type: 'reasoning', text: '内部推理' },
            { type: 'text', text: '正在读取' },
          ],
        },
      }),
      makeEvent('tool/call', 5, 140, {
        turn: 1,
        callId: 'call-1',
        name: 'read',
        arguments: '{"path":"README.md"}',
      }),
      makeEvent('tool/result', 6, 155, {
        turn: 1,
        message: {
          source: { kind: 'tool', callId: 'call-1' },
          content: [
            { type: 'tool-result', isError: false, content: [{ type: 'text', text: '文件内容' }] },
          ],
        },
      }),
      makeEvent('未来/事件', 7, 160, { anything: true }),
    ]

    expect(projectConversation(events)).toEqual([
      { type: 'user', seq: 2, time: 110, turn: 1, step: null, text: '读取文件', status: 'settled' },
      {
        type: 'assistant',
        seq: 4,
        latestSeq: 4,
        time: 130,
        turn: 1,
        step: null,
        text: '正在读取',
        messageId: 'assistant-message-4',
        blocks: [
          { type: 'reasoning', index: 0, text: '内部推理', complete: true },
          { type: 'text', index: 1, text: '正在读取', complete: true },
        ],
        status: 'settled',
      },
      {
        type: 'tool',
        seq: 5,
        latestSeq: 6,
        time: 140,
        endTime: 155,
        turn: 1,
        callId: 'call-1',
        name: 'read',
        summary: 'README.md',
        argumentsText: '{\n  "path": "README.md"\n}',
        resultText: '文件内容',
        status: 'settled',
        isError: false,
      },
    ])
  })

  it('将同一 turn 与 step 的文本分片、纯推理分片及 block-end 聚合为单条流式回复', () => {
    const textStreaming = projectConversation(
      [
        makeEvent('turn/start', 1, 100, { turn: 3 }),
        makeEvent('step/start', 2, 101, { turn: 3, step: 1 }),
        makeEvent('user/message', 3, 102, {
          id: '消息-1',
          source: { kind: 'user' },
          content: [{ type: 'text', text: '打个招呼' }],
        }),
        makeEvent('assistant/chunk', 4, 110, {
          turn: 3,
          step: 1,
          chunk: { type: 'text-delta', index: 0, text: '你' },
        }),
        makeEvent('assistant/chunk', 5, 120, {
          turn: 3,
          step: 1,
          chunk: { type: 'text-delta', index: 0, text: '好' },
        }),
      ],
      { running: true },
    )
    expect(textStreaming).toEqual([
      { type: 'user', seq: 3, time: 102, turn: 3, step: 1, text: '打个招呼', status: 'settled' },
      {
        type: 'assistant',
        seq: 4,
        latestSeq: 5,
        time: 110,
        turn: 3,
        step: 1,
        text: '你好',
        status: 'streaming',
      },
    ])

    const reasoningStreaming = projectConversation(
      [
        makeEvent('turn/start', 1, 100, { turn: 7 }),
        makeEvent('step/start', 2, 101, { turn: 7, step: 1 }),
        makeEvent('user/message', 3, 102, {
          source: { kind: 'user' },
          content: [{ type: 'text', text: '分析这个问题' }],
        }),
        makeEvent('assistant/chunk', 4, 110, {
          turn: 7,
          step: 1,
          chunk: { type: 'reasoning-delta', index: 0, text: '先检查协议' },
        }),
        makeEvent('assistant/chunk', 5, 120, {
          turn: 7,
          step: 1,
          chunk: { type: 'reasoning-delta', index: 0, text: '，再检查投影。' },
        }),
      ],
      { running: true },
    )
    expect(reasoningStreaming).toEqual([
      {
        type: 'user',
        seq: 3,
        time: 102,
        turn: 7,
        step: 1,
        text: '分析这个问题',
        status: 'settled',
      },
      {
        type: 'assistant',
        seq: 4,
        latestSeq: 5,
        time: 110,
        turn: 7,
        step: 1,
        text: '',
        blocks: [
          { type: 'reasoning', index: 0, text: '先检查协议，再检查投影。', complete: false },
        ],
        status: 'streaming',
      },
    ])

    const completedReasoningBlock = projectConversation(
      [
        makeEvent('turn/start', 1, 100, { turn: 10 }),
        makeEvent('step/start', 2, 101, { turn: 10, step: 1 }),
        makeEvent('assistant/chunk', 3, 110, {
          turn: 10,
          step: 1,
          chunk: { type: 'reasoning-delta', index: 2, text: '不完整' },
        }),
        makeEvent('assistant/chunk', 4, 120, {
          turn: 10,
          step: 1,
          chunk: { type: 'block-end', index: 2, block: { type: 'reasoning', text: '完整推理' } },
        }),
      ],
      { running: true },
    )
    expect(completedReasoningBlock.at(-1)).toMatchObject({
      type: 'assistant',
      latestSeq: 4,
      text: '',
      blocks: [{ type: 'reasoning', index: 2, text: '完整推理', complete: true }],
      status: 'streaming',
    })
  })

  it('最终消息原位覆盖同 step 流式文本、多段交错块或临时推理，并保留中断态纯推理消息', () => {
    const simpleFinal = projectConversation(
      [
        makeEvent('turn/start', 1, 100, { turn: 4 }),
        makeEvent('step/start', 2, 101, { turn: 4, step: 2 }),
        makeEvent('user/message', 3, 102, { content: [{ type: 'text', text: '继续' }] }),
        makeEvent('assistant/chunk', 4, 110, {
          turn: 4,
          step: 2,
          chunk: { type: 'text-delta', index: 0, text: '临时内容' },
        }),
        makeEvent('assistant/message', 5, 130, {
          turn: 4,
          step: 2,
          message: { id: 'assistant-message-5', content: [{ type: 'text', text: '最终内容' }] },
        }),
      ],
      { running: true },
    )
    expect(simpleFinal).toEqual([
      { type: 'user', seq: 3, time: 102, turn: 4, step: 2, text: '继续', status: 'settled' },
      {
        type: 'assistant',
        seq: 4,
        latestSeq: 5,
        time: 130,
        turn: 4,
        step: 2,
        text: '最终内容',
        messageId: 'assistant-message-5',
        status: 'settled',
      },
    ])

    const multiBlockFinal = projectConversation(
      [
        makeEvent('turn/start', 1, 100, { turn: 8 }),
        makeEvent('step/start', 2, 101, { turn: 8, step: 2 }),
        makeEvent('user/message', 3, 102, { content: [{ type: 'text', text: '给出结论' }] }),
        makeEvent('assistant/chunk', 4, 110, {
          turn: 8,
          step: 2,
          chunk: { type: 'reasoning-delta', index: 0, text: '临时推理' },
        }),
        makeEvent('assistant/chunk', 5, 115, {
          turn: 8,
          step: 2,
          chunk: { type: 'text-delta', index: 2, text: '临时回答' },
        }),
        makeEvent('assistant/chunk', 6, 120, {
          turn: 8,
          step: 2,
          chunk: { type: 'reasoning-delta', index: 3, text: '第二段临时推理' },
        }),
        makeEvent('assistant/message', 7, 130, {
          turn: 8,
          step: 2,
          message: {
            content: [
              { type: 'reasoning', index: 99, text: '第一段最终推理' },
              { type: 'tool-call', id: '调用-1', name: 'read', arguments: '{}' },
              { type: 'text', index: 99, text: '最终回答前段' },
              { type: 'reasoning', index: 99, text: '第二段最终推理' },
              { type: 'text', index: 99, text: '最终回答后段' },
            ],
          },
        }),
      ],
      { running: true },
    )
    expect(multiBlockFinal.filter(item => item.type === 'assistant')).toHaveLength(1)
    expect(multiBlockFinal.at(-1)).toEqual({
      type: 'assistant',
      seq: 4,
      latestSeq: 7,
      time: 130,
      turn: 8,
      step: 2,
      text: '最终回答前段\n最终回答后段',
      blocks: [
        { type: 'reasoning', index: 0, text: '第一段最终推理', complete: true },
        { type: 'text', index: 2, text: '最终回答前段', complete: true },
        { type: 'reasoning', index: 3, text: '第二段最终推理', complete: true },
        { type: 'text', index: 4, text: '最终回答后段', complete: true },
      ],
      status: 'settled',
    })

    const strippedReasoningFinal = projectConversation(
      [
        makeEvent('turn/start', 1, 100, { turn: 9 }),
        makeEvent('step/start', 2, 101, { turn: 9, step: 1 }),
        makeEvent('user/message', 3, 102, { content: [{ type: 'text', text: '继续' }] }),
        makeEvent('assistant/chunk', 4, 110, {
          turn: 9,
          step: 1,
          chunk: { type: 'reasoning-delta', index: 0, text: '已流式收到的推理' },
        }),
        makeEvent('assistant/message', 5, 130, {
          turn: 9,
          step: 1,
          message: { content: [{ type: 'text', text: '最终结论' }] },
        }),
      ],
      { running: true },
    )
    expect(strippedReasoningFinal.at(-1)).toEqual({
      type: 'assistant',
      seq: 4,
      latestSeq: 5,
      time: 130,
      turn: 9,
      step: 1,
      text: '最终结论',
      status: 'settled',
    })

    const interruptedReasoningOnly = projectConversation([
      makeEvent('assistant/message', 1, 100, {
        turn: 11,
        step: 1,
        interrupted: true,
        message: {
          id: 'interrupted-assistant-message',
          content: [{ type: 'reasoning', text: '已经完成的部分推理' }],
        },
      }),
    ])
    expect(interruptedReasoningOnly).toEqual([
      {
        type: 'assistant',
        seq: 1,
        latestSeq: 1,
        time: 100,
        turn: 11,
        step: 1,
        text: '',
        blocks: [{ type: 'reasoning', index: 0, text: '已经完成的部分推理', complete: true }],
        status: 'interrupted',
      },
    ])
  })
})
