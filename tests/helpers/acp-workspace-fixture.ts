/**
 * ACP 渲染层工作区单测的静态夹具与远程 RPC 模拟器：
 * 集中维护模型/模式目录、基础会话快照与 `mydshAcp/*` 路由，避免单测文件超长。
 */
import type { AcpSessionSummary } from '../../src/renderer/src/features/acp/acp-types.ts'

/** 夹具使用的固定 ACP 会话标识。 */
export const ACP_FIXTURE_SESSION_ID = '11111111-1111-4111-8111-111111111111'

/** 夹具内置的推理强度目录。 */
export const ACP_FIXTURE_THOUGHT_LEVELS = [
  { id: 'low', name: 'Low', description: null },
  { id: 'medium', name: 'Medium', description: null },
  { id: 'high', name: 'High', description: null },
  { id: 'xhigh', name: 'Extra', description: null },
]

/** 夹具内置的 ACP 模型目录（含剩余额度与各模型独立推理强度）。 */
export const ACP_FIXTURE_MODELS = [
  {
    id: 'gemini-pro',
    name: 'Gemini Pro',
    description: null,
    efforts: ACP_FIXTURE_THOUGHT_LEVELS,
    quota: { remainingPercent: 82, resetAt: '2h', label: null },
  },
  {
    id: 'gemini-flash',
    name: 'Gemini Flash',
    description: null,
    efforts: ACP_FIXTURE_THOUGHT_LEVELS.slice(0, 3),
  },
  {
    id: 'orchestrator',
    name: 'Orchestrator',
    description: null,
    efforts: [],
  },
]

