// @vitest-environment jsdom

/**
 * 验证左侧栏点击过期工作区 ID 的 ACP 历史会话时前端会自动归一化目标项目与工作区 ID，
 * 且在原生对话视图打开 ACP 会话失败时通过 `AcpWorkspaceAlert` 展示可关闭的错误横幅。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectSummary } from '../src/renderer/src/domain/project.ts'
import { resolveAcpComposerSelections } from '../src/renderer/src/features/acp/AcpComposerDockParts.tsx'
import { AcpProvider, type AcpContextValue } from '../src/renderer/src/features/acp/AcpProvider.tsx'
import type { AcpSessionSummary } from '../src/renderer/src/features/acp/acp-types.ts'
import { WorkspaceTabsProvider } from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { ChatLeftPanel } from '../src/renderer/src/pages/workspace/components/leftpanel/chat-leftpanel/index.tsx'
import { AcpWorkspaceAlert } from '../src/renderer/src/plugins/builtin/acp.tsx'
import { createAcpWorkspaceRpcMock } from './helpers/acp-workspace-fixture.ts'

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  follow: vi.fn(() => () => undefined),
  setView: vi.fn(),
  navigateProjectTab: vi.fn((_projectId: string, fn: () => void) => fn()),
}))

const MOVED_PROJECT: ProjectSummary = {
  id: 'managed-moved',
  managedProjectId: 'managed-moved',
  source: 'workspace',
  workspaceId: 'ws-new',
  name: 'MyDeepSeekHarness',
  cwd: '/Users/luna/project/MyDeepSeekHarness',
  displayPath: '~/project/MyDeepSeekHarness',
  paths: [
    {
      cwd: '/Users/luna/project/MyDeepSeekHarness',
      displayPath: '~/project/MyDeepSeekHarness',
      name: 'MyDeepSeekHarness',
      workspaceId: 'ws-new',
      isPrimary: true,
    },
  ],
  sessionIds: [],
  sessionCount: 0,
  lastActivity: 1_000,
}

const MOCK_SNAPSHOT = {
  activeView: 'conversation',
  navigationView: 'conversation',
  initialized: true,
  loadingSessions: false,
  hostStatus: { kind: 'ready' },
  projects: [MOVED_PROJECT],
  workProject: null as ProjectSummary | null,
  selectedProjectId: 'managed-moved' as string | null,
  selectedSessionId: null as string | null,
  newSessionProjectId: null as string | null,
  conversationWidth: null as number | null,
  composerHeight: 112,
  sessions: [],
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
  selectedProject: () => MOVED_PROJECT,
  setView: mocks.setView,
  setActiveAcpProjectId: vi.fn(),
  togglePinnedSession: vi.fn(),
  archiveSession: vi.fn(),
  renameWorkspace: vi.fn(async () => true),
  removeWorkspace: vi.fn(async () => true),
  revealProject: vi.fn(),
  renameSession: vi.fn(async () => true),
  forkSession: vi.fn(async () => true),
  reorderWorkspaceSession: vi.fn(),
  getSnapshot: () => MOCK_SNAPSHOT,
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
    selectSession: vi.fn(),
    selectSessionTab: vi.fn(),
    closeSessionTab: vi.fn(),
    selectFileTab: vi.fn(),
    closeFileTab: vi.fn(),
    pinFile: vi.fn(),
    navigateProjectTab: mocks.navigateProjectTab,
    createWorkspace: vi.fn(),
    createSession: vi.fn(),
  }),
  useOptionalProjectWorkspace: () => null,
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => MOCK_SNAPSHOT,
  useWorkspaceStore: () => MOCK_STORE,
}))

vi.mock('../src/renderer/src/hooks/useWorkspaceSelector.ts', async () => {
  const actual = await vi.importActual<
    typeof import('../src/renderer/src/hooks/useWorkspaceSelector.ts')
  >('../src/renderer/src/hooks/useWorkspaceSelector.ts')
  return {
    ...actual,
    useWorkspaceSelector: <T,>(selector: (snapshot: typeof MOCK_SNAPSHOT) => T) =>
      selector(MOCK_SNAPSHOT),
  }
})

describe('侧栏恢复历史 ACP 会话与非 ACP 视图错误提示', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MOCK_SNAPSHOT.activeView = 'conversation'
  })

  afterEach(() => {
    cleanup()
  })

  it('点击携带已删除旧 workspaceId 的历史 ACP 会话时以当前有效工作区发起 openSession，失败时在原生视图浮出错误横幅', async () => {
    const baseRpc = createAcpWorkspaceRpcMock()
    const staleHistoryItem = {
      remoteSessionId: 'remote-stale-1',
      profileId: 'builtin-antigravity',
      projectId: 'managed-moved',
      workspaceId: 'ws-deleted-old',
      cwd: '/Users/luna/MyProject/MyDeepSeekHarness',
      title: '迁址前的 ACP 历史会话',
      source: 'local' as const,
      updatedAt: 1_760_000_000_000,
    }
    mocks.call.mockImplementation(async (endpoint: string, args?: Record<string, unknown>) => {
      if (endpoint === 'mydshAcp/status') {
        const base = (await baseRpc.handleCall(endpoint, args)) as Record<string, unknown>
        return { ...base, history: [staleHistoryItem] }
      }
      if (endpoint === 'mydshAcp/openSession') {
        throw new Error('远端会话恢复失败测试')
      }
      return baseRpc.handleCall(endpoint, args)
    })

    const { rerender } = render(
      <WorkspaceTabsProvider>
        <AcpProvider>
          <ChatLeftPanel />
          <AcpWorkspaceAlert />
        </AcpProvider>
      </WorkspaceTabsProvider>,
    )

    const sessionButton = await screen.findByRole('button', { name: /^迁址前的 ACP 历史会话/ })
    fireEvent.click(sessionButton)

    await waitFor(() => {
      expect(mocks.call).toHaveBeenCalledWith('mydshAcp/openSession', {
        request: expect.objectContaining({
          profileId: 'builtin-antigravity',
          remoteSessionId: 'remote-stale-1',
          projectId: 'managed-moved',
          workspaceId: 'ws-new',
        }),
      })
    })
    expect(mocks.navigateProjectTab).toHaveBeenCalledWith('managed-moved', expect.any(Function))

    // 在原生对话视图失败时应直接浮出可见的错误横幅，而非静默无反馈。
    expect(await screen.findByText('ACP 会话操作失败')).toBeTruthy()
    expect(screen.getByText('远端会话恢复失败测试')).toBeTruthy()

    // 切到 ACP 视图时由底部 AcpComposer 承载，全局横幅自动隐藏避免重复展示。
    MOCK_SNAPSHOT.activeView = 'acp'
    rerender(
      <WorkspaceTabsProvider>
        <AcpProvider>
          <ChatLeftPanel />
          <AcpWorkspaceAlert />
        </AcpProvider>
      </WorkspaceTabsProvider>,
    )
    expect(screen.queryByText('ACP 会话操作失败')).toBeNull()
  })

  it('点击进入新路径的 ACP 会话切换到 ACP 视图并刷新列表后，同工作区搬家前的旧路径历史会话仍全部保留可见', async () => {
    const baseRpc = createAcpWorkspaceRpcMock()
    const historyItems = [
      {
        remoteSessionId: 'remote-new-1',
        profileId: 'builtin-antigravity',
        projectId: 'managed-moved',
        workspaceId: 'ws-new',
        cwd: '/Users/luna/project/MyDeepSeekHarness',
        title: '新路径会话 A',
        source: 'local' as const,
        updatedAt: 1_760_000_004_000,
      },
      {
        remoteSessionId: 'remote-old-2',
        profileId: 'builtin-antigravity',
        projectId: 'managed-moved',
        workspaceId: 'ws-deleted-old',
        cwd: '/Users/luna/MyProject/MyDeepSeekHarness',
        title: '旧路径会话 B',
        source: 'local' as const,
        updatedAt: 1_760_000_003_000,
      },
      {
        remoteSessionId: 'remote-old-3',
        profileId: 'builtin-antigravity',
        projectId: 'managed-moved',
        workspaceId: 'ws-deleted-old',
        cwd: '/Users/luna/MyProject/MyDeepSeekHarness',
        title: '旧路径会话 C',
        source: 'local' as const,
        updatedAt: 1_760_000_002_000,
      },
    ]
    mocks.call.mockImplementation(async (endpoint: string, args?: Record<string, unknown>) => {
      if (endpoint === 'mydshAcp/status') {
        const base = (await baseRpc.handleCall(endpoint, args)) as Record<string, unknown>
        return { ...base, history: historyItems }
      }
      if (endpoint === 'mydshAcp/openSession') {
        return {
          id: 'live-acp-new-1',
          profileId: 'builtin-antigravity',
          profileName: 'Antigravity',
          projectId: 'managed-moved',
          workspaceId: 'ws-new',
          cwd: '/Users/luna/project/MyDeepSeekHarness',
          remoteSessionId: 'remote-new-1',
          title: '新路径会话 A',
          status: 'idle',
          updatedAt: 1_760_000_004_000,
          enabledDomains: ['database', 'ssh'],
          availableModels: [],
          availableModes: [],
          availableCommands: [],
          currentModelId: null,
          currentModeId: null,
          error: null,
        }
      }
      if (endpoint === 'mydshAcp/listSessions') {
        return historyItems.map(item => ({
          ...item,
          workspaceId: 'ws-new',
          cwd: '/Users/luna/project/MyDeepSeekHarness',
        }))
      }
      return baseRpc.handleCall(endpoint, args)
    })

    const { rerender } = render(
      <WorkspaceTabsProvider>
        <AcpProvider>
          <ChatLeftPanel />
        </AcpProvider>
      </WorkspaceTabsProvider>,
    )

    const targetButton = await screen.findByRole('button', { name: /^新路径会话 A/ })
    expect(screen.getByRole('button', { name: /^旧路径会话 B/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^旧路径会话 C/ })).toBeTruthy()

    fireEvent.click(targetButton)
    await waitFor(() => {
      expect(mocks.setView).toHaveBeenCalledWith('acp')
    })

    // 模拟切入 ACP 视图后触发 useAcpHistorySync 刷新历史列表
    MOCK_SNAPSHOT.activeView = 'acp'
    rerender(
      <WorkspaceTabsProvider>
        <AcpProvider>
          <ChatLeftPanel />
        </AcpProvider>
      </WorkspaceTabsProvider>,
    )

    await waitFor(() => {
      expect(mocks.call).toHaveBeenCalledWith('mydshAcp/listSessions', {
        request: {
          profileId: 'builtin-antigravity',
          projectId: 'managed-moved',
          workspaceId: 'ws-new',
        },
      })
    })
    expect(screen.getByRole('button', { name: /^新路径会话 A/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^旧路径会话 B/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^旧路径会话 C/ })).toBeTruthy()
  })

  it('重开无快照的 starting 态历史会话先借用引擎目录展示已保存模型与强度，idle 后严格尊重真实目录', () => {
    const acp = {
      selectedProfileId: 'builtin-antigravity',
      profiles: [
        {
          id: 'builtin-antigravity',
          revision: 1,
          name: 'Antigravity',
          builtin: 'antigravity' as const,
          command: 'agy',
          args: ['acp'],
          sandbox: false,
          defaultDomains: [],
          disabled: false,
        },
      ],
      catalogs: {
        'builtin-antigravity': {
          profileId: 'builtin-antigravity',
          availableModels: [
            { id: 'model-a', name: '模型 A', description: null },
            { id: 'model-b', name: '模型 B', description: null },
            { id: 'model-c', name: '模型 C', description: null, efforts: [] },
          ],
          defaultModelId: 'model-a',
          availableThoughtLevels: [
            { id: 'low', name: 'Low', description: null },
            { id: 'high', name: 'High', description: null },
          ],
          defaultThoughtLevelId: 'high',
          availableModes: [{ id: 'default', name: 'Default', description: null }],
          defaultModeId: 'default',
          updatedAt: 1_000,
        },
      },
      draftModelId: 'model-a',
      draftThoughtLevelId: 'high',
      draftModeId: 'default',
      draftTurbo: false,
    } as unknown as AcpContextValue

    const startingSummary: AcpSessionSummary = {
      id: 'acp-1',
      remoteSessionId: 'remote-1',
      profileId: 'builtin-antigravity',
      profileName: 'Antigravity',
      projectId: 'managed-moved',
      workspaceId: 'ws-new',
      cwd: '/Users/luna/project/MyDeepSeekHarness',
      title: '无缓存历史会话',
      status: 'starting',
      enabledDomains: [],
      currentModelId: 'model-b',
      availableModels: [],
      currentThoughtLevelId: 'low',
      availableThoughtLevels: [],
      currentModeId: null,
      availableModes: [],
      error: null,
      updatedAt: 1_000,
    }

    const startingSelections = resolveAcpComposerSelections(acp, startingSummary)
    expect(startingSelections.currentModelId).toBe('model-b')
    expect(startingSelections.currentThoughtLevelId).toBe('low')
    expect(startingSelections.availableModels.map(item => item.id)).toEqual([
      'model-a',
      'model-b',
      'model-c',
    ])
    expect(startingSelections.availableThoughtLevels.map(item => item.id)).toEqual(['low', 'high'])

    const idleFixedSummary: AcpSessionSummary = {
      ...startingSummary,
      status: 'idle',
      currentModelId: 'model-c',
      availableModels: [{ id: 'model-c', name: '模型 C', description: null, efforts: [] }],
      currentThoughtLevelId: null,
      availableThoughtLevels: [],
    }
    const idleSelections = resolveAcpComposerSelections(acp, idleFixedSummary)
    expect(idleSelections.currentModelId).toBe('model-c')
    expect(idleSelections.currentThoughtLevelId).toBeNull()
    expect(idleSelections.availableThoughtLevels).toEqual([])
  })
})
