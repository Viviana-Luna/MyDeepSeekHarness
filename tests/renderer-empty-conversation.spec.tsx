/**
 * 空会话视图结构单元测试（运行在 Vitest jsdom 环境）：
 * 校验精简后的 ChatMainPanel 在新建会话、空白会话与未选会话三种空态下的标题与预设槽呈现，
 * 并确认不再渲染像素工坊画布、点阵装饰或起手建议卡片。
 */
// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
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
  ConversationView: ({ emptyState }: { emptyState: ReactNode }) => emptyState,
}))

vi.mock(
  '../src/renderer/src/pages/workspace/components/rightpanel/chat-rightpanel/SessionPresetPicker.tsx',
  () => ({
    SessionPresetPicker: () => <div>预设选择</div>,
  }),
)

import { ChatMainPanel } from '../src/renderer/src/pages/workspace/components/mainpanel/chat-mainpanel/index.tsx'

function asSnapshot(partial: Record<string, unknown>): WorkspaceSnapshot {
  return partial as unknown as WorkspaceSnapshot
}

function expectNoDecorations(): void {
  expect(screen.queryByRole('group', { name: '起手建议' })).toBeNull()
  expect(document.querySelector('canvas[data-pixel-workshop="true"]')).toBeNull()
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('ChatMainPanel 空会话展示契约', () => {
  it('在新建、空白与无会话三种空态下仅保留标题文案与预设槽，不渲染画布或起手建议', () => {
    const newProjectDraft = asSnapshot({
      sessions: [],
      projects: [{ id: '项目-1', name: '项目' }],
      selectedProjectId: '项目-1',
      newSessionProjectId: '项目-1',
    })

    const view = render(<ChatMainPanel snapshot={newProjectDraft} history={[]} />)
    expect(screen.getByRole('heading', { name: '在 项目 中开始新会话' })).toBeTruthy()
    expect(screen.getByText('预设选择')).toBeTruthy()
    expectNoDecorations()

    const emptyStage = document.querySelector<HTMLElement>('[aria-label="空会话"]')
    const innerWrapper = emptyStage?.querySelector<HTMLElement>(':scope > div')
    expect(innerWrapper?.querySelector(':scope > [aria-hidden="true"]')).toBeNull()
    expect(innerWrapper?.firstElementChild?.tagName).toBe('H2')
    expect(emptyStage?.querySelector('canvas')).toBeNull()

    const blankSession = asSnapshot({
      selectedSessionId: '会话-2',
      sessions: [{ sessionId: '会话-2', blank: true }],
      projects: [],
      awaitingResponseSessionIds: [],
      historyError: null,
    })

    view.rerender(<ChatMainPanel snapshot={blankSession} history={[]} />)
    expect(screen.getByRole('heading', { name: '这个对话还没有消息' })).toBeTruthy()
    expect(screen.getByText('在下方输入任务，开始这段对话。')).toBeTruthy()
    expect(screen.getByText('预设选择')).toBeTruthy()
    expectNoDecorations()

    view.rerender(
      <ChatMainPanel
        snapshot={asSnapshot({ ...blankSession, selectedSessionId: null })}
        history={[]}
      />,
    )
    expect(screen.getByRole('heading', { name: '从一个项目聊天开始' })).toBeTruthy()
    expect(screen.getByText('先在左侧打开目录，或切到 Work 模式直接开始对话。')).toBeTruthy()
    expect(screen.queryByText('预设选择')).toBeNull()
    expectNoDecorations()
  })
})
