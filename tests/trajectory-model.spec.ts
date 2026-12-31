/**
 * 会话执行轨迹投影模型单元测试（运行在 Vitest Node 进程）：
 * 验证工具参数原样保留、调用时刻 Schema 绑定、嵌套 PTC 子调用错误状态、
 * 流式消息原位结算与首字时间读取、压缩/用户/插件消息分类及失败重试记录保留。
 * 本测试文件仅运行纯内存事件投影，不持有外部资源。
 */
import { describe, expect, it } from 'vitest'
import {
  projectTrace,
  traceDuration,
} from '../src/renderer/src/features/trajectory/trajectory-model.ts'

function traceEvent(type: string, seq: number, time: number, data: unknown) {
  return { type, seq, time, data }
}

describe('轨迹原始事件投影与耗时计算', () => {
  it('保留完整大参数、当时工具 Schema 与 PTC 嵌套子调用错误结果', () => {
    const bulkyArgs = JSON.stringify({ text: '长参数'.repeat(5000) })
    const records = projectTrace([
      traceEvent('turn/start', 1, 10, { turn: 2 }),
      traceEvent('step/start', 2, 20, { turn: 2, step: 3 }),
      traceEvent('request/header', 3, 25, {
        header: { tools: [{ name: 'run_code', parameters: { type: 'object' } }] },
      }),
      traceEvent('tool/call', 4, 30, {
        turn: 2,
        step: 3,
        callId: '父',
        name: 'run_code',
        arguments: bulkyArgs,
      }),
      traceEvent('tool/ptc-dispatch-start', 5, 40, {
        parentCallId: '父',
        subCallId: '子',
        name: 'read',
        arguments: { path: 'a' },
      }),
      traceEvent('tool/ptc-dispatch', 6, 50, {
        parentCallId: '父',
        subCallId: '子',
        name: 'read',
        content: [{ type: 'text', text: '失败详情' }],
        isError: true,
      }),
      traceEvent('tool/result', 7, 60, {
        message: { source: { callId: '父' }, content: [{ type: 'text', text: '完成' }] },
      }),
    ])[0]!.records

    expect(records[0]?.input).toBe(bulkyArgs)
    expect(records[0]?.schema).toContain('parameters')
    expect(traceDuration(records[0]!)).toBe(30)
    expect(records[1]).toMatchObject({
      parentCallId: '父',
      callId: '子',
      status: 'error',
      output: '失败详情',
      schema: null,
    })
  })

  it('原位合并流式增量与最终消息、提取首字时间，缺失起点时不虚构总耗时', () => {
    const streamingPrefix = [
      traceEvent('turn/start', 1, 100, { turn: 1 }),
      traceEvent('step/start', 2, 110, { turn: 1, step: 1 }),
      traceEvent('assistant/chunk', 3, 140, {
        turn: 1,
        step: 1,
        chunk: { type: 'text-delta', index: 0, text: '回答' },
      }),
    ]
    expect(projectTrace(streamingPrefix, true)[0]?.records[0]).toMatchObject({
      status: 'running',
      endedAt: null,
      firstTokenAt: 140,
    })

    const completedMessage = traceEvent('assistant/message', 4, 200, {
      turn: 1,
      step: 1,
      message: { content: [{ type: 'text', text: '回答完成' }] },
      stream: [{ type: 'text-chunks', time0: 140, index: 0, dt: [], texts: ['回答完成'] }],
      usage: { inputTokens: 15, outputTokens: 5 },
    })

    const settledRecords = projectTrace([...streamingPrefix, completedMessage])[0]!.records
    expect(settledRecords).toHaveLength(1)
    expect(settledRecords[0]).toMatchObject({
      output: '回答完成',
      usage: { input: 15, output: 5 },
      firstTokenAt: 140,
      status: 'complete',
    })
    expect(traceDuration(settledRecords[0]!)).toBe(90)

    const standaloneMessage = projectTrace([completedMessage])[0]!.records[0]!
    expect(standaloneMessage.firstTokenAt).toBe(140)
    expect(traceDuration(standaloneMessage)).toBeNull()
  })

  it('区分轮次外压缩、用户输入与插件上下文，未返回结果的工具标为 interrupted', () => {
    const turns = projectTrace(
      [
        traceEvent('compaction/summary', 1, 10, { summary: [{ type: 'text', text: '压缩摘要' }] }),
        traceEvent('turn/start', 2, 20, { turn: 1 }),
        traceEvent('user/message', 3, 30, {
          source: { kind: 'user' },
          content: [{ type: 'text', text: '提问' }],
        }),
        traceEvent('user/message', 4, 35, {
          source: { kind: 'plugin' },
          content: [{ type: 'text', text: '上下文' }],
        }),
        traceEvent('tool/call', 5, 40, { callId: '一', name: 'read', arguments: '{}' }),
        traceEvent('turn/end', 6, 50, { turn: 1 }),
      ],
      true,
    )

    expect(turns[0]?.records[0]?.kind).toBe('compaction')
    expect(turns[1]?.records.map(entry => entry.kind)).toEqual(['input', 'context', 'tool'])
    expect(turns[1]?.records[2]).toMatchObject({ status: 'interrupted', endedAt: null })
  })

  it('保留同一步骤内的中断尝试记录并解包 tool-result 错误内容', () => {
    const records = projectTrace([
      traceEvent('step/start', 1, 10, { turn: 1, step: 1 }),
      traceEvent('assistant/attempt', 2, 20, {
        turn: 1,
        step: 1,
        stream: [{ type: 'text-chunks', time0: 15, index: 0, texts: ['未完成的输出'], dt: [] }],
      }),
      traceEvent('assistant/message', 3, 30, {
        turn: 1,
        step: 1,
        message: { content: [{ type: 'text', text: '重试完成' }] },
      }),
      traceEvent('tool/call', 4, 40, {
        turn: 1,
        step: 1,
        callId: '调用',
        name: 'read',
        arguments: '{}',
      }),
      traceEvent('tool/result', 5, 50, {
        turn: 1,
        step: 1,
        message: {
          source: { callId: '调用' },
          content: [
            {
              type: 'tool-result',
              isError: true,
              content: [{ type: 'text', text: '文件不存在' }],
            },
          ],
        },
      }),
    ])[0]!.records

    expect(records).toHaveLength(3)
    expect(records[0]).toMatchObject({ status: 'interrupted', output: '未完成的输出' })
    expect(records[1]).toMatchObject({ status: 'complete', output: '重试完成', startedAt: null })
    expect(records[2]).toMatchObject({ status: 'error', output: '文件不存在' })
  })
})
