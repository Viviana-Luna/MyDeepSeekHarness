/**
 * 双向多 Agent 编排子代理在右边栏统一观测与中止单测：
 * 验证跨引擎（原生 → ACP 与 ACP → 原生）编排子代理统一呈现在右边栏「子代理」页签，
 * 展示引擎、模型、摘要，支持点击直达顶栏子代理观察标签页以及二次确认中止。
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrchestrationProvider } from '../src/renderer/src/features/orchestration/OrchestrationProvider.tsx'
import { SubagentsRightPanel } from '../src/renderer/src/features/subagent-watch/SubagentsRightPanel.tsx'
import { SubagentWatchProvider } from '../src/renderer/src/features/subagent-watch/SubagentWatchProvider.tsx'
import {
  DEFAULT_ORCHESTRATION_SETTINGS,
  type OrchestratedSubagentRun,
} from '../src/shared/multi-agent.ts'

const mockStore = vi.hoisted(() => ({
  snapshot: {
    activeView: 'conversation',
    selectedSessionId: 'sess-main',
    selectedProjectId: 'proj-1',
    activeRightIslandId: 'subagents',
    informationCollapsed: false,
    sessions: [{ sessionId: 'sess-main', title: '主会话', running: true }],
    awaitingResponseSessionIds: [] as string[],
    projects: [{ id: 'proj-1', name: '示例项目' }],
  },
  getSnapshot: () => mockStore.snapshot,
  selectedProject: () => ({ id: 'proj-1', name: '示例项目' }),
  setView: vi.fn(),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => mockStore,
}))

afterEach(() => {
  cleanup()
  delete (window as { dshDesktop?: unknown }).dshDesktop
  vi.clearAllMocks()
})

describe('跨引擎编排子代理右边栏统一观测与中止', () => {
  it('展示双方向编排子代理列表、点击打开顶部观察标签并支持二次确认中止', async () => {
    const cancelRun = vi.fn(async () => true)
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

    ;(window as { dshDesktop?: unknown }).dshDesktop = {
      orchestration: {
        readSettings: vi.fn(async () => DEFAULT_ORCHESTRATION_SETTINGS),
        updateSettings: vi.fn(async () => DEFAULT_ORCHESTRATION_SETTINGS),
        listRuns: vi.fn(async () => runs),
        listNativeSubagents: vi.fn(async () => []),
        cancelRun,
        onEvent: vi.fn(() => () => undefined),
      },
    }

    render(
      <OrchestrationProvider>
        <SubagentWatchProvider>
          <SubagentsRightPanel placement="right" visibility="foreground" />
        </SubagentWatchProvider>
      </OrchestrationProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('ACP · Antigravity')).toBeTruthy()
      expect(screen.getByText('原生编排子代理')).toBeTruthy()
      expect(screen.getByText('已新增 6 条单测并全部通过。')).toBeTruthy()
    })

    // 点击运行中子代理停止按钮并确认
    fireEvent.click(screen.getByRole('button', { name: '停止子代理 审查 PR 变更' }))
    expect(cancelRun).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '确认停止' }))
    await waitFor(() => {
      expect(cancelRun).toHaveBeenCalledWith('run-1')
    })

    // 点击已完成条目直达顶部观察标签页
    fireEvent.click(screen.getByRole('button', { name: /编写单元测试/u }))
    expect(mockStore.setView).toHaveBeenCalledWith('subagent-watch')
  })
})
