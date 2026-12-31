// @vitest-environment jsdom

/**
 * 验证 ACP 执行计划停靠条与消息流分流规则：
 * - 纯步骤清单默认收成单行停靠在输入框正上方，展示当前进行中步骤与进度，不随消息流上滚；
 * - 原地更新步骤时保留用户手动展开态，切会话或新轮次计划自动复位为单行折叠；
 * - 发起新一轮用户消息后自动清空旧轮次停靠条，而带 Markdown 正文的计划文档照旧留驻消息流。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { AcpTimelineItem } from '../src/renderer/src/features/acp/acp-types.ts'
import { AcpMessageList } from '../src/renderer/src/features/acp/AcpMessageList.tsx'
import { AcpPlanDock } from '../src/renderer/src/features/acp/AcpPlanDock.tsx'
import {
  findActiveDockPlan,
  isAcpStepOnlyPlan,
  type AcpPlanItem,
} from '../src/renderer/src/features/acp/acp-plan-utils.ts'
import { buildAcpDisplayEntries } from '../src/renderer/src/features/acp/acp-turn-grouping.ts'

afterEach(() => {
  cleanup()
})

function createStepOnlyPlan(overrides?: Partial<AcpPlanItem>): AcpPlanItem {
  return {
    kind: 'plan',
    id: 'plan:steps-1',
    entries: [
      { content: '移除点赞点踩界面与桥接代码', status: 'in_progress', priority: null },
      { content: '清理共享模块与更新单测文档', status: 'pending', priority: null },
      { content: '运行格式化、检查与单元测试', status: 'pending', priority: null },
      { content: '运行真实 Electron 对话验收', status: 'pending', priority: null },
    ],
    updatedAt: 100,
    ...overrides,
  }
}

describe('ACP 执行计划输入框上方停靠条与消息流分流', () => {
  it('纯步骤清单从对话消息流中隐藏且不生成空执行过程，带 Markdown 的方案文档照旧留在对话流', () => {
    const stepPlan = createStepOnlyPlan()
    const docPlan: AcpPlanItem = {
      kind: 'plan',
      id: 'plan:doc-1',
      title: '完整实施方案',
      markdown: '## 目标\n改造执行计划展示。',
      entries: [{ content: '完成文档评审', status: 'in_progress', priority: null }],
      updatedAt: 200,
    }
    expect(isAcpStepOnlyPlan(stepPlan)).toBe(true)
    expect(isAcpStepOnlyPlan(docPlan)).toBe(false)

    const runningTimeline: AcpTimelineItem[] = [
      { kind: 'user', id: 'u-1', text: '把点赞点踩去掉', createdAt: 1 },
      stepPlan,
      { kind: 'assistant', id: 'a-1', text: '正在修改代码…', streaming: true, createdAt: 2 },
    ]
    const runningEntries = buildAcpDisplayEntries(runningTimeline, true)
    expect(runningEntries.some(entry => entry.kind === 'item' && entry.item.kind === 'plan')).toBe(
      false,
    )

    // 轮次仅包含步骤清单与最终答复时，过滤步骤清单后不产生空的 turn-process。
    const settledTimeline: AcpTimelineItem[] = [
      { kind: 'user', id: 'u-1', text: '把点赞点踩去掉', createdAt: 1 },
      stepPlan,
      { kind: 'assistant', id: 'a-1', text: '已经全部改完了。', streaming: false, createdAt: 2 },
    ]
    const settledEntries = buildAcpDisplayEntries(settledTimeline, false)
    expect(settledEntries.map(entry => entry.kind)).toEqual(['item', 'item'])

    render(
      <AcpMessageList
        sessionKey="acp-step-filter"
        items={[
          ...settledTimeline,
          { kind: 'user', id: 'u-2', text: '写方案', createdAt: 3 },
          docPlan,
        ]}
        projectCwd="E:\\Projects\\MyDeepSeekHarness"
        running={false}
      />,
    )
    expect(screen.queryByText('移除点赞点踩界面与桥接代码')).toBeNull()
    expect(screen.getByText('完整实施方案')).toBeTruthy()
  })

  it('仅提取最新一轮的执行计划步骤，开启新一轮用户消息后自动清空旧轮次停靠条', () => {
    const turnOnePlan = createStepOnlyPlan({ id: 'plan:turn-1' })
    const turnOneTimeline: AcpTimelineItem[] = [
      { kind: 'user', id: 'u-1', text: '第一轮任务', createdAt: 1 },
      turnOnePlan,
      { kind: 'assistant', id: 'a-1', text: '第一轮完成', streaming: false, createdAt: 2 },
    ]
    expect(findActiveDockPlan(turnOneTimeline)?.id).toBe('plan:turn-1')

    const turnTwoStarted: AcpTimelineItem[] = [
      ...turnOneTimeline,
      { kind: 'user', id: 'u-2', text: '第二轮新任务', createdAt: 3 },
    ]
    expect(findActiveDockPlan(turnTwoStarted)).toBeNull()

    const turnTwoPlan = createStepOnlyPlan({ id: 'plan:turn-2' })
    expect(findActiveDockPlan([...turnTwoStarted, turnTwoPlan])?.id).toBe('plan:turn-2')
  })

  it('运行中默认收成单行展示当前步骤与进度，点击展开全表，原地更新保留展开态并在全部完成后展示完成摘要', () => {
    const initialPlan = createStepOnlyPlan()
    const { rerender } = render(<AcpPlanDock key="s1:plan:steps-1" plan={initialPlan} running />)

    const toggle = screen.getByRole('button', { name: /执行计划/u })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toContain('移除点赞点踩界面与桥接代码')
    expect(toggle.textContent).toContain('0 / 4')
    expect(document.querySelector('.todo-card__list')).toBeNull()

    // 点击展开后显示完整 4 步与中文状态标签。
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const list = document.querySelector('.todo-card__list')
    expect(list).not.toBeNull()
    expect(list?.querySelectorAll('li')).toHaveLength(4)
    expect(screen.getByText('运行真实 Electron 对话验收')).toBeTruthy()

    // 同一计划原地更新进度时保持展开状态，并正确渲染已完成/进行中/失败/已跳过状态。
    const updatedPlan = createStepOnlyPlan({
      entries: [
        { content: '移除点赞点踩界面与桥接代码', status: 'completed', priority: null },
        { content: '清理共享模块与更新单测文档', status: 'in_progress', priority: null },
        { content: '运行格式化、检查与单元测试', status: 'skipped', priority: null },
        { content: '运行真实 Electron 对话验收', status: 'failed', priority: null },
      ],
      updatedAt: 200,
    })
    rerender(<AcpPlanDock key="s1:plan:steps-1" plan={updatedPlan} running />)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.textContent).toContain('清理共享模块与更新单测文档')
    expect(toggle.textContent).toContain('1 / 4')
    expect(document.querySelector('.todo-card__list li[data-status="completed"]')).not.toBeNull()
    expect(document.querySelector('.todo-card__list li[data-status="in_progress"]')).not.toBeNull()
    expect(document.querySelector('.todo-card__list li[data-status="skipped"]')).not.toBeNull()
    expect(document.querySelector('.todo-card__list li[data-status="failed"]')).not.toBeNull()

    // 全部步骤完成并收起后展示完成摘要与满进度；切换新 plan key 自动恢复默认折叠单行。
    const donePlan = createStepOnlyPlan({
      id: 'plan:steps-2',
      entries: [
        { content: '移除点赞点踩界面与桥接代码', status: 'done', priority: null },
        { content: '清理共享模块与更新单测文档', status: 'done', priority: null },
      ],
      updatedAt: 300,
    })
    rerender(<AcpPlanDock key="s1:plan:steps-2" plan={donePlan} running={false} />)
    const nextToggle = screen.getByRole('button', { name: /执行计划/u })
    expect(nextToggle.getAttribute('aria-expanded')).toBe('false')
    expect(nextToggle.textContent).toContain('全部步骤已完成')
    expect(nextToggle.textContent).toContain('2 / 2')
    expect(document.querySelector('.todo-card__list')).toBeNull()
  })
})
