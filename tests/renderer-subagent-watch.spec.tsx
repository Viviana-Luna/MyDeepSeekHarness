// @vitest-environment jsdom
/**
 * 子代理透明化观察视图、元数据解析与右边栏独立页签单测：
 * - 验证 `parseSubagentToolCall` 能解析 `inherit` 继承主会话模型、显式模型/推理强度与 `conversationId`；
 * - 验证 `extractAcpSubagentTasks` 与 `collectAcpSubagentInteractions` 串联派生与 `send_message` 记录；
 * - 验证 `SubagentsRightPanel` 与 `SubagentIslandIcon` 在右边栏统一展示运行中与历史子代理、运行提示点、二次确认停止以及点击直接打开顶栏观察标签；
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
} from '../src/renderer/src/features/subagent-watch/subagent-extractor.ts'
import {
  SubagentIslandIcon,
  SubagentsRightPanel,
} from '../src/renderer/src/features/subagent-watch/SubagentsRightPanel.tsx'
import { SubagentWatchProvider } from '../src/renderer/src/features/subagent-watch/SubagentWatchProvider.tsx'
import {
  SubagentWatchView,
  type SubagentWatchTab,
} from '../src/renderer/src/features/subagent-watch/SubagentWatchView.tsx'

const mockStore = vi.hoisted(() => ({
  snapshot: {
    activeView: 'conversation',
    selectedSessionId: 'parent-1' as string | null,
    selectedProjectId: 'proj-1' as string | null,
    activeRightIslandId: 'subagents' as string | null,
    informationCollapsed: false,
    busyEnter: 'steer' as 'queue' | 'steer',
    sessions: [{ sessionId: 'parent-1', title: '主会话', running: true }],
    awaitingResponseSessionIds: [] as string[],
    projects: [{ id: 'proj-1', projectAccessId: 'access-1', name: '示例项目' }],
  },
  getSnapshot() {
    return mockStore.snapshot
  },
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

describe('SubagentsRightPanel 右边栏子代理页签与对话行入口', () => {
  it('在右边栏同时展示运行中与历史子代理、页签运行提示点，支持二次确认停止并点击直达顶栏观察标签', async () => {
    const listNativeSubagents = vi.fn(async () => [
      {
        childSessionId: 'child-1',
        parentSessionId: 'parent-1',
        name: 'codebase-scan',
        label: '代码库调研',
        modelLabel: 'deepseek/deepseek-reasoner · high',
        status: 'running' as const,
        startedAt: Date.now() - 8_000,
        depth: 1,
        toolCallCount: 4,
      },
      {
        childSessionId: 'child-done',
        parentSessionId: 'parent-1',
        name: 'history-check',
        label: '已完成历史子代理',
        modelLabel: 'deepseek/deepseek-chat',
        status: 'completed' as const,
        startedAt: Date.now() - 30_000,
        endedAt: Date.now() - 20_000,
        depth: 1,
      },
    ])
    const interruptNativeSubagent = vi.fn(async () => true)
    ;(window as { dshDesktop?: unknown }).dshDesktop = {
      orchestration: { listNativeSubagents, interruptNativeSubagent },
    }
    mockStore.setView.mockClear()

    const { container } = render(
      <SubagentWatchProvider>
        <button type="button" aria-label="子代理">
          <SubagentIslandIcon />
        </button>
        <SubagentsRightPanel placement="right" visibility="foreground" />
      </SubagentWatchProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('deepseek/deepseek-reasoner · high')).toBeTruthy()
      expect(screen.getByText('已完成历史子代理 (history-check)')).toBeTruthy()
    })

    // 页签图标叠加运行中脉冲指示点
    const runningDot = container.querySelector('.right-island-tab-dot')
    expect(runningDot?.getAttribute('data-subagent-running-count')).toBe('1')

    const panel = container.querySelector('[data-subagents-right-panel="true"]') as HTMLElement
    expect(within(panel).getByText('1 运行中 · 共 2')).toBeTruthy()
    expect(within(panel).getByText('4 工具')).toBeTruthy()

    // 首次点击停止只弹出二次确认
    fireEvent.click(within(panel).getByRole('button', { name: /停止子代理 代码库调研/u }))
    expect(interruptNativeSubagent).not.toHaveBeenCalled()
    fireEvent.click(within(panel).getByRole('button', { name: '确认停止' }))
    await waitFor(() => {
      expect(interruptNativeSubagent).toHaveBeenCalledWith('parent-1', 'child-1')
    })

    // 点击任意子代理条目直接在顶栏打开子代理观察标签页
    fireEvent.click(within(panel).getByRole('button', { name: /^代码库调研/u }))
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

  it('原生可续聊子代理通过 session/follow 实时流渲染内容，并支持中途引导与失败还原草稿', async () => {
    let pushFrame: ((value: unknown) => void) | undefined
    const follow = vi.fn((_endpoint: string, _args: unknown, onValue: (value: unknown) => void) => {
      pushFrame = onValue
      return () => undefined
    })
    const hostCall = vi.fn(async () => ({ messageId: 'msg-1' }))
    const readNativeSubagent = vi.fn(async () => ({
      summary: {
        childSessionId: 'child-live-2',
        parentSessionId: 'parent-2',
        label: '并发调研助手',
        mode: 'continuable' as const,
        agentPreset: 'standard',
        modelLabel: 'opencode-go/deepseek-v4.1-flash · max',
        status: 'running' as const,
        startedAt: Date.now() - 3_000,
        depth: 1,
        toolCallCount: 0,
        turnCount: 1,
        hasChildren: false,
      },
      eventsJson: '[]',
      truncated: false,
    }))
    ;(window as { dshDesktop?: unknown }).dshDesktop = {
      orchestration: { readNativeSubagent },
      remote: { follow },
      host: { call: hostCall },
    }

    const tab: SubagentWatchTab = {
      id: 'native:child-live-2',
      source: 'native-child',
      mode: 'continuable',
      projectId: 'proj-1',
      title: '并发调研助手',
      engineLabel: '原生子代理',
      modelLabel: 'opencode-go/deepseek-v4.1-flash · max',
      status: 'running',
      startedAt: Date.now() - 3_000,
      parentSessionId: 'parent-2',
      childSessionId: 'child-live-2',
    }

    render(<SubagentWatchView tab={tab} visible />)

    await waitFor(() => {
      expect(follow).toHaveBeenCalledWith(
        'session/follow',
        expect.objectContaining({
          request: expect.objectContaining({
            address: {
              kind: 'subagent',
              parentSessionId: 'parent-2',
              childSessionId: 'child-live-2',
              mode: 'unknown',
            },
            assistantStream: true,
          }),
        }),
        expect.any(Function),
        expect.any(Function),
      )
    })

    // 推送 session/follow 快照与实时流事件
    pushFrame?.({
      type: 'snapshot',
      header: { id: 'child-live-2' },
      cursor: 2,
      hasMore: false,
      projections: { asOfSeq: 2, values: {} },
      records: [
        {
          type: 'event',
          event: { seq: 0, time: Date.now() - 2_500, type: 'turn/start', data: { turn: 1 } },
        },
        {
          type: 'event',
          event: {
            seq: 1,
            time: Date.now() - 2_400,
            type: 'user/message',
            data: {
              content: [{ type: 'text', text: '梳理所有配置入口' }],
              source: { kind: 'user' },
            },
          },
        },
        {
          type: 'event',
          event: {
            seq: 2,
            time: Date.now() - 2_000,
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 1,
              message: { content: [{ type: 'text', text: '已找到 3 处配置解析模块。' }] },
            },
          },
        },
      ],
    })

    await waitFor(() => {
      expect(screen.getByText(/已找到 3 处配置解析模块/u)).toBeTruthy()
    })

    // 复用主对话同一套 .composer-card 输入卡片，无额外投递切换胶囊；运行中按 busyEnter=steer 发送
    expect(document.querySelector('.composer-card[data-subagent-composer="true"]')).toBeTruthy()
    expect(screen.queryByRole('group', { name: '子代理消息投递方式' })).toBeNull()
    const input = screen.getByLabelText('向子代理发送消息') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '顺便核对一下默认值兜底' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => {
      expect(hostCall).toHaveBeenCalledWith(
        'promptSessionSubagent',
        expect.objectContaining({
          parentSessionId: 'parent-2',
          childSessionId: 'child-live-2',
          text: '顺便核对一下默认值兜底',
          delivery: 'steer',
        }),
      )
    })
    expect(input.value).toBe('')

    // Ctrl+Enter 触发相反投递方式（queue），发送失败时还原用户输入并展示错误提示
    hostCall.mockRejectedValueOnce(new Error('子智能体暂时无法接收消息，请稍后重试'))
    fireEvent.change(input, { target: { value: '补充检查边界条件' } })
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })

    await waitFor(() => {
      expect(hostCall).toHaveBeenLastCalledWith(
        'promptSessionSubagent',
        expect.objectContaining({
          text: '补充检查边界条件',
          delivery: 'queue',
        }),
      )
      expect(screen.getByRole('alert').textContent).toContain('子智能体暂时无法接收消息')
      expect(input.value).toBe('补充检查边界条件')
    })
  })

  it('一次性原生子代理隐藏底部发送区并展示只读说明', async () => {
    const readNativeSubagent = vi.fn(async () => ({
      summary: {
        childSessionId: 'child-oneshot',
        parentSessionId: 'parent-3',
        label: '一次性摘要',
        mode: 'one-shot' as const,
        modelLabel: 'deepseek/deepseek-chat',
        status: 'completed' as const,
        startedAt: 1_000,
        endedAt: 2_000,
        depth: 1,
        toolCallCount: 0,
        turnCount: 1,
        hasChildren: false,
      },
      eventsJson: '[]',
      truncated: false,
    }))
    ;(window as { dshDesktop?: unknown }).dshDesktop = {
      orchestration: { readNativeSubagent },
    }

    const tab: SubagentWatchTab = {
      id: 'native:child-oneshot',
      source: 'native-child',
      mode: 'one-shot',
      projectId: 'proj-1',
      title: '一次性摘要',
      engineLabel: '原生子代理',
      modelLabel: 'deepseek/deepseek-chat',
      status: 'completed',
      startedAt: 1_000,
      endedAt: 2_000,
      parentSessionId: 'parent-3',
      childSessionId: 'child-oneshot',
    }

    render(<SubagentWatchView tab={tab} visible />)

    await waitFor(() => {
      expect(screen.queryByLabelText('向子代理发送消息')).toBeNull()
      expect(screen.getByText(/一次性子代理不支持继续发送消息/u)).toBeTruthy()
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
