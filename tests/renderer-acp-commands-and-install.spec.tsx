// @vitest-environment jsdom

/**
 * ACP 输入区斜杠命令面板与缺失 Antigravity CLI 自动安装前端测试：
 * - 验证 Antigravity 首次未下发前展示核心命令兜底、行首 `/` 过滤与点击底栏按钮呼出；
 * - 验证收到会话/目录真实 `availableCommands` 后立即替换兜底列表，非内置引擎未下发时呈现诚实空态；
 * - 验证探测发现缺失 `agy` 时自动触发一次 `mydshAcp/installBuiltinCli`，失败不死循环且在空态与插件页展示手动安装按钮。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectSummary } from '../src/renderer/src/domain/project.ts'
import { AcpComposer } from '../src/renderer/src/features/acp/AcpComposer.tsx'
import { AcpProvider } from '../src/renderer/src/features/acp/AcpProvider.tsx'
import { AcpWorkspace } from '../src/renderer/src/features/acp/AcpWorkspace.tsx'
import type { AcpSessionSummary } from '../src/renderer/src/features/acp/acp-types.ts'
import { AcpPluginSettings } from '../src/renderer/src/features/plugins/AcpPluginSettings.tsx'
import { WorkspaceTabsProvider } from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  follow: vi.fn(() => () => undefined),
  setView: vi.fn(),
  setConversationWidth: vi.fn(),
  resizeComposer: vi.fn(),
  resetComposerHeight: vi.fn(),
  project: {
    id: 'ws-1',
    source: 'workspace' as const,
    workspaceId: 'ws-1',
    name: 'MyDSH',
    cwd: '/Users/luna/project/MyDeepSeekHarness',
    displayPath: '~/project/MyDeepSeekHarness',
    sessionCount: 0,
    lastActivity: 1_000,
    sessionIds: [] as string[],
  },
}))

const MOCK_PROJECT: ProjectSummary = mocks.project

vi.mock('../src/renderer/src/plugins/sdk.ts', () => ({
  callRemote: mocks.call,
  followRemote: mocks.follow,
}))

vi.mock('../src/renderer/src/plugins/react.tsx', () => ({
  useUiRuntime: () => ({}),
  syncBuiltinUiPlugin: vi.fn(async () => undefined),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => {
  const snapshot = {
    hostStatus: { kind: 'ready' as const },
    activeView: 'acp',
    navigationView: 'acp',
    projects: [mocks.project],
    workProject: null,
    selectedProjectId: mocks.project.id,
    conversationWidth: null,
    composerHeight: 0,
    sessions: [],
    selectedSessionId: null,
    error: null,
  }
  const store = {
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    setView: mocks.setView,
    setConversationWidth: mocks.setConversationWidth,
    resizeComposer: mocks.resizeComposer,
    resetComposerHeight: mocks.resetComposerHeight,
    setActiveAcpProjectId: vi.fn(),
  }
  return {
    useWorkspaceStore: () => store,
    useWorkspaceSnapshot: () => snapshot,
  }
})

vi.mock('../src/renderer/src/hooks/useWorkspaceSelector.ts', () => ({
  shallowEqual: (a: unknown, b: unknown) => Object.is(a, b),
  useWorkspaceSelector: <T,>(selector: (state: Record<string, unknown>) => T): T =>
    selector({
      hostStatus: { kind: 'ready' },
      activeView: 'acp',
      navigationView: 'acp',
      projects: [mocks.project],
      workProject: null,
      selectedProjectId: mocks.project.id,
      conversationWidth: null,
      composerHeight: 0,
    }),
}))

const ANTIGRAVITY_PROFILE = {
  id: 'builtin-antigravity',
  revision: 1,
  name: 'Antigravity',
  builtin: 'antigravity' as const,
  command: 'agy',
  args: ['acp'],
  sandbox: false,
  defaultDomains: ['database' as const],
  disabled: false,
}

const CUSTOM_PROFILE = {
  id: 'custom-claude',
  revision: 1,
  name: 'Custom ACP',
  builtin: null,
  command: 'claude-acp',
  args: ['acp'],
  sandbox: false,
  defaultDomains: [],
  disabled: false,
}

function renderWithProviders(ui: React.ReactNode) {
  return render(
    <WorkspaceTabsProvider>
      <AcpProvider>{ui}</AcpProvider>
    </WorkspaceTabsProvider>,
  )
}

describe('ACP 斜杠命令面板与 Antigravity CLI 自动安装交互', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.follow.mockImplementation(() => () => undefined)
  })

  afterEach(() => {
    cleanup()
  })

  it('内置 Antigravity 草稿未收到远端命令时展示核心兜底命令，支持行首 / 过滤与回车回填', async () => {
    mocks.call.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'mydshAcp/status') {
        return {
          enabled: true,
          profiles: [ANTIGRAVITY_PROFILE],
          probes: [
            {
              profileId: ANTIGRAVITY_PROFILE.id,
              available: true,
              executablePath: '/Users/luna/.local/bin/agy',
              agentName: 'Antigravity ACP Server',
              agentVersion: '1.5.23',
              protocolVersion: 1,
              supportsLoad: true,
              supportsList: true,
              authMethods: [],
              error: null,
              checkedAt: Date.now(),
            },
          ],
          catalogs: [],
          history: [],
          sessions: [],
        }
      }
      if (endpoint === 'mydshAcp/listSessions') return []
      return true
    })

    renderWithProviders(<AcpComposer sessionId={null} projectId={MOCK_PROJECT.id} visible />)

    const textarea = (await screen.findByLabelText('ACP 会话输入框')) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '/co', selectionStart: 3 } })

    expect(await screen.findByRole('option', { name: /\/compact/ })).toBeTruthy()
    fireEvent.keyDown(textarea, { key: 'Enter' })

    await waitFor(() => {
      expect(textarea.value).toBe('/compact ')
    })
  })

  it('收到会话实时下发的 availableCommands 后立即替换兜底列表，点击命令按钮可直接呼出面板', async () => {
    mocks.call.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'mydshAcp/status') {
        return {
          enabled: true,
          profiles: [ANTIGRAVITY_PROFILE],
          probes: [],
          catalogs: [],
          history: [],
          sessions: [],
        }
      }
      if (endpoint === 'mydshAcp/probeProfile') {
        return {
          profileId: ANTIGRAVITY_PROFILE.id,
          available: true,
          executablePath: '/Users/luna/.local/bin/agy',
          agentName: 'Antigravity ACP Server',
          agentVersion: '1.5.23',
          protocolVersion: 1,
          supportsLoad: true,
          supportsList: true,
          authMethods: [],
          error: null,
          checkedAt: Date.now(),
        }
      }
      return []
    })

    const liveSummary: AcpSessionSummary = {
      id: 'sess-live-1',
      remoteSessionId: 'remote-1',
      profileId: ANTIGRAVITY_PROFILE.id,
      profileName: 'Antigravity',
      projectId: MOCK_PROJECT.id,
      workspaceId: MOCK_PROJECT.id,
      cwd: MOCK_PROJECT.cwd!,
      title: '测试会话',
      status: 'idle',
      enabledDomains: [],
      currentModelId: null,
      availableModels: [],
      currentModeId: null,
      availableModes: [],
      availableCommands: [{ name: 'deploy', description: '发布当前分支', inputHint: '环境名' }],
      error: null,
      updatedAt: Date.now(),
    }

    renderWithProviders(
      <AcpComposer
        sessionId={liveSummary.id}
        projectId={MOCK_PROJECT.id}
        summary={liveSummary}
        visible
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: '添加内容或命令' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /斜杠命令/ }))
    expect(await screen.findByRole('option', { name: /\/deploy/ })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /\/grill-me/ })).toBeNull()
  })

  it('非内置引擎未下发命令时呈现诚实空态，不伪造 Antigravity 命令', async () => {
    mocks.call.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'mydshAcp/status') {
        return {
          enabled: true,
          profiles: [CUSTOM_PROFILE],
          probes: [
            {
              profileId: CUSTOM_PROFILE.id,
              available: true,
              executablePath: '/usr/local/bin/claude-acp',
              agentName: 'Custom ACP',
              agentVersion: '1.0.0',
              protocolVersion: 1,
              supportsLoad: false,
              supportsList: false,
              authMethods: [],
              error: null,
              checkedAt: Date.now(),
            },
          ],
          catalogs: [],
          history: [],
          sessions: [],
        }
      }
      return []
    })

    renderWithProviders(<AcpComposer sessionId={null} projectId={MOCK_PROJECT.id} visible />)
    fireEvent.click(await screen.findByRole('button', { name: '添加内容或命令' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /斜杠命令/ }))
    expect(await screen.findByText(/尚未下发斜杠命令/)).toBeTruthy()
  })

  it('探测发现本机缺失 agy CLI 时自动触发单次官方安装，失败后保留手动一键安装入口', async () => {
    let installCalls = 0
    mocks.call.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'mydshAcp/status') {
        return {
          enabled: true,
          profiles: [ANTIGRAVITY_PROFILE],
          probes: [],
          catalogs: [],
          history: [],
          sessions: [],
        }
      }
      if (endpoint === 'mydshAcp/probeProfile') {
        return {
          profileId: ANTIGRAVITY_PROFILE.id,
          available: false,
          executablePath: null,
          agentName: null,
          agentVersion: null,
          protocolVersion: null,
          supportsLoad: false,
          supportsList: false,
          authMethods: [],
          missingExecutable: true,
          error: '未检测到本机 agy CLI',
          checkedAt: Date.now(),
        }
      }
      if (endpoint === 'mydshAcp/installBuiltinCli') {
        installCalls += 1
        if (installCalls === 1) {
          throw new Error('网络超时，下载失败')
        }
        return {
          profileId: ANTIGRAVITY_PROFILE.id,
          installed: true,
          executablePath: '/Users/luna/.local/bin/agy',
          probe: {
            profileId: ANTIGRAVITY_PROFILE.id,
            available: true,
            executablePath: '/Users/luna/.local/bin/agy',
            agentName: 'Antigravity ACP Server',
            agentVersion: '1.5.23',
            protocolVersion: 1,
            supportsLoad: true,
            supportsList: true,
            authMethods: [],
            error: null,
            checkedAt: Date.now(),
          },
        }
      }
      return []
    })

    renderWithProviders(
      <>
        <AcpWorkspace placement="main" visibility="foreground" />
        <AcpPluginSettings />
      </>,
    )

    // 首次进入 ACP 视图且探测缺少 agy 时自动触发一次安装，失败后停止自动重试并露出手动安装按钮。
    await waitFor(() => {
      expect(installCalls).toBe(1)
    })
    const retryButton = await screen.findByRole('button', { name: '自动安装 Antigravity CLI' })
    expect(screen.getByRole('button', { name: '自动安装' })).toBeTruthy()

    // 手动点击一键安装后成功并立即刷新为就绪状态。
    fireEvent.click(retryButton)
    await waitFor(() => {
      expect(installCalls).toBe(2)
      expect(screen.getByText(/Antigravity ACP Server 1\.5\.23 已就绪/)).toBeTruthy()
    })
  })
})
