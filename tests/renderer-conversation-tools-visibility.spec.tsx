// @vitest-environment jsdom
/**
 * 校验对话悬浮切换胶囊已移除，以及左侧会话列表右键与更多菜单触发独立轨迹新标签页的行为：
 * - `ConversationMain` 不再渲染右侧悬浮的「对话 / 轨迹」切换胶囊；
 * - 非空白原生会话右键与行尾更多菜单提供「查看轨迹」，点击后打开独立的 `trajectory` 标签页且不带输入框；
 * - 空白会话不显示「查看轨迹」。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  snapshot: {
    activeView: 'conversation',
    selectedSessionId: 'session-1' as string | null,
    selectedProjectId: 'proj-1' as string | null,
    projects: [{ id: 'proj-1', name: '项目甲', cwd: '/work/a', sessionIds: ['session-1'] }],
    workProject: null,
    sessions: [
      {
        sessionId: 'session-1',
        title: '排查构建问题',
        blank: false,
        running: false,
        updatedAt: Date.now(),
      },
      {
        sessionId: 'blank-1',
        title: '新会话',
        blank: true,
        running: false,
        updatedAt: Date.now(),
      },
    ],
    history: [] as unknown[],
    liveEvents: [] as unknown[],
    awaitingResponseSessionIds: [] as string[],
    sendingMessage: false,
    loadingHistory: false,
    loadingOlderHistory: false,
    historyHasMore: false,
    historyError: null,
    hostStatus: { kind: 'ready' },
    activeRightIslandId: 'session-info',
    planPreview: null,
    informationCollapsed: false,
    conversationWidth: null,
  },
  setView: vi.fn(),
  observeSession: vi.fn(() => vi.fn()),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  SessionScope: { Provider: ({ children }: { readonly children: React.ReactNode }) => children },
  useWorkspaceSnapshot: () => state.snapshot,
  useWorkspaceStore: () => ({
    getSnapshot: () => state.snapshot,
    selectedProject: () => state.snapshot.projects[0],
    observeSession: state.observeSession,
    exportSelectedSessionLog: vi.fn(),
    loadOlderHistory: vi.fn(),
    setConversationWidth: vi.fn(),
    setView: state.setView,
  }),
}))
vi.mock('../src/renderer/src/hooks/useCompactInformation.ts', () => ({
  useCompactInformation: () => false,
}))
vi.mock(
  '../src/renderer/src/pages/workspace/components/mainpanel/chat-mainpanel/index.tsx',
  () => ({
    ChatMainPanel: () => <div data-testid="chat-main" />,
    ChatComposer: () => <div data-testid="chat-composer" />,
  }),
)
vi.mock('../src/renderer/src/features/trajectory/TrajectoryView.tsx', () => ({
  TrajectoryView: () => <div data-testid="trajectory-view" />,
}))

import { TrajectoryTabsProvider } from '../src/renderer/src/features/trajectory/TrajectoryTabsProvider.tsx'
import {
  WorkspaceTabsProvider,
  useWorkspaceTabs,
} from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { SessionNavigationRow } from '../src/renderer/src/pages/workspace/components/leftpanel/chat-leftpanel/SessionNavigationRow.tsx'
import { ConversationMain } from '../src/renderer/src/plugins/builtin/session.tsx'
import { AppContextMenuProvider } from '../src/renderer/src/shared/ui/AppContextMenu.tsx'

function TrajectoryTabInspector() {
  const tabs = useWorkspaceTabs()
  const group = tabs?.trajectoryGroup
  if (!group) return <div data-testid="trajectory-tabs-empty" />
  return (
    <div data-testid="trajectory-tabs">
      {group.tabs.map(tab => (
        <div key={tab.sessionId} data-testid={`trajectory-tab-${tab.sessionId}`}>
          <span>{tab.title}</span>
          {group.activeSessionId === tab.sessionId && group.render(tab.sessionId, true)}
        </div>
      ))}
    </div>
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('会话轨迹新标签页入口与悬浮胶囊移除', () => {
  it('对话主区不再渲染悬浮的对话/轨迹切换胶囊', () => {
    state.snapshot = {
      ...state.snapshot,
      history: [
        {
          type: 'user/message',
          seq: 1,
          time: 100,
          data: { content: [{ type: 'text', text: '第一条消息' }], source: { kind: 'user' } },
        },
      ],
    }
    render(<ConversationMain placement="main" visibility="foreground" />)
    expect(screen.queryByLabelText('会话工具')).toBeNull()
    expect(screen.queryByRole('tablist', { name: '会话视图' })).toBeNull()
    expect(screen.getByTestId('chat-main')).toBeTruthy()
    expect(screen.getByTestId('chat-composer')).toBeTruthy()
  })

  it('右击非空白原生会话可通过「查看轨迹」打开纯查看轨迹新标签页，空白会话不展示该入口', () => {
    render(
      <WorkspaceTabsProvider>
        <TrajectoryTabsProvider>
          <AppContextMenuProvider>
            <SessionNavigationRow
              session={state.snapshot.sessions[0]!}
              projectId="proj-1"
              selected
              pinned={false}
              archiveCapability="available"
              archiving={false}
              onSelectSession={vi.fn()}
              onTogglePinnedSession={vi.fn()}
              onArchiveSession={vi.fn()}
              onRenameRequest={vi.fn()}
              onForkSession={vi.fn()}
            />
            <SessionNavigationRow
              session={state.snapshot.sessions[1]!}
              projectId="proj-1"
              selected={false}
              pinned={false}
              archiveCapability="available"
              archiving={false}
              onSelectSession={vi.fn()}
              onTogglePinnedSession={vi.fn()}
              onArchiveSession={vi.fn()}
              onRenameRequest={vi.fn()}
              onForkSession={vi.fn()}
            />
            <TrajectoryTabInspector />
          </AppContextMenuProvider>
        </TrajectoryTabsProvider>
      </WorkspaceTabsProvider>,
    )

    // 空白会话右键菜单不显示「查看轨迹」
    fireEvent.contextMenu(screen.getByText('新会话'))
    expect(screen.queryByRole('menuitem', { name: '查看轨迹' })).toBeNull()

    // 非空白原生会话右键点击「查看轨迹」打开新标签页，且轨迹面板不含输入框
    fireEvent.contextMenu(screen.getByText('排查构建问题'))
    fireEvent.click(screen.getByRole('menuitem', { name: '查看轨迹' }))

    expect(state.setView).toHaveBeenCalledWith('trajectory')
    expect(screen.getByTestId('trajectory-tab-session-1').textContent).toContain(
      '轨迹 · 排查构建问题',
    )
    expect(screen.getByTestId('trajectory-view')).toBeTruthy()
    expect(screen.queryByTestId('chat-composer')).toBeNull()
  })
})
