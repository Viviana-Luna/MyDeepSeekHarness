/**
 * Session 重试/等待态、轨迹与轮次终态投影单元测试（运行在 Vitest Node 进程）：
 * 校验模型重试清理、首字与步骤间隙等待、自动压缩失败警告去噪、轨迹视图按 turn 归组与工具耗时配对，
 * 以及 `turn/end` 在错误、输出上限、正常完成和用户中止场景下的常驻行投影；
 * 纯内存测试，无外部副作用。
 */
import { describe, expect, it } from 'vitest'
import { projectConversation, projectTrajectory } from '../src/shared/session-projection.ts'

function makeEvent(
  type: string,
  seq: number,
  time: number,
  data: unknown,
): Record<string, unknown> {
  return { type, seq, time, data }
}

describe('重试与等待状态投影', () => {
  it('llm/retry 清除上一轮尝试的临时推理并展示退避与开始重试状态', () => {
    const events = [
      makeEvent('turn/start', 1, 100, { turn: 12 }),
      makeEvent('step/start', 2, 101, { turn: 12, step: 1 }),
      makeEvent('user/message', 3, 102, {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '重新尝试' }],
      }),
      makeEvent('assistant/chunk', 4, 110, {
        turn: 12,
        step: 1,
        chunk: { type: 'reasoning-delta', index: 0, text: '旧尝试推理' },
      }),
      makeEvent('llm/retry', 5, 120, {
        turn: 12,
        step: 1,
        retryId: '恢复-1',
        retry: 3,
        maxRetries: 5,
        delayMs: 4000,
        failure: { code: 'NETWORK', message: '连接中断' },
      }),
      makeEvent('assistant/chunk', 6, 130, {
        turn: 12,
        step: 1,
        chunk: { type: 'reasoning-delta', index: 0, text: '新尝试推理' },
      }),
    ]

    const waitingAssistant = projectConversation(events.slice(0, -1), { running: true }).find(
      item => item.type === 'assistant',
    )
    expect(waitingAssistant).toMatchObject({
      status: 'waiting',
      retry: { attempt: 3, maxAttempts: 5, nextAt: 4120, started: false, message: '连接中断' },
    })

    const retryStartedEvents = [
      ...events.slice(0, -1),
      makeEvent('llm/retry-started', 6, 4120, { turn: 12, step: 1, retryId: '恢复-1', retry: 3 }),
    ]
    expect(
      projectConversation(retryStartedEvents, { running: true }).find(
        item => item.type === 'assistant',
      ),
    ).toMatchObject({ retry: { started: true } })
    expect(
      projectConversation(retryStartedEvents, { running: false }).some(
        item => item.type === 'assistant' && item.retry,
      ),
    ).toBe(false)

    const recoveredAssistants = projectConversation(events, { running: true }).filter(
      item => item.type === 'assistant',
    )
    expect(recoveredAssistants).toEqual([
      {
        type: 'assistant',
        seq: 6,
        latestSeq: 6,
        time: 130,
        turn: 12,
        step: 1,
        text: '',
        blocks: [{ type: 'reasoning', index: 0, text: '新尝试推理', complete: false }],
        status: 'streaming',
      },
    ])
  })

  it('准确区分首字等待、插件注入上下文、步骤间隙等待以及关闭 step 的中断回复', () => {
    const userSubmitted = [
      makeEvent('turn/start', 1, 100, { turn: 5 }),
      makeEvent('step/start', 2, 101, { turn: 5, step: 1 }),
      makeEvent('user/message', 3, 102, {
        id: '消息-2',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '请回答' }],
      }),
    ]
    expect(projectConversation(userSubmitted)).toHaveLength(1)
    expect(projectConversation(userSubmitted, { running: true }).at(-1)).toEqual({
      type: 'assistant',
      seq: 2,
      latestSeq: 3,
      time: 101,
      turn: 5,
      step: 1,
      text: '',
      status: 'waiting',
    })

    const pluginInjected = projectConversation(
      [
        makeEvent('turn/start', 1, 100, { turn: 5 }),
        makeEvent('step/start', 2, 101, { turn: 5, step: 1 }),
        makeEvent('user/message', 3, 102, {
          source: {
            kind: 'plugin',
            plugin: '@deepseek-ai/dsh-system-prompt',
            form: 'snapshot',
            sections: [{ name: 'sandbox:policy', text: '工作区可写' }],
          },
          content: [{ type: 'text', text: '注入内容' }],
        }),
      ],
      { running: true },
    )
    expect(pluginInjected).toEqual([
      {
        type: 'context',
        seq: 3,
        time: 102,
        turn: 5,
        step: 1,
        text: '注入内容',
        status: 'settled',
        role: 'inject',
        sourceLabel: '@deepseek-ai/dsh-system-prompt',
        form: 'snapshot',
        summary: null,
        sections: [{ name: 'sandbox:policy', text: '工作区可写' }],
      },
    ])

    const beforeFirstStep = [
      makeEvent('turn/start', 1, 100, { turn: 5 }),
      makeEvent('user/message', 2, 101, {
        source: { kind: 'user' },
        content: [{ type: 'text', text: '请回答' }],
      }),
    ]
    expect(projectConversation(beforeFirstStep, { running: true }).at(-1)).toMatchObject({
      type: 'assistant',
      status: 'waiting',
      turn: 5,
      step: null,
    })

    const duringToolCall = [
      ...beforeFirstStep,
      makeEvent('step/start', 3, 102, { turn: 5, step: 1 }),
      makeEvent('tool/call', 4, 103, {
        turn: 5,
        step: 1,
        callId: 'a',
        name: 'read',
        arguments: {},
      }),
    ]
    expect(
      projectConversation(duringToolCall, { running: true }).filter(
        item => item.type === 'assistant' && item.status === 'waiting',
      ),
    ).toHaveLength(0)

    const betweenSteps = [
      ...duringToolCall,
      makeEvent('tool/result', 5, 104, { turn: 5, step: 1, callId: 'a', result: '完成' }),
      makeEvent('step/end', 6, 105, { turn: 5, step: 1 }),
    ]
    expect(projectConversation(betweenSteps, { running: true }).at(-1)).toMatchObject({
      type: 'assistant',
      status: 'waiting',
      turn: 5,
      step: null,
    })
    expect(
      projectConversation([...betweenSteps, makeEvent('turn/end', 7, 106, { turn: 5 })], {
        running: true,
      }).some(item => item.type === 'assistant' && item.status === 'waiting'),
    ).toBe(false)

    const closedWithoutFinal = projectConversation(
      [
        makeEvent('turn/start', 1, 100, { turn: 6 }),
        makeEvent('step/start', 2, 101, { turn: 6, step: 1 }),
        makeEvent('user/message', 3, 102, { content: [{ type: 'text', text: '继续' }] }),
        makeEvent('assistant/chunk', 4, 110, {
          turn: 6,
          step: 1,
          chunk: { type: 'text-delta', index: 0, text: '半' },
        }),
        makeEvent('assistant/chunk', 5, 120, {
          turn: 6,
          step: 1,
          chunk: { type: 'block-end', index: 0, block: { type: 'text', text: '完整文本' } },
        }),
        makeEvent('step/end', 6, 130, { turn: 6, step: 1 }),
      ],
      { running: true },
    )
    expect(closedWithoutFinal.at(-1)).toMatchObject({
      type: 'assistant',
      latestSeq: 5,
      text: '完整文本',
      status: 'interrupted',
    })
  })
})

