/**
 * AI 提交方案解析与覆盖率校验单元测试（运行在 Vitest Node 进程）：
 * 验证 `parseGitAiPlan` 对全量覆盖、去重、非法提交消息、未知字段与尺寸上限的严格校验；
 * 纯函数测试，无外部副作用。
 */
import { describe, expect, it } from 'vitest'
import { parseGitAiPlan } from '../src/runtime/workspace/git-ai-plan.ts'

const EXPECTED_IDS = ['change-1', 'change-2', 'change-3']

function serializePlan(batches: unknown, deferred: unknown): string {
  return JSON.stringify({ batches, deferred })
}

describe('AI 提交方案解析与校验', () => {
  it('解析有效的多批次提交与显式延后集合，保留多行提交说明', () => {
    const raw = serializePlan(
      [
        { message: '修复列表滚动', itemIds: ['change-1'] },
        { message: '优化连接面板\n\n调整表单布局', itemIds: ['change-2'] },
      ],
      ['change-3'],
    )

    expect(parseGitAiPlan(raw, EXPECTED_IDS)).toEqual({
      batches: [
        { message: '修复列表滚动', itemIds: ['change-1'] },
        { message: '优化连接面板\n\n调整表单布局', itemIds: ['change-2'] },
      ],
      deferred: ['change-3'],
    })
  })

  it('拦截伪造变更标识、跨区重复分配以及遗漏未覆盖的变更', () => {
    expect(() =>
      parseGitAiPlan(
        serializePlan([{ message: '更新', itemIds: ['change-1', 'forged'] }], []),
        EXPECTED_IDS,
      ),
    ).toThrow('未知或重复')

    expect(() =>
      parseGitAiPlan(
        serializePlan(
          [{ message: '更新', itemIds: ['change-1', 'change-2'] }],
          ['change-2', 'change-3'],
        ),
        EXPECTED_IDS,
      ),
    ).toThrow('未知或重复')

    expect(() =>
      parseGitAiPlan(
        serializePlan([{ message: '更新', itemIds: ['change-1'] }], ['change-2']),
        EXPECTED_IDS,
      ),
    ).toThrow('遗漏')
  })

  it('拒绝非法提交消息、空批次以及批次或顶层附加的未声明字段', () => {
    const invalidMessages = ['', '  ', '含\0空字符', '字'.repeat(6_000)]
    for (const message of invalidMessages) {
      expect(() =>
        parseGitAiPlan(serializePlan([{ message, itemIds: EXPECTED_IDS }], []), EXPECTED_IDS),
      ).toThrow('消息无效')
    }

    expect(() =>
      parseGitAiPlan(serializePlan([{ message: '更新', itemIds: [] }], EXPECTED_IDS), EXPECTED_IDS),
    ).toThrow('不能没有变更')

    expect(() =>
      parseGitAiPlan(
        serializePlan([{ message: '更新', itemIds: EXPECTED_IDS, command: 'git add .' }], []),
        EXPECTED_IDS,
      ),
    ).toThrow('格式无效')

    expect(() =>
      parseGitAiPlan('{"batches":[],"deferred":[],"patch":"bad"}', EXPECTED_IDS),
    ).toThrow('格式无效')
  })

  it('拦截非 JSON、超出 64 KiB 字节上限以及重复或空的输入标识集合', () => {
    expect(() => parseGitAiPlan('不是 JSON', EXPECTED_IDS)).toThrow('不是有效的 JSON')
    expect(() => parseGitAiPlan('x'.repeat(64 * 1024 + 1), EXPECTED_IDS)).toThrow('超过大小上限')
    expect(() => parseGitAiPlan(serializePlan([], EXPECTED_IDS), ['change-1', 'change-1'])).toThrow(
      '待分析变更标识无效',
    )
    expect(() => parseGitAiPlan(serializePlan([], []), [])).toThrow('待分析变更标识无效')
  })

  it('允许模型将全部变更放入 deferred 由用户手动决定', () => {
    expect(parseGitAiPlan(serializePlan([], EXPECTED_IDS), EXPECTED_IDS)).toEqual({
      batches: [],
      deferred: EXPECTED_IDS,
    })
  })
})
