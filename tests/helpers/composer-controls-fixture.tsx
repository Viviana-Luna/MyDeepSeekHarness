/**
 * Composer 控件与待响应面板单元测试共享夹具（运行在 Vitest jsdom 环境）：
 * 提供可重置的 WorkspaceSnapshot / WorkspaceStore 模拟实例、无动效 Ant Design 渲染包装
 * 以及计划审阅夹具，避免大型控件测试文件超过行数上限。
 */
import { render as rtlRender } from '@testing-library/react'
import { ConfigProvider } from 'antd'
import type { ReactElement } from 'react'
import { vi } from 'vitest'

import type { SessionModels } from '../../src/renderer/src/domain/session-controls.ts'
import type { HostStatus } from '../../src/renderer/src/platform/contracts.ts'

/** 权限选项快照结构。 */
export interface PermissionSnapshot {
  currentValue: string
  options: { value: string; name: string; selectable: boolean }[]
}

/** 构造可供 Composer / Selector 组件共享的隔离测试状态与 store 桩。 */
export function createComposerControlsFixture() {
  const permissionSelection: PermissionSnapshot = {
    currentValue: 'workspace-write',
    options: [
      { value: 'workspace-write', name: 'workspace-write', selectable: true },
      { value: 'danger-full-access', name: 'danger-full-access', selectable: true },
      { value: 'read-only', name: 'read-only', selectable: true },
    ],
  }

  const session = {
    sessionId: '会话-1',
    updatedAt: 1,
    running: false,
    blank: false,
    projections: {
      asOfSeq: 1,
      values: {
        tokenUsage: {
          uncachedInputTokens: 1_200,
          cacheReadTokens: 40_000,
          cacheWriteTokens: 0,
          outputTokens: 9_000,
        },
        contextPressure: { projectedTokens: 42_000, contextWindow: 128_000 },
        sessionStats: {
          turns: 1,
          steps: 2,
          llmMs: 900,
          toolMs: 0,
          ttftSteps: 1,
          ttftMs: 300,
          decodeMs: 600,
          decodeTokens: 9_000,
        },
      },
    },
  }

  const snapshot = {
    selectedSessionId: '会话-1' as string | null,
    activeView: 'conversation',
    newSessionProjectId: null as string | null,
    newSessionDraft: '',
    hostStatus: { kind: 'ready', ownership: 'external', identity: {} } as HostStatus,
    sessionPermission: permissionSelection as PermissionSnapshot | null,
    permissionCatalogError: null as string | null,
    loadingPermissionCatalog: false,
    permissionSelection,
    sessionModels: {
      default: { provider: '提供方', model: 'flash' },
      routableProviders: ['提供方'],
      current: { provider: '提供方', model: 'flash', reasoningEffort: 'high' },
      routable: true,
      groups: [
        {
          id: '提供方',
          name: '模型提供方',
          models: [
            {
              id: 'flash',
              name: 'Flash',
              reasoning: {
                efforts: [
                  { id: 'high', name: '高' },
                  { id: 'max', name: '最大' },
                ],
                defaultEffort: 'high',
              },
            },
            {
              id: 'pro',
              name: 'Pro',
              reasoning: {
                efforts: [
                  { id: 'low', name: '低' },
                  { id: 'max', name: '最大' },
                ],
                defaultEffort: 'low',
              },
            },
          ],
        },
      ],
      failures: [],
    } as SessionModels | null,
    loadingSessionModels: false,
    selectingSessionModel: false,
    switchingPermissionPreset: false,
    sessionModelsError: null as string | null,
    awaitingResponseSessionIds: [] as string[],
    sessionQueue: { items: [], totalCount: 0, omittedCount: 0, truncated: false },
    creatingSession: false,
    sendingMessage: false,
    choosingAttachments: false,
    sessionDrafts: { '会话-1': '' } as Record<string, string>,
    sessionAttachments: {} as Record<string, readonly unknown[]>,
    busyEnter: 'queue' as const,
    error: null as string | null,
    pendingInteractions: [] as unknown[],
    composerHeight: 112,
    navigationWidth: 260,
    informationWidth: 260,
  }

  const store = {
    selectedSession: vi.fn<() => typeof session | undefined>(() => session),
    getSnapshot: vi.fn(() => snapshot),
    loadSessionModels: vi.fn(async () => true),
    loadPermissionCatalog: vi.fn(async () => true),
    selectSessionModel: vi.fn(async () => true),
    selectPermissionPreset: vi.fn(async () => true),
    chooseSessionAttachments: vi.fn(async () => true),
    removeSessionAttachment: vi.fn(),
    clearSessionAttachments: vi.fn(),
    clearSessionDraft: vi.fn(),
    setSessionDraft: vi.fn(),
    setNewSessionDraft: vi.fn(),
    ensureComposerSession: vi.fn(async () => '新会话-1' as string | null),
    submitComposerInput: vi.fn(async () => true),
    sendMessage: vi.fn(async () => true),
    cancelSession: vi.fn(async () => undefined),
    respondPendingInteraction: vi.fn(async () => ({ accepted: true as const })),
    openPlanPreview: vi.fn(),
    closePlanPreview: vi.fn(),
  }

  return { session, snapshot, store }
}

/** 夹具实例类型。 */
export type ComposerControlsFixture = ReturnType<typeof createComposerControlsFixture>

/** 在禁用 Ant Design 动效的 ConfigProvider 中渲染组件，规避 jsdom 过渡时序干扰。 */
export function renderWithoutMotion(element: ReactElement) {
  return rtlRender(element, {
    wrapper: ({ children }) => (
      <ConfigProvider theme={{ token: { motion: false } }}>{children}</ConfigProvider>
    ),
  })
}

/** 构造包含长 Markdown 计划正文的审阅交互载荷。 */
export function buildPlanReviewInteraction() {
  return {
    kind: 'question' as const,
    key: 'question:plan-1',
    questions: [
      {
        id: 'plan-review',
        question: '审阅计划',
        detail:
          '# 周末行程\n\n先确定交通，再安排游览。\n\n' +
          '| 时间 | 行程 |\n| --- | --- |\n| 早晨 | 出发 |\n'.repeat(100),
        options: [{ label: 'Approve' }, { label: 'Keep planning' }],
        intent: { kind: 'plan-review' as const, approve: 'Approve', callId: 'plan-call-1' },
      },
    ],
  }
}
