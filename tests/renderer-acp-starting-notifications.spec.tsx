// @vitest-environment jsdom
/**
 * ACP 历史会话恢复（`starting`）与运行态/完成通知隔离回归测试：
 * - 验证 `AcpSessionStore` 仅在真实执行对话轮次（`running`）时将 `meta.running` 置为 `true`，
 *   历史恢复阶段（`starting`）不会触发侧栏/顶栏转圈、项目活跃计数或残留流式光标；
 * - 验证 `DesktopNotificationsProvider` 仅对 `running -> idle / error` 派发回合完成/出错通知，
 *   用户打开历史会话后切走、后台 `starting -> idle / error` 结束时不会误发「ACP 会话已完成回复」。
 */
import { act, cleanup, render, screen } from '@testing-library/react'
import { GlassProvider } from 'my-liquid-glass-ui'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectSummary } from '../src/renderer/src/domain/project.ts'
import { buildProjectSortSignals } from '../src/renderer/src/domain/project-order.ts'
import {
  applyAcpSessionEvent,
  createInitialAcpSessionState,
} from '../src/renderer/src/features/acp/acp-reducer.ts'
import {
  AcpSessionStore,
  type AcpLiveSessionMeta,
} from '../src/renderer/src/features/acp/acp-session-store.ts'
import type { AcpSessionSummary } from '../src/renderer/src/features/acp/acp-types.ts'
import { DesktopNotificationsProvider } from '../src/renderer/src/features/notifications/DesktopNotificationsProvider.tsx'
import {
  dismissInAppToast,
  inAppToaster,
} from '../src/renderer/src/features/notifications/in-app-toast.ts'
import {
  buildProjectPreviewModel,
  resolveAcpTurnNotificationTone,
} from '../src/renderer/src/features/notifications/notification-model.ts'

const mocks = vi.hoisted(() => ({
  acpMetaList: [] as readonly AcpLiveSessionMeta[],
  activeAcpSessionId: null as string | null,
  activeView: 'conversation' as string,
  selectedSessionId: 'native-other' as string | null,
  showOsNotification: vi.fn(async () => ({ shown: true })),
}))

const TEST_PROJECT: ProjectSummary = {
  id: 'proj-alpha',
  name: 'Alpha',
  source: 'legacy',
  cwd: '/work/alpha',
  displayPath: '/work/alpha',
  sessionCount: 0,
  lastActivity: 1_000,
}

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => ({
    activeView: mocks.activeView,
    selectedSessionId: mocks.selectedSessionId,
    sessions: [],
    projects: [TEST_PROJECT],
    workProject: null,
    pendingInteractionsBySession: {},
    settings: {
      notificationsEnabled: true,
      notifyOnApproval: true,
      notifyOnComplete: true,
      osNotificationMode: 'always',
      toastPosition: 'top-right',
    },
  }),
  useWorkspaceStore: () => ({
    setView: vi.fn(),
    selectSession: vi.fn(),
    respondPendingInteraction: vi.fn(),
  }),
}))

vi.mock('../src/renderer/src/features/acp/AcpProvider.tsx', () => ({
  useOptionalAcp: () => ({
    activeSessionId: mocks.activeAcpSessionId,
    selectSession: vi.fn(),
    answerPermission: vi.fn(),
  }),
  useOptionalAcpLiveSessionsMeta: () => mocks.acpMetaList,
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useOptionalProjectWorkspace: () => null,
}))

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function createSummary(
  status: AcpSessionSummary['status'],
  overrides?: Partial<AcpSessionSummary>,
): AcpSessionSummary {
  return {
    id: 'acp-history-1',
    remoteSessionId: 'remote-history-1',
    profileId: 'builtin-antigravity',
    profileName: 'Antigravity',
    projectId: 'proj-alpha',
    workspaceId: 'ws-alpha',
    cwd: '/work/alpha',
    title: '早已结束的历史会话',
    status,
    enabledDomains: [],
    currentModelId: null,
    availableModels: [],
    currentThoughtLevelId: null,
    availableThoughtLevels: [],
    currentModeId: null,
    availableModes: [],
    error: status === 'error' ? '测试异常' : null,
    updatedAt: 1_760_000_000_000,
    ...overrides,
  }
}

