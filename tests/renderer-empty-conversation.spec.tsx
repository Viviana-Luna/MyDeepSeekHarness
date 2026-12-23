// @vitest-environment jsdom

/** 验证精简后的空会话视图结构：不再叠加像素工坊画布、起手建议或点阵徽章，仅保留标题说明与预设槽。 */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceSnapshot } from '../src/renderer/src/models/workspace/store.ts'

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => ({}),
  useWorkspaceSnapshot: () => ({}),
}))
vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: () => ({ openFileFromConversation: vi.fn() }),
}))
vi.mock('../src/renderer/src/features/conversation/ConversationView.tsx', () => ({
  ConversationView: ({ emptyState }: { emptyState: React.ReactNode }) => emptyState,
}))
vi.mock(
  '../src/renderer/src/pages/workspace/components/rightpanel/chat-rightpanel/SessionPresetPicker.tsx',
  () => ({
    SessionPresetPicker: () => <div>预设选择</div>,
  }),
)

import { ChatMainPanel } from '../src/renderer/src/pages/workspace/components/mainpanel/chat-mainpanel/index.tsx'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('空会话页面', () => {
  it('不再渲染像素小人画布、起手建议卡片与点阵徽章，并在三种空态下正确呈现标题与预设槽', () => {
    const newSessionSnapshot = {
      sessions: [],
      projects: [{ id: '项目-1', name: '项目' }],
      selectedProjectId: '项目-1',
      newSessionProjectId: '项目-1',
    } as unknown as WorkspaceSnapshot

    const view = render(<ChatMainPanel snapshot={newSessionSnapshot} history={[]} />)
    expect(screen.getByRole('heading', { name: '在 项目 中开始新会话' })).toBeTruthy()
    expect(screen.getByText('预设选择')).toBeTruthy()
    expect(screen.queryByRole('group', { name: '起手建议' })).toBeNull()
    const stage = document.querySelector<HTMLElement>('[aria-label="空会话"]')
    const content = stage?.querySelector<HTMLElement>(':scope > div')
    expect(content?.querySelector(':scope > [aria-hidden="true"]')).toBeNull()
    expect(content?.firstElementChild?.tagName).toBe('H2')
    expect(stage?.querySelector('canvas')).toBeNull()
    expect(document.querySelector('canvas[data-pixel-workshop="true"]')).toBeNull()

    const blankSessionSnapshot = {
      selectedSessionId: '会话-2',
      sessions: [{ sessionId: '会话-2', blank: true }],
      projects: [],
      awaitingResponseSessionIds: [],
      historyError: null,
    } as unknown as WorkspaceSnapshot

    view.rerender(<ChatMainPanel snapshot={blankSessionSnapshot} history={[]} />)
    expect(screen.getByRole('heading', { name: '这个对话还没有消息' })).toBeTruthy()
    expect(screen.getByText('在下方输入任务，开始这段对话。')).toBeTruthy()
    expect(screen.getByText('预设选择')).toBeTruthy()
    expect(screen.queryByRole('group', { name: '起手建议' })).toBeNull()
    expect(document.querySelector('canvas[data-pixel-workshop="true"]')).toBeNull()

    view.rerender(
      <ChatMainPanel
        snapshot={{ ...blankSessionSnapshot, selectedSessionId: null }}
        history={[]}
      />,
    )
    expect(screen.getByRole('heading', { name: '从一个项目聊天开始' })).toBeTruthy()
    expect(screen.queryByText('预设选择')).toBeNull()
    expect(document.querySelector('canvas[data-pixel-workshop="true"]')).toBeNull()
  })
})
