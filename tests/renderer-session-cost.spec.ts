/**
 * 会话费用投影与格式化单元测试（运行在 Vitest Node 环境）：
 * 覆盖多形态费用字段解析、无单位裸数字拦截以及币种/Credits 文本格式化契约。
 * 纯函数单元测试，不持有外部资源。
 */
import { describe, expect, it } from 'vitest'
import { formatSessionCost, projectSessionCost } from '../src/renderer/src/domain/session-cost.ts'

describe('会话费用投影', () => {
  it('解析带明确币种的估算与精确累计费用', () => {
    expect(
      projectSessionCost({
        cost: { amount: 0.86, currency: 'cny', estimated: true },
      }),
    ).toEqual({ amount: 0.86, unit: 'CNY', estimated: true })

    expect(
      projectSessionCost({
        tokenUsage: { costUsd: 0.42, exact: true },
      }),
    ).toEqual({ amount: 0.42, unit: 'USD', estimated: false })
  })

  it('支持 Credits 计量，但拒绝缺少币种或单位的裸数字费用', () => {
    expect(projectSessionCost({ sessionCost: { credits: 12.5 } })).toEqual({
      amount: 12.5,
      unit: 'Credits',
      estimated: false,
    })

    expect(projectSessionCost({ cost: 0.86 })).toBeNull()
    expect(projectSessionCost({ cost: { amount: 0.86 } })).toBeNull()
  })

  it('格式化费用字符串时保留计量单位与数值', () => {
    expect(formatSessionCost({ amount: 12.5, unit: 'Credits', estimated: false })).toBe(
      '12.5 Credits',
    )
    expect(formatSessionCost({ amount: 0.42, unit: 'USD', estimated: false })).toContain('0.42')
  })
})