function renderNotificationsProvider() {
  return (
    <GlassProvider theme="dark" syncDocumentRoot={false}>
      <DesktopNotificationsProvider>
        <div />
      </DesktopNotificationsProvider>
    </GlassProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.acpMetaList = []
  mocks.activeAcpSessionId = null
  mocks.activeView = 'conversation'
  mocks.selectedSessionId = 'native-other'
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  Object.defineProperty(window, 'dshDesktop', {
    configurable: true,
    value: {
      notifications: {
        show: mocks.showOsNotification,
        onActivated: () => () => undefined,
        listActivities: async () => [],
        onActivityEvent: () => () => undefined,
      },
    },
  })
  const style = document.createElement('style')
  style.dataset.testAcpNotifPopover = 'true'
  style.textContent = '[popover]{display:block!important;}'
  document.head.appendChild(style)
})

afterEach(() => {
  dismissInAppToast(undefined, inAppToaster)
  cleanup()
  document.head.querySelector('style[data-test-acp-notif-popover="true"]')?.remove()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ACP starting 状态与运行态/完成通知隔离', () => {
  it('AcpSessionStore 与 reducer 将 starting 与 running 彻底解耦，不误标运行态且收口旧流式标记', () => {
    const store = new AcpSessionStore()
    store.setOrder(['acp-history-1'])
    store.updateSession('acp-history-1', () =>
      createInitialAcpSessionState(createSummary('starting')),
    )

    const startingMeta = store.getMetaList()[0]
    expect(startingMeta?.status).toBe('starting')
    expect(startingMeta?.running).toBe(false)
    expect(startingMeta?.phaseLabel).toBe('正在连接引擎…')

    const startingSnapshotState = applyAcpSessionEvent(
      createInitialAcpSessionState(createSummary('starting')),
      {
        type: 'snapshot',
        snapshot: {
          session: createSummary('starting'),
          timeline: [
            {
              kind: 'assistant',
              id: 'msg-1',
              text: '历史消息',
              streaming: true,
              createdAt: 1_000,
            },
          ],
          pendingPermissions: [],
          pendingInteractions: [],
        },
      },
      true,
    )
    expect(startingSnapshotState.timeline[0]).toMatchObject({
      kind: 'assistant',
      streaming: false,
    })

    const settledBySession = applyAcpSessionEvent(
      {
        ...createInitialAcpSessionState(createSummary('running')),
        timeline: [
          {
            kind: 'thought',
            id: 'thought-1',
            text: '思考中',
            streaming: true,
            createdAt: 1_000,
          },
        ],
      },
      { type: 'session', session: createSummary('starting') },
      true,
    )
    expect(settledBySession.timeline[0]).toMatchObject({
      kind: 'thought',
      streaming: false,
    })

    store.patchSummary('acp-history-1', createSummary('running'))
    expect(store.getMetaList()[0]?.running).toBe(true)

    store.patchSummary('acp-history-1', createSummary('idle'))
    expect(store.getMetaList()[0]?.running).toBe(false)
    expect(store.getMetaList()[0]?.phaseLabel).toBeNull()
  })

  it('starting 状态不计入项目预览或项目排序的运行中计数，且跃迁规则拦截 starting 与 closed', () => {
    expect(resolveAcpTurnNotificationTone('starting', 'idle')).toBeNull()
    expect(resolveAcpTurnNotificationTone('starting', 'error')).toBeNull()
    expect(resolveAcpTurnNotificationTone(undefined, 'idle')).toBeNull()
    expect(resolveAcpTurnNotificationTone('running', 'closed')).toBeNull()
    expect(resolveAcpTurnNotificationTone('running', 'idle')).toBe('complete')
    expect(resolveAcpTurnNotificationTone('running', 'error')).toBe('error')

    const startingMeta: AcpLiveSessionMeta = {
      id: 'acp-history-1',
      remoteSessionId: 'remote-history-1',
      profileId: 'builtin-antigravity',
      profileName: 'Antigravity',
      projectId: 'proj-alpha',
      cwd: '/work/alpha',
      title: '早已结束的历史会话',
      status: 'starting',
      running: false,
      unread: false,
      updatedAt: 1_760_000_000_000,
      phaseLabel: '正在连接引擎…',
    }

    const preview = buildProjectPreviewModel({
      workProject: null,
      projects: [TEST_PROJECT],
      selectedProjectId: 'proj-alpha',
      sessions: [],
      unreadSessionIds: [],
      awaitingResponseSessionIds: [],
      pendingInteractionsBySession: {},
      nativeActivities: {},
      acpLiveSessions: [startingMeta],
    })
    expect(preview.badge.runningCount).toBe(0)
    expect(preview.groups[0]?.runningCount).toBe(0)
    expect(preview.groups[0]?.sessions).toEqual([])

    const signals = buildProjectSortSignals({
      projects: [TEST_PROJECT],
      acpLiveSessions: [startingMeta],
    })
    expect(signals['proj-alpha']?.runningCount).toBe(0)
  })

  it('切到其他会话后，后台历史会话由 starting 变为 idle 或 error 绝不误发完成/出错通知；真实 running 收口正常通知', async () => {
    const store = new AcpSessionStore()
    const syncMeta = () => {
      mocks.acpMetaList = store.getMetaList()
    }

    const view = render(renderNotificationsProvider())

    // 1. 模拟打开历史会话超过 120ms 返回 starting 态，随后用户已经切到其他会话。
    store.setOrder(['acp-history-1'])
    store.updateSession('acp-history-1', () =>
      createInitialAcpSessionState(createSummary('starting')),
    )
    syncMeta()
    act(() => {
      view.rerender(renderNotificationsProvider())
    })

    // 2. 后台恢复完成，状态由 starting 变为 idle：不得弹出「ACP 会话已完成回复」。
    store.patchSummary('acp-history-1', createSummary('idle'))
    syncMeta()
    act(() => {
      view.rerender(renderNotificationsProvider())
    })
    expect(screen.queryByText('ACP 会话已完成回复')).toBeNull()
    expect(inAppToaster.toasts()).toHaveLength(0)
    expect(mocks.showOsNotification).not.toHaveBeenCalled()

    // 3. 模拟另一历史会话在 starting 阶段连接失败变为 error：也不得误报对话运行出错。
    store.setOrder(['acp-history-1', 'acp-history-2'])
    store.updateSession('acp-history-2', () =>
      createInitialAcpSessionState(
        createSummary('starting', {
          id: 'acp-history-2',
          remoteSessionId: 'remote-history-2',
          title: '连接失败的历史会话',
        }),
      ),
    )
    syncMeta()
    act(() => {
      view.rerender(renderNotificationsProvider())
    })
    store.patchSummary(
      'acp-history-2',
      createSummary('error', {
        id: 'acp-history-2',
        remoteSessionId: 'remote-history-2',
        title: '连接失败的历史会话',
      }),
    )
    syncMeta()
    act(() => {
      view.rerender(renderNotificationsProvider())
    })
    expect(screen.queryByText('ACP 会话运行出错')).toBeNull()
    expect(inAppToaster.toasts()).toHaveLength(0)
    expect(mocks.showOsNotification).not.toHaveBeenCalled()

    // 4. 真正进入 running 并在后台完成一轮回复（running -> idle）：应正常发出完成通知。
    store.patchSummary('acp-history-1', createSummary('running'))
    syncMeta()
    act(() => {
      view.rerender(renderNotificationsProvider())
    })
    store.patchSummary('acp-history-1', createSummary('idle'))
    syncMeta()
    act(() => {
      view.rerender(renderNotificationsProvider())
    })
    expect(await screen.findByText('ACP 会话已完成回复')).toBeTruthy()
    expect(mocks.showOsNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'complete:acp:acp-history-1',
        title: 'ACP 会话已完成回复 · Alpha',
      }),
    )

    // 5. 真正进入 running 后执行报错（running -> error）：应正常发出出错通知。
    mocks.showOsNotification.mockClear()
    store.patchSummary('acp-history-1', createSummary('running'))
    syncMeta()
    act(() => {
      view.rerender(renderNotificationsProvider())
    })
    store.patchSummary('acp-history-1', createSummary('error'))
    syncMeta()
    act(() => {
      view.rerender(renderNotificationsProvider())
    })
    expect(await screen.findByText('ACP 会话运行出错')).toBeTruthy()
    expect(mocks.showOsNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'complete:acp:acp-history-1',
        title: 'ACP 会话运行出错 · Alpha',
      }),
    )
  })
})
