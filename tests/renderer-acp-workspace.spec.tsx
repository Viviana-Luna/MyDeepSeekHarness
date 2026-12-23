// @vitest-environment jsdom

/**
 * 验证合并入普通对话左栏后的 ACP 交互：
 * - 普通对话栏内不再出现独立的「新建 ACP 对话」按钮，ACP 与普通会话按时间混排；
 * - 空会话预设滑块右侧提供独立的「ACP 智能体」按钮选择具体代理，进入会话后不渲染顶部锁定引擎胶囊；
 * - 权限菜单支持带风险确认的 Turbo 模式、模型剩余额度角标与底部用量读数；
 * - 保留双通道审批卡与插件管理面板集中开关。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WORK_PROJECT_ID, type ProjectSummary } from '../src/renderer/src/domain/project.ts'
import { AcpProvider } from '../src/renderer/src/features/acp/AcpProvider.tsx'
import { AcpWorkspace } from '../src/renderer/src/features/acp/AcpWorkspace.tsx'
import {
  AcpBuiltinPluginRow,
  AcpPluginSettings,
} from '../src/renderer/src/features/plugins/AcpPluginSettings.tsx'
import type { AcpSessionEvent } from '../src/renderer/src/features/acp/acp-types.ts'
import {
  WorkspaceTabsProvider,
  useWorkspaceTabs,
} from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { ChatLeftPanel } from '../src/renderer/src/pages/workspace/components/leftpanel/chat-leftpanel/index.tsx'
import { SessionPresetPicker } from '../src/renderer/src/pages/workspace/components/rightpanel/chat-rightpanel/SessionPresetPicker.tsx'
import {
  ACP_FIXTURE_BASE_SESSION,
  ACP_FIXTURE_SESSION_ID,
  createAcpWorkspaceRpcMock,
} from './helpers/acp-workspace-fixture.ts'

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  follow: vi.fn(),
  setView: vi.fn(),
  setConversationWidth: vi.fn(),
  resizeComposer: vi.fn(),
  resetComposerHeight: vi.fn(),
  selectSession: vi.fn(),
  createWorkspace: vi.fn(),
  createSession: vi.fn(),
  onEvent: null as ((value: unknown) => void) | null,
}))

const MOCK_PROJECT = {
  id: 'ws-1',
  source: 'workspace' as const,
  workspaceId: 'ws-1',
  name: 'MyDSH',
  cwd: 'E:\\Projects\\MyDeepSeekHarness',
  displayPath: 'E:\\Projects\\MyDeepSeekHarness',
  sessionCount: 1,
  lastActivity: 1_200,
  sessionIds: ['native-1'],
}

const MOCK_SECOND_PROJECT = {
  id: 'ws-2',
  source: 'workspace' as const,
  workspaceId: 'ws-2',
  name: 'RainyView',
  cwd: 'E:\\Projects\\RainyView',
  displayPath: 'E:\\Projects\\RainyView',
  sessionCount: 0,
  lastActivity: 0,
  sessionIds: [],
}

vi.mock('../src/renderer/src/plugins/sdk.ts', () => ({
  callRemote: mocks.call,
  followRemote: mocks.follow,
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: () => ({
    openFiles: [],
    selectedFile: null,
    documents: {},
    fileDirty: false,
    selectSession: mocks.selectSession,
    selectSessionTab: vi.fn(),
    closeSessionTab: vi.fn(),
    selectFileTab: vi.fn(),
    closeFileTab: vi.fn(),
    pinFile: vi.fn(),
    navigateProjectTab: (_projectId: string, fn: () => void) => fn(),
    createWorkspace: mocks.createWorkspace,
    createSession: mocks.createSession,
  }),
  useOptionalProjectWorkspace: () => null,
}))

const MOCK_SNAPSHOT = {
  activeView: 'acp',
  navigationView: 'conversation',
  initialized: true,
  loadingSessions: false,
  hostStatus: { kind: 'ready' },
  projects: [MOCK_PROJECT, MOCK_SECOND_PROJECT],
  workProject: null as ProjectSummary | null,
  selectedProjectId: 'ws-1' as string | null,
  selectedSessionId: null as string | null,
  newSessionProjectId: 'ws-2' as string | null,
  conversationWidth: null as number | null,
  composerHeight: 112,
  sessions: [
    {
      sessionId: 'native-1',
      title: '原生普通对话',
      cwd: 'E:\\Projects\\MyDeepSeekHarness',
      updatedAt: 1_200,
      running: false,
      blank: false,
    },
  ],
  awaitingResponseSessionIds: [] as string[],
  creatingSession: false,
  sendingMessage: false,
  sendingNewSession: false,
  pluginRevision: 0,
  openedSessionIds: [],
  unreadSessionIds: [],
  pinnedSessionIds: [],
  archivingSessionIds: [],
  sessionArchiveCapability: 'available' as const,
  workspaceCapability: 'available' as const,
}

const MOCK_STORE = {
  selectedProject: () => MOCK_PROJECT,
  setView: mocks.setView,
  setConversationWidth: mocks.setConversationWidth,
  resizeComposer: mocks.resizeComposer,
  resetComposerHeight: mocks.resetComposerHeight,
  togglePinnedSession: vi.fn(),
  archiveSession: vi.fn(),
  renameWorkspace: vi.fn(async () => true),
  removeWorkspace: vi.fn(async () => true),
  reorderWorkspace: vi.fn(),
  revealProject: vi.fn(),
  renameSession: vi.fn(async () => true),
  forkSession: vi.fn(async () => true),
  reorderWorkspaceSession: vi.fn(),
  callHost: vi.fn(async (operation: string) => {
    if (operation === 'listAgentPresets') {
      return {
        authorable: true,
        hasDocument: true,
        presets: [
          { id: 'standard', name: '标准模式', trust: 'system', isDefault: true },
          { id: 'minimal', name: '极简模式', trust: 'system', isDefault: false },
          { id: 'gpt-coding', name: 'ChatGPT', trust: 'system', isDefault: false },
        ],
      }
    }
    return {}
  }),
  refreshSessions: vi.fn(async () => undefined),
  ensureComposerSession: vi.fn(async () => 'native-1'),
  getSnapshot: () => MOCK_SNAPSHOT,
}

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => MOCK_SNAPSHOT,
  useWorkspaceStore: () => MOCK_STORE,
}))

function TabsHarness() {
  const [inAcpDraft, setInAcpDraft] = useState(false)
  const tabs = useWorkspaceTabs()
  const activeTab = tabs?.acpGroup?.tabs.find(item => item.id === tabs.acpGroup?.activeId)
  mocks.setView.mockImplementation((view: string) => {
    setInAcpDraft(view === 'acp')
  })

  let body = (
    <div data-testid="native-empty-view">
      <SessionPresetPicker projectId="ws-2" />
    </div>
  )
  if (activeTab && tabs?.acpGroup) {
    body = (
      <div data-testid="acp-active-tab">
        <span data-testid="acp-tab-title">{activeTab.title}</span>
        {tabs.acpGroup.render(activeTab.id, true, true)}
      </div>
    )
  } else if (inAcpDraft) {
    body = <AcpWorkspace placement="main" visibility="foreground" />
  }

  return (
    <div>
      <ChatLeftPanel />
      {body}
    </div>
  )
}

const SESSION_ID = ACP_FIXTURE_SESSION_ID

beforeEach(() => {
  MOCK_SNAPSHOT.selectedProjectId = 'ws-1'
  MOCK_SNAPSHOT.workProject = null
  MOCK_SNAPSHOT.activeView = 'acp'
  mocks.call.mockReset()
  mocks.follow.mockReset()
  mocks.setView.mockReset()
  mocks.setConversationWidth.mockReset()
  mocks.resizeComposer.mockReset()
  mocks.resetComposerHeight.mockReset()
  MOCK_STORE.ensureComposerSession.mockClear()
  mocks.onEvent = null
  const rpc = createAcpWorkspaceRpcMock()
  mocks.call.mockImplementation(rpc.handleCall)
  mocks.follow.mockImplementation(
    (_endpoint: string, _args: Record<string, unknown>, onItem: (value: unknown) => void) => {
      mocks.onEvent = onItem
      onItem({
        type: 'snapshot',
        snapshot: {
          session: rpc.getCurrentSession(),
          timeline: [],
          pendingPermissions: [],
          pendingInteractions: [],
        },
      } satisfies AcpSessionEvent)
      return () => undefined
    },
  )
})

afterEach(() => {
  cleanup()
})

describe('内置 ACP 对话栏融合、引擎锁定、Turbo 模式与额度读数', () => {
  it('普通对话左栏混排普通与 ACP 会话，草稿上方可选引擎与 Turbo，开聊后锁定引擎并展示用量', async () => {
    const view = render(
      <WorkspaceTabsProvider>
        <AcpProvider>
          <TabsHarness />
        </AcpProvider>
      </WorkspaceTabsProvider>,
    )

    // 单工作区模式下仅混排当前选定项目的普通会话与 ACP 会话，不混入其他项目。
    await waitFor(() => {
      expect(screen.getByText('原生普通对话')).toBeTruthy()
      expect(screen.getByText('Greeting And Hello')).toBeTruthy()
    })
    expect(screen.queryByText('RainyView 历史对话')).toBeNull()
    expect(screen.queryByRole('button', { name: /新建 ACP 对话/ })).toBeNull()

    // 删除内嵌在普通对话栏里的 ACP 历史会话
    fireEvent.click(screen.getByRole('button', { name: '删除 ACP 会话 Greeting And Hello' }))
    fireEvent.click(screen.getByRole('button', { name: '删除会话' }))
    await waitFor(() => {
      expect(mocks.call).toHaveBeenCalledWith('mydshAcp/deleteSession', {
        request: {
          profileId: 'builtin-antigravity',
          sessionId: null,
          remoteSessionId: 'remote-history-1',
        },
      })
    })
    await waitFor(() => {
      expect(screen.queryByText('Greeting And Hello')).toBeNull()
    })

    // 切换顶部项目为 RainyView（ws-2）后，侧栏改为展示该项目的 ACP 历史会话且预设区对齐 ws-2。
    MOCK_SNAPSHOT.selectedProjectId = 'ws-2'
    view.rerender(
      <WorkspaceTabsProvider>
        <AcpProvider>
          <TabsHarness />
        </AcpProvider>
      </WorkspaceTabsProvider>,
    )
    expect(await screen.findByText('RainyView 历史对话')).toBeTruthy()
    expect(screen.queryByText('原生普通对话')).toBeNull()

    // 空会话预设滑块右侧提供独立的「ACP 智能体」按钮（不混入 Agent 预设分组内）
    const presetGroup = await screen.findByRole('group', { name: 'Agent 预设' })
    expect(within(presetGroup).queryByRole('button', { name: 'ACP 智能体' })).toBeNull()
    const acpTrigger = screen.getByRole('button', { name: 'ACP 智能体' })
    expect(acpTrigger.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(acpTrigger)
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Antigravity/ }))

    // 选中具体智能体后进入 ACP 草稿，独立按钮高亮当前智能体且输入框上方不再重复渲染引擎条
    await waitFor(() => {
      expect(screen.getByText('在 RainyView 中开始 ACP 会话')).toBeTruthy()
    })
    expect(document.querySelector('[data-acp-composer-bar="true"]')).toBeNull()
    const activeAcpTrigger = screen.getByRole('button', { name: 'ACP 智能体' })
    expect(activeAcpTrigger.getAttribute('data-active')).toBe('true')
    expect(activeAcpTrigger.textContent).toContain('Antigravity')

    // 在 ACP 草稿点击左侧原生预设可切回普通对话草稿，再次选 ACP 智能体又可回到 ACP 草稿
    fireEvent.click(await screen.findByRole('button', { name: 'ChatGPT' }))
    await waitFor(() => {
      expect(MOCK_STORE.ensureComposerSession).toHaveBeenCalledWith('gpt-coding')
      expect(screen.getByTestId('native-empty-view')).toBeTruthy()
    })
    fireEvent.click(screen.getByRole('button', { name: 'ACP 智能体' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Antigravity/ }))
    await waitFor(() => {
      expect(screen.getByText('在 RainyView 中开始 ACP 会话')).toBeTruthy()
    })

    // 权限菜单中开启 Turbo 模式前必须通过风险确认弹窗
    fireEvent.click(screen.getByRole('button', { name: '切换 ACP 权限模式' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Turbo 模式/ }))
    const confirmBtn = await screen.findByRole('button', { name: '启用 Turbo 模式' })
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByLabelText('我已了解风险，并愿意继续'))
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(confirmBtn)
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: '切换 ACP 权限模式' }).getAttribute('data-acp-turbo'),
      ).toBe('true')
    })

    // 模型菜单展示服务端上报的剩余额度百分比，行内不显示思考强度，切换模型后弹窗保持展开便于继续调节推理等级
    const modelTrigger = screen.getByRole('button', { name: '切换 ACP 模型' })
    fireEvent.click(modelTrigger)
    expect(screen.getByText('82%')).toBeTruthy()
    const flashOption = screen.getByRole('menuitemradio', { name: 'Gemini Flash' })
    expect(flashOption.textContent).not.toContain('中')
    expect(flashOption.textContent).not.toContain('低')
    expect(flashOption.textContent).not.toContain('高')
    fireEvent.click(flashOption)
    expect(screen.getByRole('menu', { name: 'ACP 模型' })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('slider', { name: '推理等级' }), { key: 'Home' })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: 'ACP 模型' })).toBeNull()
    expect(modelTrigger.textContent).toContain('Gemini Flash')
    expect(modelTrigger.textContent).toContain('低')

    // 发送首条消息创建会话后：应用模型/强度/Turbo，并立即锁定输入框上方的 ACP 引擎
    const draftInput = screen.getByLabelText('ACP 会话输入框')
    fireEvent.change(draftInput, { target: { value: '检查数据库状态' } })
    fireEvent.click(screen.getByLabelText('发送给 ACP 引擎'))

    await waitFor(() => {
      expect(screen.getByTestId('acp-active-tab')).toBeTruthy()
    })
    expect(mocks.setView).toHaveBeenCalledWith('acp')
    await waitFor(() => {
      expect(mocks.call).toHaveBeenCalledWith('mydshAcp/createSession', {
        request: expect.objectContaining({
          projectId: 'ws-2',
          workspaceId: 'ws-2',
        }),
      })
      expect(mocks.call).toHaveBeenCalledWith('mydshAcp/setModel', {
        sessionId: SESSION_ID,
        modelId: 'gemini-flash',
      })
      expect(mocks.call).toHaveBeenCalledWith('mydshAcp/setThoughtLevel', {
        sessionId: SESSION_ID,
        thoughtLevelId: 'low',
      })
      expect(mocks.call).toHaveBeenCalledWith('mydshAcp/setTurbo', {
        sessionId: SESSION_ID,
        enabled: true,
      })
      expect(mocks.call).toHaveBeenCalledWith('mydshAcp/prompt', {
        sessionId: SESSION_ID,
        text: '检查数据库状态',
      })
    })

    // 开始聊天后引擎已确定，输入框上方不再保留引擎胶囊
    expect(document.querySelector('[data-acp-composer-bar="true"]')).toBeNull()
    expect(screen.queryByRole('button', { name: '选择 ACP 引擎' })).toBeNull()
    expect(screen.queryByLabelText('ACP 引擎：Antigravity（已锁定）')).toBeNull()

    // 输入框下方展示来自 ACP 的上下文占用、Token 与费用读数（与原生读数格式一致）
    expect(screen.getByLabelText('ACP 会话用量读数').textContent).toContain('13%')
    expect(screen.getByLabelText('ACP 会话用量读数').textContent).toContain('1.5K tok')
    expect(screen.getByLabelText('ACP 会话用量读数').textContent).toContain('$0.05')

    // 从 Turbo 切回普通权限模式时应先关闭 Turbo 再切换模式
    fireEvent.click(screen.getByRole('button', { name: '切换 ACP 权限模式' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /默认询问/ }))
    await waitFor(() => {
      expect(mocks.call).toHaveBeenCalledWith('mydshAcp/setTurbo', {
        sessionId: SESSION_ID,
        enabled: false,
      })
      expect(mocks.call).toHaveBeenCalledWith('mydshAcp/setMode', {
        sessionId: SESSION_ID,
        modeId: 'default',
      })
    })

    // 双通道审批与流式输出继续正常运作
    act(() => {
      mocks.onEvent?.({
        type: 'session',
        session: { ...ACP_FIXTURE_BASE_SESSION, status: 'running' },
      } satisfies AcpSessionEvent)
      mocks.onEvent?.({
        type: 'item-upsert',
        item: {
          kind: 'assistant',
          id: 'asst-1',
          text: '正在整理目录清单。',
          streaming: true,
          createdAt: 3,
        },
      } satisfies AcpSessionEvent)
      mocks.onEvent?.({
        type: 'permission-added',
        permission: {
          requestId: '22222222-2222-4222-8222-222222222222',
          toolCallId: 'tc-1',
          title: '编辑 config.ts',
          toolKind: 'edit',
          inputPreview: null,
          options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
          createdAt: 2,
        },
      } satisfies AcpSessionEvent)
      mocks.onEvent?.({
        type: 'interaction-added',
        interaction: {
          interactionId: '33333333-3333-4333-8333-333333333333',
          createdAt: 3,
          questions: [
            {
              id: 'mydsh-database-consent:db-1',
              header: '数据库写入确认',
              question: '是否执行本次写入？',
              detail: 'UPDATE users SET active = 1 WHERE id = 1',
              multiSelect: false,
              options: [{ label: '允许本次操作', description: null }],
            },
          ],
        },
      } satisfies AcpSessionEvent)
    })

    fireEvent.click(screen.getByRole('button', { name: '允许本次' }))
    expect(mocks.call).toHaveBeenCalledWith('mydshAcp/respondPermission', {
      request: {
        sessionId: SESSION_ID,
        requestId: '22222222-2222-4222-8222-222222222222',
        optionId: 'allow_once',
      },
    })

    fireEvent.click(screen.getByRole('button', { name: '允许本次操作' }))
    expect(mocks.call).toHaveBeenCalledWith('mydshAcp/respondInteraction', {
      request: {
        sessionId: SESSION_ID,
        interactionId: '33333333-3333-4333-8333-333333333333',
        cancelled: false,
        answers: [
          {
            id: 'mydsh-database-consent:db-1',
            selected: ['允许本次操作'],
            customText: null,
          },
        ],
      },
    })
  })

  it('在插件面板集中管理 ACP 启用开关与外围能力勾选，并同步后台状态', async () => {
    const onOpen = vi.fn()
    render(
      <WorkspaceTabsProvider>
        <AcpProvider>
          <AcpBuiltinPluginRow onOpen={onOpen} />
          <AcpPluginSettings />
        </AcpProvider>
      </WorkspaceTabsProvider>,
    )

    const switches = await screen.findAllByRole('switch', { name: '启用 ACP 外部代理' })
    expect(switches).toHaveLength(2)
    expect(switches[0]!.getAttribute('aria-checked')).toBe('true')

    const browserCheckbox = screen.getByLabelText(/内置浏览器/)
    fireEvent.click(browserCheckbox)
    await waitFor(() => {
      expect(mocks.call).toHaveBeenCalledWith(
        'mydshAcp/saveProfile',
        expect.objectContaining({
          request: expect.objectContaining({
            id: 'builtin-antigravity',
            defaultDomains: ['database', 'ssh', 'browser'],
          }),
        }),
      )
    })

    fireEvent.click(switches[0]!)
    await waitFor(() => {
      expect(mocks.call).toHaveBeenCalledWith('mydshAcp/setEnabled', { enabled: false })
    })
    await waitFor(() => {
      expect(switches[0]!.getAttribute('aria-checked')).toBe('false')
    })

    fireEvent.click(switches[0]!)
    await waitFor(() => {
      expect(mocks.call).toHaveBeenCalledWith('mydshAcp/setEnabled', { enabled: true })
    })
  })

  it('在 Work 模式下启用 ACP 显示「在 Work 中开始 ACP 会话」、以 project:work 创建会话且侧栏归属 Work', async () => {
    const workProject: ProjectSummary = {
      source: 'legacy',
      isWork: true,
      id: WORK_PROJECT_ID,
      name: 'Work',
      cwd: '/Users/luna/.mydsh/work',
      displayPath: '~/.mydsh/work',
      sessionCount: 0,
      lastActivity: 0,
    }
    MOCK_SNAPSHOT.selectedProjectId = WORK_PROJECT_ID
    MOCK_SNAPSHOT.workProject = workProject
    const baseRpc = createAcpWorkspaceRpcMock()
    mocks.call.mockImplementation(async (endpoint: string, args?: Record<string, unknown>) => {
      if (endpoint === 'mydshAcp/listSessions') {
        const req = args?.request as { projectId?: string } | undefined
        if (req?.projectId === WORK_PROJECT_ID) {
          return [
            {
              profileId: 'builtin-antigravity',
              remoteSessionId: 'remote-work-1',
              projectId: WORK_PROJECT_ID,
              workspaceId: null,
              cwd: '/Users/luna/.mydsh/work',
              title: 'Work 周报助手会话',
              source: 'local',
              updatedAt: 1_900,
            },
          ]
        }
      }
      if (endpoint === 'mydshAcp/createSession') {
        return {
          ...ACP_FIXTURE_BASE_SESSION,
          projectId: WORK_PROJECT_ID,
          workspaceId: null,
          cwd: '/Users/luna/.mydsh/work',
        }
      }
      return baseRpc.handleCall(endpoint, args)
    })

    render(
      <WorkspaceTabsProvider>
        <AcpProvider>
          <ChatLeftPanel />
          <AcpWorkspace placement="main" visibility="foreground" />
        </AcpProvider>
      </WorkspaceTabsProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('在 Work 中开始 ACP 会话')).toBeTruthy()
      expect(screen.getByText('Work 周报助手会话')).toBeTruthy()
    })
    expect(screen.queryByText('在 MyDSH 中开始 ACP 会话')).toBeNull()
    expect(screen.queryByText('Greeting And Hello')).toBeNull()

    const textbox = screen.getByRole('textbox')
    fireEvent.change(textbox, { target: { value: '帮我整理会议纪要' } })
    fireEvent.click(screen.getByRole('button', { name: '发送给 ACP 引擎' }))

    await waitFor(() => {
      expect(mocks.call).toHaveBeenCalledWith(
        'mydshAcp/createSession',
        expect.objectContaining({
          request: expect.objectContaining({
            projectId: WORK_PROJECT_ID,
            workspaceId: null,
          }),
        }),
      )
    })
  })
})
