/**
 * AI 提交方案文本接收器单元测试（运行在 Vitest Node 进程）：
 * 校验 `GitAiPlanOutput` 对权威完整块替换、UTF-8 字节预算、跨分片 UTF-16 代理对、
 * 推理正文零读取、块类型与索引约束以及事件/块数上限的精确保护；纯内存测试，无外部副作用。
 */
import { describe, expect, it } from 'vitest'
import { GitAiPlanOutput } from '../packages/desktop-services/src/git-ai-output.ts'
import { MAX_GIT_AI_PLAN_BYTES } from '../src/runtime/workspace/git-ai-plan.ts'

describe('AI 提交方案文本接收器', () => {
  it('block-end 覆盖前置增量，并忽略同一已关闭块的迟到增量与重复关闭', () => {
    const receiver = new GitAiPlanOutput()
    receiver.push({ type: 'text-delta', index: 3, text: '未完成的增量' })
    receiver.push({ type: 'block-end', index: 3, block: { type: 'text', text: '完整方案' } })
    receiver.push({ type: 'text-delta', index: 3, text: '迟到'.repeat(MAX_GIT_AI_PLAN_BYTES) })
    receiver.push({ type: 'block-end', index: 3, block: { type: 'text', text: '重复关闭' } })

    expect(receiver.text()).toBe('完整方案')
  })

  it('兼容仅推送完整块的模型适配器，并严格按 UTF-8 字节数控制上限', () => {
    const maxChineseText = '文'.repeat(Math.floor(MAX_GIT_AI_PLAN_BYTES / 3))
    const withinLimit = new GitAiPlanOutput()
    withinLimit.push({ type: 'block-end', index: 0, block: { type: 'text', text: maxChineseText } })
    expect(withinLimit.text()).toBe(maxChineseText)

    const exceeding = new GitAiPlanOutput()
    expect(() =>
      exceeding.push({
        type: 'block-end',
        index: 0,
        block: { type: 'text', text: `${maxChineseText}文` },
      }),
    ).toThrow('方案文本超过大小上限（64 KiB）')
  })

  it('对每次增量即时执行字节上限校验，不等待完整块截断', () => {
    const receiver = new GitAiPlanOutput()
    const boundaryText = 'x'.repeat(MAX_GIT_AI_PLAN_BYTES)

    receiver.push({ type: 'text-delta', index: 0, text: boundaryText })
    expect(() => receiver.push({ type: 'text-delta', index: 0, text: '文' })).toThrow('大小上限')
    expect(receiver.text()).toBe(boundaryText)
  })

  it('跨分片且夹杂空分片的 UTF-16 代理对不会在上限边缘多计 UTF-8 字节', () => {
    const receiver = new GitAiPlanOutput()
    const prefix = 'x'.repeat(MAX_GIT_AI_PLAN_BYTES - 4)

    receiver.push({ type: 'text-delta', index: 0, text: `${prefix}\ud83d` })
    receiver.push({ type: 'text-delta', index: 0, text: '' })
    receiver.push({ type: 'text-delta', index: 0, text: '\ude00' })

    const assembled = receiver.text()
    expect(assembled).toBe(`${prefix}😀`)
    expect(Buffer.byteLength(assembled, 'utf8')).toBe(MAX_GIT_AI_PLAN_BYTES)
    expect(() => receiver.push({ type: 'text-delta', index: 0, text: 'a' })).toThrow('大小上限')
  })

  it('推理块仅记录索引而不触发推理增量或完整正文的 getter', () => {
    const receiver = new GitAiPlanOutput()
    receiver.push({
      type: 'reasoning-delta',
      index: 0,
      get text() {
        throw new Error('不应读取推理增量')
      },
    })
    receiver.push({
      type: 'block-end',
      index: 0,
      block: {
        type: 'reasoning',
        get text() {
          throw new Error('不应读取推理正文')
        },
      },
    })
    receiver.push({ type: 'text-delta', index: 2, text: '方案' })

    expect(receiver.text()).toBe('方案')
  })

  it('仅包含推理块而缺少方案文本块时拒绝提取正文', () => {
    const receiver = new GitAiPlanOutput()
    receiver.push({ type: 'reasoning-delta', index: 0, text: '推理' })

    expect(() => receiver.text()).toThrow('唯一文本方案')
  })

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 0.5])(
    '拒绝非法内容块索引 %s',
    invalidIndex => {
      const receiver = new GitAiPlanOutput()

      expect(() => receiver.push({ type: 'text-delta', index: invalidIndex, text: '{}' })).toThrow(
        '唯一文本方案',
      )
    },
  )

  it('拦截工具调用块、多文本块、同索引跨类型混用以及方案之后追加的新推理块', () => {
    const receiver = new GitAiPlanOutput()
    expect(() => receiver.push({ type: 'block-start', index: 0, blockType: 'tool-call' })).toThrow(
      '唯一文本方案',
    )

    receiver.push({ type: 'text-delta', index: 0, text: '{}' })
    expect(() => receiver.push({ type: 'text-delta', index: 1, text: '{}' })).toThrow(
      '唯一文本方案',
    )
    expect(() => receiver.push({ type: 'reasoning-delta', index: 0, text: '混用' })).toThrow(
      '唯一文本方案',
    )
    expect(() => receiver.push({ type: 'reasoning-delta', index: 1, text: '迟到' })).toThrow(
      '唯一文本方案',
    )
  })

  it('对空增量事件总数设置独立硬上限以防范事件洪泛', () => {
    const receiver = new GitAiPlanOutput()
    for (let count = 0; count < 128 * 1024; count += 1) {
      receiver.push({ type: 'text-delta', index: 0, text: '' })
    }

    expect(() => receiver.push({ type: 'text-delta', index: 0, text: '' })).toThrow('过多流式事件')
  })

  it('对推理块索引总数设置独立硬上限以防止状态表无限膨胀', () => {
    const receiver = new GitAiPlanOutput()
    for (let index = 0; index < 4096; index += 1) {
      receiver.push({ type: 'block-start', index, blockType: 'reasoning' })
    }

    expect(() =>
      receiver.push({ type: 'block-start', index: 4096, blockType: 'reasoning' }),
    ).toThrow('过多内容块')
  })
})
