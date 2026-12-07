// @vitest-environment jsdom
/**
 * 校验对话主区右上角「对话 / 轨迹」切换胶囊的按需显隐：
 * 空对话（无会话或空白且无消息）隐藏切换胶囊，一旦产生消息或开始运行则自动显现。
 */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  snapshot: {
    activeView: 'conversation',
    selectedSessionId: 'blank-1' as string | null,
    sessions: [{ sessionId: 'blank-1', title: '新会话', blank: true, running: false }],
    history: [] as unknown[],
    liveEvents: [] as unknown[],
    awaitingResponseSessionIds: [] as string[],
    sendingMessage: false,
    loadingHistory: false,
    loadingOlderHistory: false,
    historyHasMore: false,
    historyError: null,
    hostStatus: { kind: 'ready' },
    activeRightIslandId: 'session-inspector',
    planPreview: null,
    informationCollapsed: false,
    conversationWidth: null,
  },
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => state.snapshot,
  useWorkspaceStore: () => ({
    getSnapshot: () => state.snapshot,
    observeSession: vi.fn(),
    exportSelectedSessionLog: vi.fn(),
    loadOlderHistory: vi.fn(),
    setConversationWidth: vi.fn(),
  }),
}))
vi.mock('../src/renderer/src/hooks/useCompactInformation.ts', () => ({
  useCompactInformation: () => false,
}))
vi.mock('../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx', () => ({
  useWorkspaceTabs: () => null,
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

import { ConversationMain } from '../src/renderer/src/plugins/builtin/session.tsx'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('ConversationMain 对话/轨迹切换胶囊按需显隐', () => {
  it('空会话隐藏切换胶囊，出现消息或开始运行后自动显现', () => {
    state.snapshot = {
      ...state.snapshot,
      selectedSessionId: null,
      sessions: [],
      history: [],
      liveEvents: [],
      awaitingResponseSessionIds: [],
      sendingMessage: false,
    }
    const view = render(<ConversationMain placement="main" visibility="foreground" />)
    expect(screen.queryByLabelText('会话工具')).toBeNull()

    state.snapshot = {
      ...state.snapshot,
      selectedSessionId: 'blank-1',
      sessions: [{ sessionId: 'blank-1', title: '新会话', blank: true, running: false }],
      history: [{ type: 'session/header', seq: 0, time: 90, data: { version: 1 } }],
    }
    view.rerender(<ConversationMain placement="main" visibility="foreground" />)
    expect(screen.queryByLabelText('会话工具')).toBeNull()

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
    view.rerender(<ConversationMain placement="main" visibility="foreground" />)
    expect(screen.getByLabelText('会话工具')).toBeTruthy()
    expect(screen.getByRole('tab', { name: '对话' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '轨迹' })).toBeTruthy()

    state.snapshot = {
      ...state.snapshot,
      history: [],
      sendingMessage: true,
    }
    view.rerender(<ConversationMain placement="main" visibility="foreground" />)
    expect(screen.getByLabelText('会话工具')).toBeTruthy()
  })
})
