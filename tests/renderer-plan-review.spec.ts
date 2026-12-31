/**
 * 计划审阅识别单元测试（运行在 Vitest Node 环境）：
 * 覆盖从原始 Session 日志恢复长计划正文，以及过滤不完整计划审阅意图回退普通问答流程的边界契约。
 * 仅使用内存投影数据，不持有外部资源。
 */
import { describe, expect, it } from 'vitest'
import { planFromTool, planReviewOf } from '../src/renderer/src/features/plan/plan-review.ts'
import { projectConversation } from '../src/shared/session-projection.ts'

function buildLongPlanMarkdown(repeatCount: number) {
  const section = '| 时间 | 活动 |\n| --- | --- |\n| 上午 | 徒步 |\n\n```text\n记录\n```\n'
  return `# 长计划\n\n${section.repeat(repeatCount)}`
}

function projectPlanExitTool(planMarkdown: string) {
  const entries = projectConversation([
    {
      type: 'tool/call',
      seq: 1,
      time: 1,
      data: {
        turn: 1,
        callId: '调用-1',
        name: 'exit_plan_mode',
        arguments: JSON.stringify({ plan: planMarkdown }),
      },
    },
  ])
  const toolItem = entries.find(entry => entry.type === 'tool')
  if (!toolItem || toolItem.type !== 'tool') {
    throw new Error('预期投影结果包含工具调用条目')
  }
  return toolItem
}

function createBasePlanQuestion() {
  return {
    id: '问题',
    question: '请审阅',
    detail: '# 计划',
    options: [{ label: 'Approve' }],
    intent: { kind: 'plan-review' as const, approve: 'Approve' },
  }
}

describe('计划文档与审阅识别', () => {
  it('可从原始 Session 日志完整还原长计划正文，并拒绝残缺参数或其他工具', () => {
    const markdown = buildLongPlanMarkdown(500)
    const toolItem = projectPlanExitTool(markdown)

    expect(planFromTool(toolItem)).toBe(markdown)
    expect(planFromTool({ ...toolItem, argumentsText: '{不完整' })).toBeNull()
    expect(planFromTool({ ...toolItem, name: '其他工具' })).toBeNull()
  })

  it('仅接受完整的单选计划审阅请求，不满足条件时交回普通问答流程', () => {
    const validQuestion = createBasePlanQuestion()
    expect(
      planReviewOf({ kind: 'question', key: '请求', questions: [validQuestion] }),
    ).not.toBeNull()

    const invalidVariants = [
      { ...validQuestion, multiSelect: true },
      { ...validQuestion, detail: '' },
      { ...validQuestion, options: [{ label: '其他' }] },
    ]
    for (const candidate of invalidVariants) {
      expect(planReviewOf({ kind: 'question', key: '请求', questions: [candidate] })).toBeNull()
    }
  })
})