describe('上下文压缩失败告警投影', () => {
  it('仅保留自动压缩真实失败警告，忽略已取消及手动命令触发的压缩失败', () => {
    const projected = projectConversation([
      makeEvent('compaction/end', 1, 10, {
        turn: 1,
        error: '不支持参数',
        failure: { code: 'UNSUPPORTED_OPTION' },
      }),
      makeEvent('compaction/end', 2, 20, {
        turn: 1,
        error: '已取消',
        failure: { code: 'ABORTED' },
      }),
      makeEvent('compaction/end', 3, 30, {
        turn: null,
        sourceCommandId: '手动',
        error: '失败',
      }),
    ])

    expect(projected).toEqual([
      expect.objectContaining({
        type: 'warning',
        message: '上下文压缩失败：不支持参数',
        code: 'UNSUPPORTED_OPTION',
      }),
    ])
  })
})

describe('轨迹投影', () => {
  it('对乱序记录按 turn 归组并准确配对工具调用、失败结果与耗时统计', () => {
    const rawLog = {
      records: [
        { type: 'event', event: makeEvent('turn/end', 7, 250, { turn: 2 }) },
        {
          type: 'event',
          event: makeEvent('tool/result', 5, 190, {
            turn: 2,
            message: {
              source: { callId: 'call-2' },
              content: [
                {
                  type: 'tool-result',
                  isError: true,
                  content: [{ type: 'text', text: '没有权限' }],
                },
              ],
            },
          }),
        },
        { type: 'event', event: makeEvent('turn/start', 1, 100, { turn: 2 }) },
        {
          type: 'event',
          event: makeEvent('user/message', 2, 110, { content: [{ type: 'text', text: '执行' }] }),
        },
        {
          type: 'event',
          event: makeEvent('tool/call', 4, 150, {
            turn: 2,
            callId: 'call-2',
            name: 'bash',
            arguments: 'pwd',
          }),
        },
        {
          type: 'event',
          event: makeEvent('assistant/message', 6, 210, {
            turn: 2,
            message: { content: [{ type: 'text', text: '执行失败' }] },
          }),
        },
      ],
    }

    expect(projectTrajectory(rawLog)).toEqual([
      {
        turn: 2,
        startTime: 100,
        endTime: 250,
        duration: 150,
        calls: 1,
        entries: [
          { kind: 'input', seq: 2, time: 110, text: '执行' },
          {
            kind: 'tool',
            seq: 4,
            time: 150,
            callId: 'call-2',
            name: 'bash',
            summary: 'bash：pwd',
            argumentsText: 'pwd',
            resultSummary: '失败：没有权限',
            resultText: '没有权限',
            endTime: 190,
            duration: 40,
            isError: true,
          },
          { kind: 'model', seq: 6, time: 210, text: '执行失败' },
        ],
      },
    ])
  })

  it('忽略缺少 turn 归属的孤立事件和未配对的工具结果', () => {
    const projected = projectTrajectory([
      makeEvent('user/message', 1, 100, { content: [{ type: 'text', text: '孤立消息' }] }),
      makeEvent('tool/result', 2, 110, { message: { source: { callId: 'missing' } } }),
    ])

    expect(projected).toEqual([])
  })
})

