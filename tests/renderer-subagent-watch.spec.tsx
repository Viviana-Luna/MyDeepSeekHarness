// @vitest-environment jsdom
/**
 * 子代理透明化观察视图、元数据解析与底部胶囊单测：
 * - 验证 `parseSubagentToolCall` 能解析 `inherit` 继承主会话模型、显式模型/推理强度与 `conversationId`；
 * - 验证 `extractAcpSubagentTasks` 与 `collectAcpSubagentInteractions` 串联派生与 `send_message` 记录；
 * - 验证 `SubagentJobsPill` 展示模型与耗时、二次确认停止以及点击打开观察标签；
 * - 验证 `SubagentWatchView` 在原生子代理、跨引擎编排与 ACP 内部子代理三种来源下的完整呈现与停止交互。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AcpSessionSummary,
  AcpTimelineItem,
} from '../src/renderer/src/features/acp/acp-types.ts'
import { AcpToolDisclosure } from '../src/renderer/src/features/acp/AcpToolDisclosure.tsx'
import {
  collectAcpSubagentInteractions,
  extractAcpSubagentTasks,
  parseSubagentToolCall,
  type UnifiedSubagentSummary,
} from '../src/renderer/src/features/subagent-watch/subagent-extractor.ts'
import { SubagentJobsPill } from '../src/renderer/src/features/subagent-watch/SubagentJobsPill.tsx'
import { SubagentWatchProvider } from '../src/renderer/src/features/subagent-watch/SubagentWatchProvider.tsx'
import {
  SubagentWatchView,
  type SubagentWatchTab,
} from '../src/renderer/src/features/subagent-watch/SubagentWatchView.tsx'

const mockStore = vi.hoisted(() => ({
  getSnapshot: () => ({
    projects: [{ id: 'proj-1', projectAccessId: 'access-1', name: '示例项目' }],
  }),
  selectedProject: () => ({ id: 'proj-1', projectAccessId: 'access-1', name: '示例项目' }),
  setView: vi.fn(),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => mockStore,
}))

afterEach(() => {
  cleanup()
  delete (window as { dshDesktop?: unknown }).dshDesktop
  vi.restoreAllMocks()
})

describe('子代理元数据解析与 ACP 交互串联', () => {
  it('把 Model=inherit 回填为主会话模型，并提取 conversationId 与关联 send_message 记录', () => {
    const meta = parseSubagentToolCall({
      toolName: 'invoke_subagent',
      title: 'invoke_subagent',
      rawInput: JSON.stringify({
        Role: '代码架构审计员',
        TypeName: 'research',
        Model: 'inherit',
        Workspace: 'inherit',
        Prompt: '检查核心模块边界',
      }),
      outputText: JSON.stringify({ conversationId: 'conv-sub-7788', status: 'launched' }),
      parentModelLabel: 'Gemini Neon (High)',
    })
    expect(meta).toMatchObject({
      role: '代码架构审计员',
      agentType: 'research',
      modelLabel: '继承主会话 · Gemini Neon (High)',
      workspaceMode: 'inherit',
      conversationId: 'conv-sub-7788',
    })

    const summary: AcpSessionSummary = {
      id: 'acp-1',
      remoteSessionId: 'remote-1',
      profileId: 'agy',
      profileName: 'Antigravity',
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      cwd: '/repo',
      title: '主会话',
      status: 'running',
      currentModeId: 'ask',
      availableModes: [],
      currentModelId: 'gemini-neon',
      availableModels: [{ id: 'gemini-neon', name: 'Gemini Neon', description: null }],
      currentThoughtLevelId: 'high',
      availableThoughtLevels: [],
      enabledDomains: [],
      error: null,
      updatedAt: 5_000,
    }
    const timeline: AcpTimelineItem[] = [
      {
        kind: 'tool',
        id: 't1',
        toolCallId: 'call-sub-1',
        toolName: 'invoke_subagent',
        title: 'invoke_subagent',
        toolKind: 'other',
        status: 'completed',
        inputPreview: JSON.stringify({
          Role: '安全评审员',
          TypeName: 'research',
          Model: 'inherit',
          Prompt: '审查权限白名单',
        }),
        outputText: 'conversationId: conv-sec-99\n结论：全部白名单通过。',
        diffs: [],
        startedAt: 2_000,
        updatedAt: 4_500,
      },
      {
        kind: 'tool',
        id: 't2',
        toolCallId: 'call-msg-1',
        toolName: 'send_message',
        title: 'send_message',
        toolKind: 'other',
        status: 'completed',
        inputPreview: JSON.stringify({
          Recipient: 'conv-sec-99',
          Message: '请补充检查 IPC 参数校验',
        }),
        outputText: '已投递消息',
        diffs: [],
        startedAt: 3_000,
        updatedAt: 3_200,
      },
    ]

    const extracted = extractAcpSubagentTasks(timeline, summary)
    expect(extracted).toHaveLength(1)
    expect(extracted[0]).toMatchObject({
      title: '安全评审员',
      modelLabel: '继承主会话 · Gemini Neon · high',
      conversationId: 'conv-sec-99',
      status: 'completed',
    })

    const interactions = collectAcpSubagentInteractions(timeline, 'call-sub-1', 'conv-sec-99')
    expect(interactions).toHaveLength(2)
    expect(interactions[0]?.kind).toBe('spawn')
    expect(interactions[1]).toMatchObject({
      kind: 'message',
      text: '请补充检查 IPC 参数校验',
    })
  })
})

describe('SubagentJobsPill 底部胶囊与对话行入口', () => {
  it('展示运行中子代理的模型与工具数，支持二次确认停止并在点击条目后打开观察标签', async () => {
    const interruptNativeSubagent = vi.fn(async () => true)
    ;(window as { dshDesktop?: unknown }).dshDesktop = {
      orchestration: { interruptNativeSubagent },
    }
    mockStore.setView.mockClear()

    const items: UnifiedSubagentSummary[] = [
      {
        id: 'native:child-1',
        source: 'native-child',
        title: '代码库调研',
        modelLabel: 'deepseek/deepseek-reasoner · high',
        engineLabel: '原生子代理',
        status: 'running',
        startedAt: Date.now() - 8_000,
        childSessionId: 'child-1',
        parentSessionId: 'parent-1',
        toolCallCount: 4,
      },
      {
        id: 'native:child-done',
        source: 'native-child',
        title: '已完成历史子代理',
        modelLabel: 'deepseek/deepseek-chat',
        engineLabel: '原生子代理',
        status: 'completed',
        startedAt: Date.now() - 30_000,
        endedAt: Date.now() - 20_000,
        childSessionId: 'child-done',
        parentSessionId: 'parent-1',
      },
    ]

    render(
      <SubagentWatchProvider>
        <SubagentJobsPill items={items} projectId="proj-1" />
      </SubagentWatchProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '子代理 · 1 运行中' }))
    const dialog = screen.getByRole('dialog', { name: '子代理任务列表' })
    expect(within(dialog).getByText('deepseek/deepseek-reasoner · high')).toBeTruthy()
    expect(within(dialog).getByText('4 工具')).toBeTruthy()
    expect(within(dialog).queryByText('已完成历史子代理')).toBeNull()

    // 首次点击停止只弹出二次确认
    fireEvent.click(within(dialog).getByRole('button', { name: '停止子代理 代码库调研' }))
    expect(interruptNativeSubagent).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '确认停止' }))
    await waitFor(() => {
      expect(interruptNativeSubagent).toHaveBeenCalledWith('parent-1', 'child-1')
    })

    // 点击子代理行切换到顶栏子代理观察标签页
    fireEvent.click(within(dialog).getByRole('button', { name: /^代码库调研/u }))
    expect(mockStore.setView).toHaveBeenCalledWith('subagent-watch')
  })

  it('ACP 对话内的子代理工具条展示角色、继承模型徽章并可一键打开观察标签页', () => {
    mockStore.setView.mockClear()
    const toolItem: Extract<AcpTimelineItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: 'tool:sub-1',
      toolCallId: 'sub-1',
      toolName: 'invoke_subagent',
      title: 'invoke_subagent',
      toolKind: 'other',
      status: 'completed',
      inputPreview: JSON.stringify({
        Role: '前端样式审查员',
        TypeName: 'research',
        Model: 'inherit',
        Prompt: '核对毛玻璃层次',
      }),
      outputText: '检查完成，无嵌套模糊问题。',
      diffs: [],
      startedAt: 1_000,
      updatedAt: 2_500,
    }

    render(
      <SubagentWatchProvider>
        <ol>
          <AcpToolDisclosure
            virtualKey="tool:sub-1"
            item={toolItem}
            sessionId="acp-1"
            engineName="Antigravity"
            parentModelLabel="Gemini Neon (High)"
            projectId="proj-1"
            projectCwd="/repo"
          />
        </ol>
      </SubagentWatchProvider>,
    )

    expect(screen.getByText('子代理')).toBeTruthy()
    expect(screen.getByText('前端样式审查员')).toBeTruthy()
    expect(screen.getByText('继承主会话 · Gemini Neon (High)')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '在子代理观察标签页查看' }))
    expect(mockStore.setView).toHaveBeenCalledWith('subagent-watch')
  })
})

describe('SubagentWatchView 顶栏子代理观察标签页', () => {
  it('原生子代理模式实时拉取完整子会话事件、展示真实模型并支持二次确认中止', async () => {
    const readNativeSubagent = vi.fn(async () => ({
      summary: {
        childSessionId: 'child-9',
        parentSessionId: 'parent-9',
        name: 'refactor-worker',
        label: '核心模块重构',
        agentPreset: 'standard',
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        reasoningEffort: 'high',
        modelLabel: 'deepseek/deepseek-reasoner · high',
        status: 'running' as const,
        startedAt: Date.now() - 4_000,
        depth: 1,
        toolCallCount: 3,
        cwd: '/repo',
      },
      eventsJson: JSON.stringify([
        {
          seq: 1,
          time: Date.now() - 3_500,
          type: 'user/message',
          data: { content: '请重构 terminal-host 模块' },
        },
        {
          seq: 2,
          time: Date.now() - 2_000,
          type: 'assistant/message',
          data: {
            message: {
              content: [{ type: 'text', text: '已分析现有实现并开始编写托管终端宿主。' }],
            },
          },
        },
      ]),
      truncated: false,
    }))
    const interruptNativeSubagent = vi.fn(async () => true)
    ;(window as { dshDesktop?: unknown }).dshDesktop = {
      orchestration: { readNativeSubagent, interruptNativeSubagent },
    }

    const tab: SubagentWatchTab = {
      id: 'native:child-9',
      source: 'native-child',
      projectId: 'proj-1',
      title: '核心模块重构',
      engineLabel: '原生子代理',
      modelLabel: '加载中…',
      status: 'running',
      startedAt: Date.now() - 4_000,
      parentSessionId: 'parent-9',
      childSessionId: 'child-9',
    }

    render(<SubagentWatchView tab={tab} visible />)

    await waitFor(() => {
      expect(readNativeSubagent).toHaveBeenCalledWith('parent-9', 'child-9')
      expect(screen.getByText('deepseek/deepseek-reasoner · high')).toBeTruthy()
      expect(screen.getByText('3 次工具调用')).toBeTruthy()
      expect(screen.getByText(/已分析现有实现并开始编写托管终端宿主/u)).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: '停止子代理' }))
    expect(interruptNativeSubagent).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '确认停止' }))
    await waitFor(() => {
      expect(interruptNativeSubagent).toHaveBeenCalledWith('parent-9', 'child-9')
    })
  })

  it('ACP 内部子代理模式清晰展示模型、工作区模式、任务指令与最终汇报结果', () => {
    const tab: SubagentWatchTab = {
      id: 'acp-tool:acp-1:call-sub-2',
      source: 'acp-tool',
      projectId: 'proj-1',
      title: '文档与文案复核员',
      engineLabel: 'Antigravity 子代理',
      modelLabel: '继承主会话 · Gemini Neon (High)',
      agentType: 'research',
      workspaceMode: 'inherit',
      status: 'completed',
      startedAt: 1_000,
      endedAt: 4_200,
      prompt: '检查 README 与发布说明是否同步更新',
      outputText: '已核对 4 份文档，全部与当前实现保持一致。',
      acpSessionId: 'acp-1',
      toolCallId: 'call-sub-2',
      conversationId: 'conv-doc-12',
    }

    render(<SubagentWatchView tab={tab} visible />)

    expect(screen.getByText('已完成')).toBeTruthy()
    expect(screen.getByText('继承主会话 · Gemini Neon (High)')).toBeTruthy()
    expect(screen.getByText('工作区 inherit')).toBeTruthy()
    expect(screen.getByText('检查 README 与发布说明是否同步更新')).toBeTruthy()
    expect(screen.getByText(/已核对 4 份文档，全部与当前实现保持一致/u)).toBeTruthy()
  })
})
