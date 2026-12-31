/**
 * 内置浏览器自动化页签同步单元测试（运行在 Vitest jsdom 环境）：
 * 校验主进程自动化状态事件驱动顶栏页签登记、自动并排分屏与焦点保持、跨项目与 Work 空间归属隔离、
 * 后台副会话与 ACP 跨空间免打扰，以及已有分屏组占坑时的无损退让。
 */
// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { EMPTY_BROWSER_STATE, type BrowserState } from '../src/shared/browser.ts'
import { BrowserAutomationTabSync } from '../src/renderer/src/features/browser/BrowserAutomationTabSync.tsx'
import {
  WorkspaceTabsProvider,
  useWorkspaceTabs,
} from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { Topbar } from '../src/renderer/src/pages/workspace/components/topbar/index.tsx'

const mockState = vi.hoisted(() => ({
  view: 'conversation',
  selectedProjectId: 'project-a',
  activeSessionId: 'chat-a',
  setView: vi.fn((next: string) => {
    mockState.view = next
  }),
  browserListener: null as null | ((state: BrowserState) => void),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => ({
    openedSessionIds: ['work-chat', 'chat-a', 'chat-a2', 'chat-b'],
    selectedSessionId: mockState.activeSessionId,
    activeView: mockState.view,
    navigationCollapsed: false,
    workProject: {
      id: 'project:work',
      name: 'Work',
      cwd: '/work',
      source: 'legacy',
      isWork: true,
      sessionIds: ['work-chat'],
    },
    sessions: [
      { sessionId: 'work-chat', title: 'Work 聊天', cwd: '/work', running: true },
      { sessionId: 'chat-a', title: '项目 A 聊天', cwd: '/project-a', running: true },
      { sessionId: 'chat-a2', title: '项目 A 副聊天', cwd: '/project-a', running: false },
      { sessionId: 'chat-b', title: '项目 B 聊天', cwd: '/project-b', running: false },
    ],
    projects: [
      {
        id: 'project-a',
        name: '项目 A',
        cwd: '/project-a',
        source: 'legacy',
        sessionIds: ['chat-a', 'chat-a2'],
      },
      {
        id: 'project-b',
        name: '项目 B',
        cwd: '/project-b',
        source: 'legacy',
        sessionIds: ['chat-b'],
      },
    ],
    unreadSessionIds: [],
    selectedProjectId: mockState.selectedProjectId,
    hostStatus: { kind: 'ready' },
  }),
  useWorkspaceStore: () => ({
    selectedProject: () => ({ id: mockState.selectedProjectId }),
    setView: mockState.setView,
    moveSessionTab: vi.fn(),
  }),
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: () => ({
    openFiles: [],
    selectedFile: null,
    fileDirty: false,
    selectSessionTab: vi.fn(),
    closeSessionTab: vi.fn(),
    selectFileTab: vi.fn(),
    closeFileTab: vi.fn(),
    pinFile: vi.fn(),
  }),
}))

vi.mock('../src/renderer/src/features/window/WindowControls.tsx', () => ({
  WindowControls: () => null,
  useSharedWindowState: () => ({ state: null, readError: '' }),
}))

vi.mock('../src/renderer/src/pages/workspace/components/topbar/useSessionTabGlass.ts', () => ({
  useSessionTabGlass: () => ({
    stripRef: { current: null },
    rootRef: { current: null },
    materialRef: { current: null },
    defsRef: { current: null },
    lensRef: { current: null },
    overflow: false,
  }),
}))

type TabsHandle = NonNullable<ReturnType<typeof useWorkspaceTabs>>

function mountAutomationSyncHarness() {
  const apiRef: { current: TabsHandle | null } = { current: null }

  function Probe() {
    apiRef.current = useWorkspaceTabs()
    return (
      <>
        <BrowserAutomationTabSync />
        <Topbar visible />
      </>
    )
  }

  const view = render(
    <WorkspaceTabsProvider>
      <Probe />
    </WorkspaceTabsProvider>,
  )

  return {
    view,
    getApi: () => apiRef.current!,
    rerender: () =>
      view.rerender(
        <WorkspaceTabsProvider>
          <Probe />
        </WorkspaceTabsProvider>,
      ),
  }
}

