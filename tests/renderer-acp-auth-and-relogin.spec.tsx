/**
 * 前端 ACP 登录、退出登录、切换账号与会话内鉴权失效重登卡片渲染测试。
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AcpContextValue } from '../src/renderer/src/features/acp/AcpProvider.tsx'
import type {
  AcpAuthResult,
  AcpEngineProfile,
  AcpProbeResult,
  AcpTimelineItem,
} from '../src/renderer/src/features/acp/acp-types.ts'

const hoisted = vi.hoisted(() => ({
  acpValue: null as AcpContextValue | null,
  project: {
    id: 'project:demo',
    name: 'DemoProject',
    cwd: '/tmp/demo',
    source: 'workspace',
    workspaceId: 'ws-demo',
    paths: [],
  },
}))

vi.mock('../src/renderer/src/features/acp/AcpProvider.tsx', () => ({
  useAcp: () => {
    if (!hoisted.acpValue) throw new Error('missing mock acp context')
    return hoisted.acpValue
  },
  useOptionalAcp: () => hoisted.acpValue,
  useOptionalAcpSession: () => undefined,
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => ({
    hostStatus: { kind: 'ready' },
    projects: [hoisted.project],
    workProject: null,
    selectedProjectId: hoisted.project.id,
    conversationWidth: null,
    composerHeight: 120,
  }),
  useWorkspaceStore: () => ({
    setConversationWidth: vi.fn(),
    setView: vi.fn(),
  }),
}))

vi.mock('../src/renderer/src/hooks/useWorkspaceSelector.ts', () => ({
  shallowEqual: (a: unknown, b: unknown) => a === b,
  useWorkspaceSelector: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      hostStatus: { kind: 'ready' },
      composerHeight: 120,
      conversationWidth: null,
    }),
}))

vi.mock(
  '../src/renderer/src/pages/workspace/components/rightpanel/chat-rightpanel/SessionPresetPicker.tsx',
  () => ({
    SessionPresetPicker: () => <div data-testid="preset-picker" />,
  }),
)

import { AcpComposer } from '../src/renderer/src/features/acp/AcpComposer.tsx'
import { AcpMessageList } from '../src/renderer/src/features/acp/AcpMessageList.tsx'
import { AcpWorkspace } from '../src/renderer/src/features/acp/AcpWorkspace.tsx'
import { AcpPluginSettings } from '../src/renderer/src/features/plugins/AcpPluginSettings.tsx'

const ANTIGRAVITY_PROFILE: AcpEngineProfile = {
  id: 'builtin-antigravity',
  revision: 1,
  name: 'Antigravity',
  builtin: 'antigravity',
  command: 'agy',
  args: ['acp'],
  sandbox: false,
  defaultDomains: ['database', 'ssh'],
  disabled: false,
}

const CUSTOM_PROFILE: AcpEngineProfile = {
  id: 'custom-agent',
  revision: 1,
  name: 'Custom Agent',
  builtin: null,
  command: 'custom-acp',
  args: [],
  sandbox: false,
  defaultDomains: [],
  disabled: false,
}

const AUTH_METHODS = [
  {
    id: 'oauth-personal',
    name: 'Log in with Google',
    description: 'Google',
    type: 'agent' as const,
  },
  {
    id: 'oauth-business',
    name: 'Log in with Gemini Enterprise',
    description: 'Enterprise',
    type: 'agent' as const,
  },
]

function makeProbe(overrides: Partial<AcpProbeResult> = {}): AcpProbeResult {
  return {
    profileId: ANTIGRAVITY_PROFILE.id,
    available: false,
    executablePath: '/usr/local/bin/agy',
    agentName: 'Antigravity ACP Server',
    agentVersion: '1.5.23',
    protocolVersion: 1,
    supportsLoad: true,
    supportsList: true,
    supportsLogout: true,
    authMethods: AUTH_METHODS,
    authRequired: true,
    error: 'Antigravity 尚未登录或登录态已过期，请点击「登录」完成授权',
    checkedAt: 1_000,
    ...overrides,
  }
}

function makeMockAcp(overrides: Partial<AcpContextValue> = {}): AcpContextValue {
  return {
    enabled: true,
    togglingEnabled: false,
    profiles: [ANTIGRAVITY_PROFILE],
    probes: { [ANTIGRAVITY_PROFILE.id]: makeProbe() },
    catalogs: {},
    selectedProfileId: ANTIGRAVITY_PROFILE.id,
    draftProjectId: hoisted.project.id,
    draftModelId: null,
    draftThoughtLevelId: null,
    draftModeId: null,
    draftTurbo: false,
    history: [],
    loadingHistory: false,
    sessionOrder: [],
    activeSessionId: null,
    busy: false,
    probingProfileId: null,
    installingProfileId: null,
    authenticatingProfileId: null,
    loggingOutProfileId: null,
    error: null,
    profileModalOpen: false,
    editingProfile: null,
    clearError: vi.fn(),
    setEnabled: vi.fn(async () => true),
    selectProfile: vi.fn(),
    setDraftModelId: vi.fn(),
    setDraftThoughtLevelId: vi.fn(),
    setDraftModeId: vi.fn(),
    setDraftTurbo: vi.fn(),
    openNewDraft: vi.fn(),
    openProfileModal: vi.fn(),
    closeProfileModal: vi.fn(),
    refreshStatus: vi.fn(async () => undefined),
    probeProfile: vi.fn(async () => null),
    installBuiltinCli: vi.fn(async () => null),
    authenticateProfile: vi.fn(async () => null),
    cancelAuthentication: vi.fn(),
    logoutProfile: vi.fn(async () => null),
    saveProfile: vi.fn(async () => true),
    removeProfile: vi.fn(async () => true),
    refreshHistory: vi.fn(async () => undefined),
    startNewSession: vi.fn(async () => true),
    openHistorySession: vi.fn(async () => undefined),
    selectSession: vi.fn(),
    closeSession: vi.fn(async () => undefined),
    deleteSession: vi.fn(async () => true),
    sendPrompt: vi.fn(async () => true),
    updateQueue: vi.fn(async () => true),
    cancelTurn: vi.fn(async () => undefined),
    answerPermission: vi.fn(async () => undefined),
    answerInteraction: vi.fn(async () => undefined),
    changeModel: vi.fn(async () => undefined),
    changeThoughtLevel: vi.fn(async () => undefined),
    changeModelSelection: vi.fn(async () => undefined),
    changeMode: vi.fn(async () => undefined),
    changeTurbo: vi.fn(async () => undefined),
    ...overrides,
  }
}

beforeEach(() => {
  hoisted.acpValue = makeMockAcp()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('ACP 设置页登录、切换账号与退出登录交互', () => {
  it('未登录时展示一键登录与多方式下拉菜单，已就绪且支持登出时展示重新登录与退出登录', () => {
    const authenticateProfile = vi.fn(async () => null)
    const cancelAuthentication = vi.fn()
    const logoutProfile = vi.fn(async () => null)
    hoisted.acpValue = makeMockAcp({
      authenticateProfile,
      cancelAuthentication,
      logoutProfile,
    })

    const { rerender } = render(<AcpPluginSettings />)
    fireEvent.click(screen.getByRole('button', { name: '登录' }))
    expect(authenticateProfile).toHaveBeenCalledWith(ANTIGRAVITY_PROFILE.id, {
      methodId: 'oauth-personal',
    })

    fireEvent.click(screen.getByRole('button', { name: '选择其他登录方式' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Gemini Enterprise 登录/u }))
    expect(authenticateProfile).toHaveBeenLastCalledWith(ANTIGRAVITY_PROFILE.id, {
      methodId: 'oauth-business',
    })

    hoisted.acpValue = makeMockAcp({
      authenticatingProfileId: ANTIGRAVITY_PROFILE.id,
      authenticateProfile,
      cancelAuthentication,
      logoutProfile,
    })
    rerender(<AcpPluginSettings />)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(cancelAuthentication).toHaveBeenCalledWith(ANTIGRAVITY_PROFILE.id)

    hoisted.acpValue = makeMockAcp({
      profiles: [ANTIGRAVITY_PROFILE, CUSTOM_PROFILE],
      probes: {
        [ANTIGRAVITY_PROFILE.id]: makeProbe({
          available: true,
          authRequired: false,
          supportsLogout: true,
          error: null,
        }),
        [CUSTOM_PROFILE.id]: makeProbe({
          profileId: CUSTOM_PROFILE.id,
          available: true,
          authRequired: false,
          supportsLogout: false,
          authMethods: [],
          error: null,
        }),
      },
      authenticateProfile,
      cancelAuthentication,
      logoutProfile,
    })
    rerender(<AcpPluginSettings />)
    expect(screen.getAllByRole('button', { name: '退出登录' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '重新登录' }))
    expect(authenticateProfile).toHaveBeenLastCalledWith(ANTIGRAVITY_PROFILE.id, {
      methodId: 'oauth-personal',
      forceLogoutFirst: true,
    })
    fireEvent.click(screen.getByRole('button', { name: '退出登录' }))
    expect(logoutProfile).toHaveBeenCalledWith(ANTIGRAVITY_PROFILE.id)
  })
})

describe('ACP 会话内与草稿态鉴权失效重登卡片', () => {
  it('会话时间轴出现鉴权失效消息时展示重新登录按钮，完成登录后切换为已恢复状态', async () => {
    const authResult: AcpAuthResult = {
      profileId: ANTIGRAVITY_PROFILE.id,
      methodId: 'oauth-personal',
      authenticated: true,
      probe: makeProbe({ available: true, authRequired: false, error: null, checkedAt: 5_000 }),
    }
    const authenticateProfile = vi.fn(async () => authResult)
    // 故意保留一条早于报错消息的旧可用探测缓存，验证不会被误判为已重新登录。
    hoisted.acpValue = makeMockAcp({
      probes: {
        [ANTIGRAVITY_PROFILE.id]: makeProbe({
          available: true,
          authRequired: false,
          error: null,
          checkedAt: 1_000,
        }),
      },
      authenticateProfile,
    })
    const items: AcpTimelineItem[] = [
      { kind: 'user', id: 'u1', text: '继续帮我修这个 Bug', createdAt: 1_500 },
      {
        kind: 'notice',
        id: 'n1',
        tone: 'error',
        text: 'Antigravity 尚未登录或登录态已过期，请点击「登录」完成授权',
        authRequired: true,
        createdAt: 2_000,
      },
    ]

    render(
      <AcpMessageList
        sessionKey="session-1"
        profileId={ANTIGRAVITY_PROFILE.id}
        items={items}
        projectCwd="/tmp/demo"
        running={false}
      />,
    )

    const reloginButton = screen.getByRole('button', { name: '重新登录' })
    fireEvent.click(reloginButton)
    expect(authenticateProfile).toHaveBeenCalledWith(ANTIGRAVITY_PROFILE.id, {
      methodId: 'oauth-personal',
      sessionId: 'session-1',
    })
    await waitFor(() => {
      expect(screen.getByText('已完成重新登录，可以继续发送消息')).toBeTruthy()
    })
  })

  it('空态工作区与输入区告警在未登录时均提供一键登录/重新登录入口', () => {
    const authenticateProfile = vi.fn(async () => null)
    hoisted.acpValue = makeMockAcp({
      error: 'Antigravity 尚未登录或登录态已过期，请点击「登录」完成授权',
      authenticateProfile,
    })

    render(<AcpWorkspace placement="main" visibility="foreground" />)
    fireEvent.click(screen.getByRole('button', { name: '登录 Antigravity' }))
    expect(authenticateProfile).toHaveBeenCalledWith(ANTIGRAVITY_PROFILE.id, {
      methodId: 'oauth-personal',
    })

    cleanup()
    render(<AcpComposer sessionId={null} projectId={hoisted.project.id} projectReady visible />)
    fireEvent.click(screen.getByRole('button', { name: '重新登录' }))
    expect(authenticateProfile).toHaveBeenLastCalledWith(ANTIGRAVITY_PROFILE.id, {
      methodId: 'oauth-personal',
      sessionId: null,
    })
  })
})