/** 夹具内置的 ACP 权限模式目录。 */
export const ACP_FIXTURE_MODES = [
  { id: 'default', name: 'Default', description: 'Ask before edits and commands.' },
  { id: 'auto', name: 'Auto', description: 'Approve edits and safe commands.' },
  { id: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
]

/** 夹具默认的活动 ACP 会话摘要。 */
export const ACP_FIXTURE_BASE_SESSION: AcpSessionSummary = {
  id: ACP_FIXTURE_SESSION_ID,
  remoteSessionId: 'remote-1',
  profileId: 'builtin-antigravity',
  profileName: 'Antigravity',
  projectId: 'ws-2',
  workspaceId: 'ws-2',
  cwd: 'E:\\Projects\\RainyView',
  title: '新 ACP 会话',
  status: 'idle',
  enabledDomains: ['database', 'ssh'],
  currentModelId: 'gemini-pro',
  availableModels: ACP_FIXTURE_MODELS,
  currentThoughtLevelId: 'high',
  availableThoughtLevels: ACP_FIXTURE_THOUGHT_LEVELS,
  currentModeId: 'default',
  availableModes: ACP_FIXTURE_MODES,
  turbo: false,
  usage: {
    contextUsed: 4096,
    contextSize: 32768,
    inputTokens: 1200,
    outputTokens: 300,
    cachedReadTokens: null,
    totalTokens: 1500,
    costAmount: 0.05,
    costCurrency: 'USD',
  },
  error: null,
  updatedAt: 2_000,
}

const ACP_FIXTURE_STATUS_PAYLOAD = {
  enabled: true,
  profiles: [
    {
      id: 'builtin-antigravity',
      revision: 1,
      name: 'Antigravity',
      builtin: 'antigravity',
      command: 'agy',
      args: ['acp'],
      sandbox: false,
      defaultDomains: ['database', 'ssh'],
      disabled: false,
    },
  ],
  probes: [
    {
      profileId: 'builtin-antigravity',
      available: true,
      executablePath: '/usr/local/bin/agy',
      agentName: 'Antigravity ACP Server',
      agentVersion: '1.5.20',
      protocolVersion: 1,
      supportsLoad: true,
      supportsList: true,
      authMethods: [],
      availableModels: ACP_FIXTURE_MODELS,
      defaultModelId: 'gemini-pro',
      availableThoughtLevels: ACP_FIXTURE_THOUGHT_LEVELS,
      defaultThoughtLevelId: 'high',
      availableModes: ACP_FIXTURE_MODES,
      defaultModeId: 'default',
      error: null,
      checkedAt: 1,
    },
  ],
  catalogs: [
    {
      profileId: 'builtin-antigravity',
      availableModels: ACP_FIXTURE_MODELS,
      defaultModelId: 'gemini-pro',
      availableThoughtLevels: ACP_FIXTURE_THOUGHT_LEVELS,
      defaultThoughtLevelId: 'high',
      availableModes: ACP_FIXTURE_MODES,
      defaultModeId: 'default',
      updatedAt: 1,
    },
  ],
  history: [
    {
      profileId: 'builtin-antigravity',
      remoteSessionId: 'remote-history-1',
      projectId: 'ws-1',
      workspaceId: 'ws-1',
      cwd: '/E:/Projects/MyDeepSeekHarness',
      title: 'Greeting And Hello',
      source: 'local',
      updatedAt: 1_000,
    },
  ],
  sessions: [],
}

/** 创建带会话可变状态的 `mydshAcp/*` 模拟 RPC 处理器，供单测注入 `callRemote` 与 `followRemote`。 */
export function createAcpWorkspaceRpcMock() {
  let currentSession: AcpSessionSummary = ACP_FIXTURE_BASE_SESSION

  const handleCall = async (endpoint: string, args?: Record<string, unknown>) => {
    if (endpoint === 'mydshAcp/status') return ACP_FIXTURE_STATUS_PAYLOAD
    if (endpoint === 'mydshAcp/setEnabled') return Boolean(args?.enabled)
    if (endpoint === 'mydshAcp/saveProfile') {
      return {
        ...(args?.request as Record<string, unknown>),
        id: 'builtin-antigravity',
        revision: 2,
        builtin: 'antigravity',
      }
    }
    if (endpoint === 'mydshAcp/listSessions') {
      const request = args?.request as { projectId?: string } | undefined
      return request?.projectId === 'ws-2'
        ? [
            {
              profileId: 'builtin-antigravity',
              remoteSessionId: 'remote-history-rainy',
              projectId: 'ws-2',
              workspaceId: 'ws-2',
              cwd: '/E:/Projects/RainyView',
              title: 'RainyView 历史对话',
              source: 'remote',
              updatedAt: 1_500,
            },
          ]
        : [
            {
              profileId: 'builtin-antigravity',
              remoteSessionId: 'remote-history-1',
              projectId: 'ws-1',
              workspaceId: 'ws-1',
              cwd: '/E:/Projects/MyDeepSeekHarness',
              title: 'Greeting And Hello',
              source: 'remote',
              updatedAt: 1_000,
            },
          ]
    }
    if (endpoint === 'mydshAcp/createSession') {
      currentSession = { ...ACP_FIXTURE_BASE_SESSION }
      return currentSession
    }
    if (endpoint === 'mydshAcp/setModel') {
      const nextModelId = String(args?.modelId)
      const nextEfforts = ACP_FIXTURE_MODELS.find(item => item.id === nextModelId)?.efforts ?? []
      currentSession = {
        ...currentSession,
        currentModelId: nextModelId,
        availableThoughtLevels: nextEfforts,
        currentThoughtLevelId: nextEfforts.length > 0 ? 'high' : null,
      }
      return currentSession
    }
    if (endpoint === 'mydshAcp/setThoughtLevel') {
      currentSession = { ...currentSession, currentThoughtLevelId: String(args?.thoughtLevelId) }
      return currentSession
    }
    if (endpoint === 'mydshAcp/setMode') {
      currentSession = { ...currentSession, currentModeId: String(args?.modeId) }
      return currentSession
    }
    if (endpoint === 'mydshAcp/setTurbo') {
      const enabled = Boolean(args?.enabled)
      currentSession = {
        ...currentSession,
        turbo: enabled,
        ...(enabled ? { currentModeId: 'auto' } : {}),
      }
      return currentSession
    }
    if (
      endpoint === 'mydshAcp/prompt' ||
      endpoint === 'mydshAcp/respondPermission' ||
      endpoint === 'mydshAcp/respondInteraction' ||
      endpoint === 'mydshAcp/closeSession' ||
      endpoint === 'mydshAcp/deleteSession'
    ) {
      return true
    }
    return null
  }

  return {
    getCurrentSession: () => currentSession,
    handleCall,
  }
}