function pushBrowserEvent(patch: Partial<BrowserState>): void {
  act(() => {
    mockState.browserListener!({ ...EMPTY_BROWSER_STATE, ...patch })
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockState.view = 'conversation'
  mockState.selectedProjectId = 'project-a'
  mockState.activeSessionId = 'chat-a'
  mockState.browserListener = null

  Object.defineProperty(window, 'dshDesktop', {
    configurable: true,
    value: {
      browser: {
        request: vi.fn(async () => EMPTY_BROWSER_STATE),
        onChanged: vi.fn((listener: (state: BrowserState) => void) => {
          mockState.browserListener = listener
          return () => {
            if (mockState.browserListener === listener) {
              mockState.browserListener = null
            }
          }
        }),
      },
    },
  })
})

afterEach(cleanup)

describe('BrowserAutomationTabSync 与顶栏分屏联动', () => {
  it('自动化页签打开时登记顶栏并自动并排分屏，手动合并后不强抢分屏，关闭重开再恢复分屏', () => {
    const harness = mountAutomationSyncHarness()
    expect(screen.queryByRole('tab', { name: /极客湾/u })).toBeNull()
    expect(mockState.browserListener).not.toBeNull()

    pushBrowserEvent({
      tabId: 'default',
      url: 'https://space.bilibili.com/25876945',
      title: '极客湾Geekerwan的个人空间',
      automated: true,
    })
    expect(screen.getByRole('tab', { name: '极客湾Geekerwan的个人空间' })).toBeTruthy()
    expect(harness.getApi().splitGroups).toEqual([
      { tabs: ['chat-a', 'browser:default'], ratio: 0.5 },
    ])
    expect(harness.getApi().focusedTabId).toBe('chat-a')

    act(() => harness.getApi().merge('chat-a'))
    expect(harness.getApi().splitGroups).toEqual([])

    pushBrowserEvent({
      tabId: 'default',
      url: 'https://space.bilibili.com/25876945/video',
      title: '极客湾最新视频',
      automated: true,
    })
    expect(screen.getByRole('tab', { name: '极客湾最新视频' })).toBeTruthy()
    expect(harness.getApi().splitGroups).toEqual([])

    pushBrowserEvent({ tabId: 'default', closed: true })
    expect(screen.queryByRole('tab', { name: '极客湾最新视频' })).toBeNull()

    pushBrowserEvent({
      tabId: 'default',
      url: 'https://example.com/',
      title: '示例站点',
      automated: true,
    })
    expect(screen.getByRole('tab', { name: '示例站点' })).toBeTruthy()
    expect(harness.getApi().splitGroups).toEqual([
      { tabs: ['chat-a', 'browser:default'], ratio: 0.5 },
    ])
  })

  it('Work 空间浏览器页签在切到 Code 项目后保持原归属，后台事件不侵入 Code 顶栏与分屏', () => {
    mockState.selectedProjectId = 'project:work'
    mockState.activeSessionId = 'work-chat'
    const harness = mountAutomationSyncHarness()

    act(() => {
      harness.getApi().ensureBrowserTab('work-manual-1', 'project:work', 'Work 手动网页')
      mockState.browserListener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'work-auto-1',
        url: 'https://work.example.com/',
        title: 'Work 自动化页',
        automated: true,
        automatedSessionId: 'work-chat',
      })
    })
    expect(harness.getApi().browserTabs.find(tab => tab.id === 'work-auto-1')?.projectId).toBe(
      'project:work',
    )
    expect(harness.getApi().splitGroups).toEqual([
      { tabs: ['work-chat', 'browser:work-auto-1'], ratio: 0.5 },
    ])

    act(() => harness.getApi().merge('work-chat'))

    mockState.selectedProjectId = 'project-a'
    mockState.activeSessionId = 'chat-a'
    harness.rerender()

    act(() => {
      mockState.browserListener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'work-auto-1',
        url: 'https://work.example.com/next',
        title: 'Work 后台更新',
        automated: true,
        automatedSessionId: 'work-chat',
      })
      mockState.browserListener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'work-manual-1',
        url: 'https://work.example.com/manual',
        title: 'Work 手动页刷新',
        automated: true,
      })
      mockState.browserListener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'work-auto-2',
        url: 'https://work.example.com/new',
        title: 'Work 后台新页',
        automated: true,
        automatedSessionId: 'work-chat',
      })
    })

    for (const tabId of ['work-auto-1', 'work-manual-1', 'work-auto-2']) {
      expect(harness.getApi().browserTabs.find(tab => tab.id === tabId)?.projectId).toBe(
        'project:work',
      )
    }
    for (const hiddenTitle of ['Work 后台更新', 'Work 手动页刷新', 'Work 后台新页']) {
      expect(screen.queryByRole('tab', { name: hiddenTitle })).toBeNull()
    }
    expect(harness.getApi().splitGroups).toEqual([])

    pushBrowserEvent({
      tabId: 'code-auto-1',
      url: 'http://localhost:3000/',
      title: 'Code 本地预览',
      automated: true,
      automatedSessionId: 'chat-a',
    })
    expect(harness.getApi().browserTabs.find(tab => tab.id === 'code-auto-1')?.projectId).toBe(
      'project-a',
    )
    expect(screen.getByRole('tab', { name: 'Code 本地预览' })).toBeTruthy()
    expect(harness.getApi().splitGroups).toEqual([
      { tabs: ['chat-a', 'browser:code-auto-1'], ratio: 0.5 },
    ])
  })

  it('同项目后台副会话与跨空间 ACP 会话触发自动化时不强行打断当前对话分屏', () => {
    const harness = mountAutomationSyncHarness()

    act(() => {
      harness.getApi().publishAcpGroup({
        activeId: 'acp-work-1',
        busy: false,
        tabs: [
          {
            id: 'acp-work-1',
            projectId: 'project:work',
            title: 'Work ACP',
            description: 'Work ACP',
            running: true,
            unread: false,
          },
        ],
        select: vi.fn(),
        close: vi.fn(),
        render: () => null,
      })
    })

    act(() => {
      mockState.browserListener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'bg-same-project',
        url: 'https://example.com/a2',
        title: '后台副会话网页',
        automated: true,
        automatedSessionId: 'chat-a2',
      })
      mockState.browserListener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'acp-work-browser',
        url: 'https://example.com/work-acp',
        title: 'Work ACP 网页',
        automated: true,
        automatedSessionId: 'acp-bridge:acp-work-1',
      })
    })

    expect(harness.getApi().browserTabs.find(tab => tab.id === 'bg-same-project')?.projectId).toBe(
      'project-a',
    )
    expect(screen.getByRole('tab', { name: '后台副会话网页' })).toBeTruthy()
    expect(harness.getApi().browserTabs.find(tab => tab.id === 'acp-work-browser')?.projectId).toBe(
      'project:work',
    )
    expect(screen.queryByRole('tab', { name: 'Work ACP 网页' })).toBeNull()
    expect(harness.getApi().splitGroups).toEqual([])
  })

  it('活动标签已处于其他分屏组时仅登记页签不抢占视图，合并原分屏后恢复自动并排', () => {
    const harness = mountAutomationSyncHarness()

    act(() => {
      harness.getApi().splitTab('chat-b', 'chat-a', 'right')
      harness.getApi().focus('chat-a')
    })

    pushBrowserEvent({
      tabId: 'default',
      url: 'https://example.com/busy',
      title: '忙碌中页面',
      automated: true,
    })
    expect(screen.getByRole('tab', { name: '忙碌中页面' })).toBeTruthy()
    expect(harness.getApi().splitGroups).toEqual([{ tabs: ['chat-a', 'chat-b'], ratio: 0.5 }])

    act(() => harness.getApi().merge('chat-a'))
    pushBrowserEvent({
      tabId: 'default',
      url: 'https://example.com/ready',
      title: '就绪页面',
      automated: true,
    })
    expect(harness.getApi().splitGroups).toEqual([
      { tabs: ['chat-a', 'browser:default'], ratio: 0.5 },
    ])
  })
})