describe('轮次终态失败与告警行投影', () => {
  it('将 turn/end 携带的错误详情投影为带错误码的常驻错误行', () => {
    const items = projectConversation([
      makeEvent('turn/start', 1, 1_000, { turn: 1 }),
      makeEvent('user/message', 2, 1_100, { turn: 1, content: [{ type: 'text', text: '跑一下' }] }),
      makeEvent('turn/end', 3, 1_900, {
        turn: 1,
        reason: {
          kind: 'error',
          error: { message: '模型请求失败：连接超时', code: 'LLM_TIMEOUT' },
        },
      }),
    ])

    expect(items.find(item => item.type === 'error')).toMatchObject({
      type: 'error',
      seq: 3,
      turn: 1,
      message: '模型请求失败：连接超时',
      code: 'LLM_TIMEOUT',
    })
  })

  it('准确区分输出上限警告、正常结束、用户中止以及缺失详情的兜底失败文案', () => {
    const maxTokensItems = projectConversation([
      makeEvent('turn/start', 1, 1_000, { turn: 1 }),
      makeEvent('turn/end', 2, 1_100, { turn: 1, reason: { kind: 'max-tokens' } }),
    ])
    expect(maxTokensItems).toMatchObject([
      { type: 'warning', turn: 1, message: expect.stringContaining('输出上限') },
    ])

    const completedItems = projectConversation([
      makeEvent('turn/start', 1, 1_000, { turn: 1 }),
      makeEvent('turn/end', 2, 1_100, { turn: 1, reason: { kind: 'completed' } }),
    ])
    expect(completedItems.some(item => item.type === 'error')).toBe(false)

    const abortedItems = projectConversation([
      makeEvent('turn/start', 1, 1_000, { turn: 1 }),
      makeEvent('turn/end', 2, 1_100, { turn: 1, reason: { kind: 'aborted', reason: 'user' } }),
    ])
    expect(abortedItems.some(item => item.type === 'error')).toBe(false)

    const fallbackErrorItems = projectConversation([
      makeEvent('turn/start', 1, 1_000, { turn: 1 }),
      makeEvent('turn/end', 2, 1_100, { turn: 1, reason: { kind: 'error', error: {} } }),
    ])
    expect(fallbackErrorItems.find(item => item.type === 'error')).toMatchObject({
      message: '本轮运行失败',
    })
  })
})
