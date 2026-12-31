/**
 * 双向统一子代理状态卡片前端渲染与交互单测：
 * 验证同时呈现 ACP 子代理与原生子代理卡片、展开查看过程与结果、以及手动点击中止按钮回调。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SubagentRunCards } from '../src/renderer/src/features/orchestration/SubagentRunCards.tsx'
import type { OrchestratedSubagentRun } from '../src/shared/multi-agent.ts'

afterEach(() => {
  cleanup()
})

describe('SubagentRunCards 统一观测与中止', () => {
  it('展示双方向子代理卡片、展开过程与结果，并触发手动中止回调', () => {
    const onCancel = vi.fn()
    const runs: OrchestratedSubagentRun[] = [
      {
        runId: 'run-1',
        parentSessionId: 'sess-main',
        parentEngine: 'native',
        direction: 'native-to-acp',
        targetEngine: 'acp',
        targetLabel: 'Antigravity',
        label: '审查 PR 变更',
        prompt: '审阅登录模块边界条件',
        status: 'running',
        depth: 1,
        startedAt: Date.now() - 5_000,
        transcript: [
          { id: 's1', kind: 'status', title: '连接 Antigravity…', timestamp: Date.now() - 4_000 },
        ],
      },
      {
        runId: 'run-2',
        parentSessionId: 'sess-main',
        parentEngine: 'acp',
        direction: 'acp-to-native',
        targetEngine: 'native',
        targetLabel: 'standard · deepseek-reasoner',
        label: '编写单元测试',
        prompt: '补齐边界用例',
        status: 'completed',
        depth: 1,
        startedAt: Date.now() - 20_000,
        endedAt: Date.now() - 2_000,
        resultSummary: '已新增 6 条单测并全部通过。',
        fullOutput: '详细输出：全部 6 条 Vitest 用例通过。',
        transcript: [
          {
            id: 's2',
            kind: 'status',
            title: '开始执行原生子代理轮次…',
            timestamp: Date.now() - 18_000,
          },
        ],
      },
    ]

    render(<SubagentRunCards explicitRuns={runs} onExplicitCancel={onCancel} />)

    expect(screen.getByText('ACP 子代理')).toBeTruthy()
    expect(screen.getByText('原生子代理')).toBeTruthy()
    expect(screen.getByText('Antigravity')).toBeTruthy()
    expect(screen.getByText('已新增 6 条单测并全部通过。')).toBeTruthy()

    // 展开已完成卡片查看完整结果
    fireEvent.click(screen.getByRole('button', { name: /编写单元测试/u }))
    expect(screen.getByText(/详细输出：全部 6 条 Vitest 用例通过/u)).toBeTruthy()

    // 点击运行中卡片的手动中止按钮
    fireEvent.click(screen.getByRole('button', { name: /中止子代理 审查 PR 变更/u }))
    expect(onCancel).toHaveBeenCalledWith('run-1')
  })
})
