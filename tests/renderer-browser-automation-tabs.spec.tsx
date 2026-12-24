// @vitest-environment jsdom
/** 测试主进程内置浏览器自动化事件与前端工作台标签栏、分屏视图的实时同步与清理。 */
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_BROWSER_STATE, type BrowserState } from '../src/shared/browser.ts'
import { BrowserAutomationTabSync } from '../src/renderer/src/features/browser/BrowserAutomationTabSync.tsx'
import {
  WorkspaceTabsProvider,
  useWorkspaceTabs,
} from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { Topbar } from '../src/renderer/src/pages/workspace/components/topbar/index.tsx'

const mocks = vi.hoisted(() => ({
  view: 'conversation',
  selectedProjectId: 'project-a',
  activeSessionId: 'chat-a',
  setView: vi.fn((next: string) => {
    mocks.view = next
  }),
  listener: null as null | ((state: BrowserState) => void),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => ({
    openedSessionIds: ['work-chat', 'chat-a', 'chat-a2', 'chat-b'],
    selectedSessionId: mocks.activeSessionId,
    activeView: mocks.view,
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
    selectedProjectId: mocks.selectedProjectId,
    hostStatus: { kind: 'ready' },
  }),
  useWorkspaceStore: () => ({
    selectedProject: () => ({ id: mocks.selectedProjectId }),
    setView: mocks.setView,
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

beforeEach(() => {
  vi.clearAllMocks()
  mocks.view = 'conversation'
  mocks.selectedProjectId = 'project-a'
  mocks.activeSessionId = 'chat-a'
  mocks.listener = null
  Object.defineProperty(window, 'dshDesktop', {
    configurable: true,
    value: {
      browser: {
        request: vi.fn(async () => EMPTY_BROWSER_STATE),
        onChanged: vi.fn((listener: (state: BrowserState) => void) => {
          mocks.listener = listener
          return () => {
            if (mocks.listener === listener) mocks.listener = null
          }
        }),
      },
    },
  })
})

afterEach(() => {
  cleanup()
})

describe('内置浏览器自动化标签同步', () => {
  it('AI 打开内置浏览器时自动在顶栏登记页签并与当前对话并排展示，且保持原对话焦点', () => {
    let tabsApi!: NonNullable<ReturnType<typeof useWorkspaceTabs>>
    function Harness() {
      tabsApi = useWorkspaceTabs()!
      return (
        <>
          <BrowserAutomationTabSync />
          <Topbar visible />
        </>
      )
    }

    render(
      <WorkspaceTabsProvider>
        <Harness />
      </WorkspaceTabsProvider>,
    )

    expect(screen.queryByRole('tab', { name: /极客湾/u })).toBeNull()
    expect(mocks.listener).not.toBeNull()

    act(() => {
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'default',
        url: 'https://space.bilibili.com/25876945',
        title: '极客湾Geekerwan的个人空间',
        automated: true,
      })
    })

    const browserTab = screen.getByRole('tab', { name: '极客湾Geekerwan的个人空间' })
    expect(browserTab).toBeTruthy()
    expect(tabsApi.splitGroups).toEqual([{ tabs: ['chat-a', 'browser:default'], ratio: 0.5 }])
    expect(tabsApi.focusedTabId).toBe('chat-a')

    // 页面标题更新同步到顶栏，用户手动取消分屏后后续自动化事件不强制抢回分屏。
    act(() => {
      tabsApi.merge('chat-a')
    })
    expect(tabsApi.splitGroups).toEqual([])

    act(() => {
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'default',
        url: 'https://space.bilibili.com/25876945/video',
        title: '极客湾最新视频',
        automated: true,
      })
    })
    expect(screen.getByRole('tab', { name: '极客湾最新视频' })).toBeTruthy()
    expect(tabsApi.splitGroups).toEqual([])

    // 主进程关闭该自动化页签后，顶栏同步移除；再次打开时重新自动并排展示。
    act(() => {
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'default',
        closed: true,
      })
    })
    expect(screen.queryByRole('tab', { name: '极客湾最新视频' })).toBeNull()

    act(() => {
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'default',
        url: 'https://example.com/',
        title: '示例站点',
        automated: true,
      })
    })
    expect(screen.getByRole('tab', { name: '示例站点' })).toBeTruthy()
    expect(tabsApi.splitGroups).toEqual([{ tabs: ['chat-a', 'browser:default'], ratio: 0.5 }])
  })

  it('Work 空间已打开的浏览器页签切换到 Code 后不被抢占归属也不强行并入 Code 分屏', () => {
    let tabsApi!: NonNullable<ReturnType<typeof useWorkspaceTabs>>
    function Harness() {
      tabsApi = useWorkspaceTabs()!
      return (
        <>
          <BrowserAutomationTabSync />
          <Topbar visible />
        </>
      )
    }

    mocks.selectedProjectId = 'project:work'
    mocks.activeSessionId = 'work-chat'

    const view = render(
      <WorkspaceTabsProvider>
        <Harness />
      </WorkspaceTabsProvider>,
    )

    // 先在 Work 下手动打开一个浏览器页签，再由 Work AI 打开一个自动化页签。
    act(() => {
      tabsApi.ensureBrowserTab('work-manual-1', 'project:work', 'Work 手动网页')
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'work-auto-1',
        url: 'https://work.example.com/',
        title: 'Work 自动化页',
        automated: true,
        automatedSessionId: 'work-chat',
      })
    })
    expect(tabsApi.browserTabs.find(tab => tab.id === 'work-auto-1')?.projectId).toBe(
      'project:work',
    )
    expect(tabsApi.splitGroups).toEqual([
      { tabs: ['work-chat', 'browser:work-auto-1'], ratio: 0.5 },
    ])

    act(() => {
      tabsApi.merge('work-chat')
    })

    // 切到 Code（项目 A）后，Work 后台继续触发自动化事件（含更新旧页签、操作手动页签、打开新页签）。
    mocks.selectedProjectId = 'project-a'
    mocks.activeSessionId = 'chat-a'
    view.rerender(
      <WorkspaceTabsProvider>
        <Harness />
      </WorkspaceTabsProvider>,
    )

    act(() => {
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'work-auto-1',
        url: 'https://work.example.com/next',
        title: 'Work 后台更新',
        automated: true,
        automatedSessionId: 'work-chat',
      })
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'work-manual-1',
        url: 'https://work.example.com/manual',
        title: 'Work 手动页刷新',
        automated: true,
      })
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'work-auto-2',
        url: 'https://work.example.com/new',
        title: 'Work 后台新页',
        automated: true,
        automatedSessionId: 'work-chat',
      })
    })

    // 三个 Work 浏览器标签全部留在 project:work，绝不出现在 Code 顶栏，也不与 Code 分屏。
    expect(tabsApi.browserTabs.find(tab => tab.id === 'work-auto-1')?.projectId).toBe(
      'project:work',
    )
    expect(tabsApi.browserTabs.find(tab => tab.id === 'work-manual-1')?.projectId).toBe(
      'project:work',
    )
    expect(tabsApi.browserTabs.find(tab => tab.id === 'work-auto-2')?.projectId).toBe(
      'project:work',
    )
    expect(screen.queryByRole('tab', { name: 'Work 后台更新' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Work 手动页刷新' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Work 后台新页' })).toBeNull()
    expect(tabsApi.splitGroups).toEqual([])

    // Code 自己的会话打开独立自动化页签时，正常登记在 Code 并与 chat-a 分屏。
    act(() => {
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'code-auto-1',
        url: 'http://localhost:3000/',
        title: 'Code 本地预览',
        automated: true,
        automatedSessionId: 'chat-a',
      })
    })
    expect(tabsApi.browserTabs.find(tab => tab.id === 'code-auto-1')?.projectId).toBe('project-a')
    expect(screen.getByRole('tab', { name: 'Code 本地预览' })).toBeTruthy()
    expect(tabsApi.splitGroups).toEqual([{ tabs: ['chat-a', 'browser:code-auto-1'], ratio: 0.5 }])
  })

  it('同项目后台会话或 ACP 跨空间会话触发自动化时，不打断当前正在聊天的其他会话分屏', () => {
    let tabsApi!: NonNullable<ReturnType<typeof useWorkspaceTabs>>
    function Harness() {
      tabsApi = useWorkspaceTabs()!
      return (
        <>
          <BrowserAutomationTabSync />
          <Topbar visible />
        </>
      )
    }

    render(
      <WorkspaceTabsProvider>
        <Harness />
      </WorkspaceTabsProvider>,
    )

    act(() => {
      tabsApi.publishAcpGroup({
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

    // 当前在 project-a 的 chat-a：同项目另一个后台会话 chat-a2 打开网页，只登记在 project-a 顶栏，不强行拆 chat-a 分屏。
    act(() => {
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'bg-same-project',
        url: 'https://example.com/a2',
        title: '后台副会话网页',
        automated: true,
        automatedSessionId: 'chat-a2',
      })
      // Work 的 ACP 会话触发自动化，应归入 project:work，不侵入 project-a。
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'acp-work-browser',
        url: 'https://example.com/work-acp',
        title: 'Work ACP 网页',
        automated: true,
        automatedSessionId: 'acp-bridge:acp-work-1',
      })
    })

    expect(tabsApi.browserTabs.find(tab => tab.id === 'bg-same-project')?.projectId).toBe(
      'project-a',
    )
    expect(screen.getByRole('tab', { name: '后台副会话网页' })).toBeTruthy()
    expect(tabsApi.browserTabs.find(tab => tab.id === 'acp-work-browser')?.projectId).toBe(
      'project:work',
    )
    expect(screen.queryByRole('tab', { name: 'Work ACP 网页' })).toBeNull()
    expect(tabsApi.splitGroups).toEqual([])
  })

  it('当前活动标签已在其他分屏组时，不抢占视图也不锁死后续自动分屏', () => {
    let tabsApi!: NonNullable<ReturnType<typeof useWorkspaceTabs>>
    function Harness() {
      tabsApi = useWorkspaceTabs()!
      return (
        <>
          <BrowserAutomationTabSync />
          <Topbar visible />
        </>
      )
    }

    render(
      <WorkspaceTabsProvider>
        <Harness />
      </WorkspaceTabsProvider>,
    )

    // 先把 chat-a 与 chat-b 组成已有分屏组
    act(() => {
      tabsApi.splitTab('chat-b', 'chat-a', 'right')
      tabsApi.focus('chat-a')
    })

    // 首次自动化事件无法再拆分 chat-a，但页签仍应登记在顶栏
    act(() => {
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'default',
        url: 'https://example.com/busy',
        title: '忙碌中页面',
        automated: true,
      })
    })
    expect(screen.getByRole('tab', { name: '忙碌中页面' })).toBeTruthy()
    expect(tabsApi.splitGroups).toEqual([{ tabs: ['chat-a', 'chat-b'], ratio: 0.5 }])

    // 合并原有分屏后，再次收到自动化事件应正常与 chat-a 并排展示
    act(() => {
      tabsApi.merge('chat-a')
    })
    act(() => {
      mocks.listener!({
        ...EMPTY_BROWSER_STATE,
        tabId: 'default',
        url: 'https://example.com/ready',
        title: '就绪页面',
        automated: true,
      })
    })
    expect(tabsApi.splitGroups).toEqual([{ tabs: ['chat-a', 'browser:default'], ratio: 0.5 }])
  })
})
