// @vitest-environment jsdom
/**
 * 统一工作标签顶栏与分屏组单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖顶栏标签分组过滤、右键整组关闭、分屏组焦点与比例独立维护、拖拽快照与取消回滚、
 * 悬停关闭宽度锁定、平台快捷键与桌面菜单事件分发、单层顶部渐进遮罩，以及窗口级 SSH 标签兜底渲染。
 * 每次用例结束后通过 `cleanup`、`vi.unstubAllGlobals` 与局部 `finally` 恢复全局替身。
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationFrame } from '../src/renderer/src/features/conversation/ConversationFrame.tsx'
import {
  WorkspaceTabsProvider,
  useWorkspaceTabs,
} from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import {
  resolveWorkTabGroups,
  shouldShowSessionTabs,
} from '../src/renderer/src/features/workspace-tabs/work-tab-groups.ts'
import { Topbar } from '../src/renderer/src/pages/workspace/components/topbar/index.tsx'
import {
  createMockTabRect,
  createWorkTab,
  installTabActionBridge,
  runWithPlatform,
} from './renderer-workspace-tabs-fixtures.ts'

type TabDragHandler = (
  id: string,
  x: number,
  y: number,
  phase: 'detach' | 'move' | 'drop' | 'cancel',
) => boolean

const topbarState = vi.hoisted(() => ({
  view: 'files',
  unassigned: false,
  allProjectsMode: false,
  navigationCollapsed: false,
  openedSessionIds: null as string[] | null,
  openFiles: null as Array<{ relativePath: string; pinned: boolean }> | null,
  dragHandler: null as TabDragHandler | null,
  selectSession: vi.fn(),
  createSession: vi.fn(),
  closeSession: vi.fn(),
  closeProjectTabs: vi.fn(),
  selectFile: vi.fn(),
  closeFile: vi.fn(),
  saveFile: vi.fn(),
  pinFile: vi.fn(),
  setView: vi.fn(),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => ({
    openedSessionIds:
      topbarState.openedSessionIds ?? (topbarState.unassigned ? ['chat', 'other'] : ['chat']),
    selectedSessionId: topbarState.unassigned ? 'other' : 'chat',
    activeView: topbarState.view,
    navigationCollapsed: topbarState.navigationCollapsed,
    sessions: [
      { sessionId: 'chat', title: '项目聊天', cwd: '/project', running: true, blank: false },
      { sessionId: 'other', title: '无项目聊天', cwd: '/project', blank: false },
      { sessionId: 'blank-draft', title: '新会话', cwd: '/project', blank: true },
    ],
    projects: [
      { id: 'project', name: '项目', cwd: '/project', source: 'legacy', sessionIds: ['chat'] },
    ],
    unreadSessionIds: [],
    selectedProjectId: topbarState.allProjectsMode ? null : 'project',
    hostStatus: { kind: 'ready' },
  }),
  useWorkspaceStore: () => ({
    selectedProject: () => (topbarState.allProjectsMode ? undefined : { id: 'project' }),
    moveSessionTab: vi.fn(),
    setView: topbarState.setView,
  }),
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: () => ({
    openFiles: topbarState.openFiles ?? [{ relativePath: 'src/demo.ts', pinned: false }],
    selectedFile: { relativePath: 'src/demo.ts' },
    fileDirty: true,
    createSession: topbarState.createSession,
    selectSessionTab: topbarState.selectSession,
    closeSessionTab: topbarState.closeSession,
    closeProjectTabs: topbarState.closeProjectTabs,
    selectFileTab: topbarState.selectFile,
    closeFileTab: topbarState.closeFile,
    saveFile: topbarState.saveFile,
    pinFile: topbarState.pinFile,
  }),
}))

vi.mock('../src/renderer/src/features/window/WindowControls.tsx', () => ({
  WindowControls: () => null,
  useSharedWindowState: () => ({ state: null, readError: '' }),
}))

vi.mock('../src/renderer/src/pages/workspace/components/topbar/useSessionTabGlass.ts', () => ({
  useSessionTabGlass: (...args: unknown[]) => {
    topbarState.dragHandler = (args[4] as TabDragHandler | null) ?? null
    return {
      stripRef: { current: null },
      rootRef: { current: null },
      materialRef: { current: null },
      defsRef: { current: null },
      lensRef: { current: null },
      overflow: false,
    }
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
  topbarState.view = 'files'
  topbarState.unassigned = false
  topbarState.allProjectsMode = false
  topbarState.navigationCollapsed = false
  topbarState.openedSessionIds = null
  topbarState.openFiles = null
  topbarState.dragHandler = null
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('统一工作标签导航', () => {
  it('无论侧栏是否收起均不渲染分组切换或搜索按钮，保留既有标签节点并过滤空白会话', () => {
    topbarState.openedSessionIds = ['chat', 'blank-draft']
    const view = render(<Topbar visible />)

    const fileTab = screen.getByRole('tab', { name: 'demo.ts' })
    expect(screen.getByRole('tab', { name: '项目聊天' })).toBeTruthy()
    expect(screen.queryByRole('tab', { name: '新会话' })).toBeNull()
    expect(screen.queryByRole('button', { name: /切换标签组/u })).toBeNull()
    expect(document.querySelector('.session-group-switcher')).toBeNull()
    expect(document.querySelector('.session-search-trigger')).toBeNull()
    expect(fileTab.getAttribute('aria-selected')).toBe('true')

    topbarState.navigationCollapsed = true
    view.rerender(<Topbar visible />)
    expect(screen.queryByRole('button', { name: /切换标签组/u })).toBeNull()
    expect(document.querySelector('.session-group-switcher')).toBeNull()
    expect(document.querySelector('.session-search-trigger')).toBeNull()
    expect(screen.getByRole('tab', { name: 'demo.ts' })).toBe(fileTab)

    topbarState.navigationCollapsed = false
    view.rerender(<Topbar visible />)
    expect(screen.queryByRole('button', { name: /切换标签组/u })).toBeNull()
    expect(screen.getByRole('tab', { name: 'demo.ts' })).toBe(fileTab)
    expect(topbarState.selectFile).not.toHaveBeenCalled()
    expect(topbarState.selectSession).not.toHaveBeenCalled()
  })

  it('右键标签提供关闭当前项目全部标签入口，快捷键不再呼出平铺标签弹窗', () => {
    topbarState.navigationCollapsed = true
    render(<Topbar visible />)

    fireEvent.keyDown(window, { key: 'o', ctrlKey: true, shiftKey: true })
    expect(screen.queryByRole('textbox', { name: '搜索工作标签' })).toBeNull()

    const tabShell = screen.getByRole('tab', { name: 'demo.ts' }).closest('.session-tab-shell')!
    fireEvent.contextMenu(tabShell)
    fireEvent.click(screen.getByRole('menuitem', { name: '关闭当前项目全部标签' }))
    expect(topbarState.closeProjectTabs).toHaveBeenCalledWith(['chat'], expect.any(Function))
  })

  it('共享工作目录的无项目会话仍按会话归属隔离到独立顶部标签组', () => {
    topbarState.unassigned = true
    topbarState.view = 'conversation'
    render(<Topbar visible />)

    expect(screen.getByRole('tab', { name: '无项目聊天' }).getAttribute('aria-selected')).toBe(
      'true',
    )
    expect(screen.queryByRole('tab', { name: '项目聊天' })).toBeNull()
  })

  it('分屏组与标签焦点相互解耦，切出返回保留两侧比例且多组互不破坏', () => {
    let tabsApi!: NonNullable<ReturnType<typeof useWorkspaceTabs>>
    function TopbarWithTabs() {
      tabsApi = useWorkspaceTabs()!
      return <Topbar visible />
    }

    const view = render(
      <WorkspaceTabsProvider>
        <TopbarWithTabs />
      </WorkspaceTabsProvider>,
    )

    let fileTab = screen.getByRole('tab', { name: 'demo.ts' })
    let chatTab = screen.getByRole('tab', { name: '项目聊天' })
    expect(fileTab.getAttribute('aria-selected')).toBe('true')
    expect(chatTab.getAttribute('aria-selected')).toBe('false')
    expect(fileTab.title).toBe('src/demo.ts')

    fireEvent.click(chatTab)
    expect(topbarState.selectSession).toHaveBeenCalledWith('chat')

    topbarState.view = 'conversation'
    view.rerender(
      <WorkspaceTabsProvider>
        <TopbarWithTabs />
      </WorkspaceTabsProvider>,
    )
    expect(chatTab.getAttribute('aria-selected')).toBe('true')
    expect(fileTab.getAttribute('aria-selected')).toBe('false')

    const fileId = 'file:project:src/demo.ts'
    act(() => {
      tabsApi.splitTab('chat', fileId, 'left')
    })
    act(() => {
      tabsApi.setSplitRatio(0.6)
    })

    fileTab = screen.getByRole('tab', { name: 'demo.ts' })
    chatTab = screen.getByRole('tab', { name: '项目聊天' })
    const splitUnit = fileTab.closest('[data-split-group]')
    expect(splitUnit).not.toBeNull()
    expect(chatTab.closest('[data-tab-unit]')).toBe(splitUnit)
    expect(splitUnit!.querySelectorAll('[role="tab"]')).toHaveLength(2)

    topbarState.selectFile.mockClear()
    topbarState.selectSession.mockClear()
    fireEvent.click(fileTab)
    expect(tabsApi.focusedTabId).toBe(fileId)
    expect(fileTab.getAttribute('aria-selected')).toBe('true')
    expect(topbarState.view).toBe('conversation')
    expect(topbarState.selectFile).not.toHaveBeenCalled()

    fireEvent.click(chatTab)
    expect(tabsApi.focusedTabId).toBe('chat')
    expect(topbarState.selectSession).not.toHaveBeenCalled()

    act(() => {
      expect(tabsApi.splitTab('第三个标签', fileId, 'right')).toBe(false)
      expect(tabsApi.splitTab('chat', '第三个标签', 'left')).toBe(false)
    })
    expect(tabsApi.splitGroups).toEqual([{ tabs: ['chat', fileId], ratio: 0.6 }])
    expect(tabsApi.focusedTabId).toBe('chat')

    act(() => {
      tabsApi.focus('第三个标签')
    })
    expect(tabsApi.split).toBeNull()
    expect(tabsApi.splitGroups).toEqual([{ tabs: ['chat', fileId], ratio: 0.6 }])

    act(() => {
      tabsApi.focus(fileId)
    })
    expect(tabsApi.split).toEqual(['chat', fileId])
    expect(tabsApi.splitRatio).toBe(0.6)
    expect(fileTab.title).toContain('与「项目聊天」组成分屏组')

    act(() => {
      tabsApi.splitTab('第三个标签', '第四个标签', 'left')
    })
    act(() => {
      tabsApi.setSplitRatio(0.4)
    })
    expect(tabsApi.splitGroups).toHaveLength(2)

    act(() => {
      tabsApi.focus('chat')
    })
    expect(tabsApi.split).toEqual(['chat', fileId])
    expect(tabsApi.splitRatio).toBe(0.6)

    act(() => {
      tabsApi.merge()
    })
    expect(tabsApi.splitGroups).toEqual([{ tabs: ['第三个标签', '第四个标签'], ratio: 0.4 }])

    act(() => {
      tabsApi.focus('第四个标签')
      tabsApi.removeTab('第三个标签')
    })
    expect(tabsApi.splitGroups).toEqual([])
  })

  it('标签拖拽克隆当前滚动位与草稿快照，取消拖拽不改状态，文件点击/双击/关闭互不干扰会话', () => {
    const view = render(
      <>
        <Topbar visible />
        <section data-work-panel="file:project:src/demo.ts">
          <div data-preview-scroll>
            <p>预览中的真实文件内容</p>
          </div>
          <textarea defaultValue="原草稿" />
        </section>
      </>,
    )

    const panel = view.container.querySelector<HTMLElement>('[data-work-panel]')!
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(createMockTabRect(800, 600, 80))
    panel.querySelector<HTMLElement>('[data-preview-scroll]')!.scrollTop = 80
    panel.querySelector<HTMLElement>('[data-preview-scroll]')!.scrollLeft = 12
    panel.querySelector('textarea')!.value = '当前未发送草稿'

    act(() => {
      topbarState.dragHandler?.('file:project:src/demo.ts', 150, 70, 'detach')
    })
    expect(document.querySelector('.tab-drag-card')?.textContent).toContain('预览中的真实文件内容')
    expect(document.querySelector('.tab-drag-card')?.textContent).toContain('demo.ts')
    expect(document.querySelector('.tab-drag-snapshot [data-preview-scroll]')?.scrollTop).toBe(80)
    expect(document.querySelector('.tab-drag-snapshot [data-preview-scroll]')?.scrollLeft).toBe(12)
    expect(document.querySelector<HTMLTextAreaElement>('.tab-drag-snapshot textarea')?.value).toBe(
      '当前未发送草稿',
    )
    expect(document.body.dataset.workbenchDragging).toBe('true')

    act(() => {
      topbarState.dragHandler?.('file:project:src/demo.ts', 150, 70, 'cancel')
    })
    expect(document.querySelector('.tab-drag-card')).toBeNull()
    expect(document.body.dataset.workbenchDragging).toBeUndefined()
    expect(topbarState.selectFile).not.toHaveBeenCalled()

    const fileTab = screen.getByRole('tab', { name: 'demo.ts' })
    fireEvent.click(fileTab)
    fireEvent.doubleClick(fileTab)
    fireEvent.click(screen.getByRole('button', { name: '关闭 src/demo.ts' }))

    expect(topbarState.selectFile).toHaveBeenCalledWith('src/demo.ts')
    expect(topbarState.pinFile).toHaveBeenCalledWith('src/demo.ts')
    expect(topbarState.closeFile).toHaveBeenCalledWith('src/demo.ts')
    expect(topbarState.closeSession).not.toHaveBeenCalled()
  })

  it('Delete 快捷键仅关闭当前聚焦资源，不误关后台会话也不触发悬停宽度锁定', () => {
    const onHoldVisibleChange = vi.fn()
    render(<Topbar visible onHoldVisibleChange={onHoldVisibleChange} />)

    fireEvent.keyDown(screen.getByRole('tab', { name: 'demo.ts' }), { key: 'Delete' })
    expect(topbarState.closeFile).toHaveBeenCalledWith('src/demo.ts')
    expect(topbarState.closeSession).not.toHaveBeenCalled()
    expect(onHoldVisibleChange).not.toHaveBeenCalledWith(true)
  })

  it('指针停留在标签栏点击关闭时锁定标签宽度并通知顶栏保活，指针离开后释放', () => {
    const onHoldVisibleChange = vi.fn()
    const { container } = render(<Topbar visible onHoldVisibleChange={onHoldVisibleChange} />)
    const frame = container.querySelector<HTMLElement>('.session-tabs-frame')!
    const closeButton = screen.getByRole('button', { name: '关闭 src/demo.ts' })
    const shell = closeButton.closest<HTMLElement>('.session-tab-shell')!
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(createMockTabRect(320, 26))

    fireEvent.pointerEnter(frame)
    fireEvent.click(closeButton, { detail: 1 })
    expect(topbarState.closeFile).toHaveBeenCalledWith('src/demo.ts')
    expect(onHoldVisibleChange).toHaveBeenLastCalledWith(true)
    expect(frame.dataset.closeWidthLocked).toBe('true')

    fireEvent.pointerLeave(frame)
    expect(onHoldVisibleChange).toHaveBeenLastCalledWith(false)
    expect(frame.dataset.closeWidthLocked).toBeUndefined()
  })

  it('隐藏与展开态均无浮动胶囊或平铺总览入口，并正确处理平台保存与新建快捷键', () => {
    const view = render(<Topbar visible={false} />)
    const header = document.querySelector<HTMLElement>('.session-chrome')
    const frame = document.querySelector<HTMLElement>('.session-tabs-frame')

    expect(document.querySelector('[data-floating-tab-actions="true"]')).toBeNull()
    expect(header?.dataset.tabsVisible).toBe('false')
    expect(frame?.getAttribute('aria-hidden')).toBe('true')
    expect(screen.queryByRole('button', { name: '平铺选择标签' })).toBeNull()
    expect(screen.queryByRole('button', { name: '新建工作标签' })).toBeNull()

    fireEvent.keyDown(window, { key: 's', ctrlKey: true })
    expect(topbarState.saveFile).toHaveBeenCalledWith(undefined, 'src/demo.ts')

    fireEvent.keyDown(window, { key: 't', ctrlKey: true })
    expect(topbarState.createSession).toHaveBeenCalledWith('project')

    runWithPlatform('darwin', () => {
      // macOS 上 Ctrl+T 保留给终端控制序列，仅 Cmd+T 触发新聊天。
      fireEvent.keyDown(window, { key: 't', ctrlKey: true })
      expect(topbarState.createSession).toHaveBeenCalledTimes(1)
      fireEvent.keyDown(window, { key: 't', metaKey: true })
      expect(topbarState.createSession).toHaveBeenCalledTimes(2)
    })

    fireEvent.keyDown(window, { key: 'o', ctrlKey: true, shiftKey: true })
    expect(screen.queryByRole('textbox', { name: '搜索工作标签' })).toBeNull()

    view.rerender(<Topbar visible />)
    expect(document.querySelector('[data-floating-tab-actions="true"]')).toBeNull()
    expect(header?.dataset.tabsVisible).toBe('true')
    expect(frame?.getAttribute('aria-hidden')).toBe('false')
    expect(screen.queryByRole('button', { name: '平铺选择标签' })).toBeNull()
    expect(screen.queryByRole('button', { name: '新建工作标签' })).toBeNull()
  })

  it('Windows 平台同样保持无冗余胶囊并统一响应用桌面菜单的标签动作', () => {
    const bridge = installTabActionBridge()
    try {
      runWithPlatform('win32', () => {
        const view = render(
          <WorkspaceTabsProvider>
            <Topbar visible={false} />
          </WorkspaceTabsProvider>,
        )
        expect(document.querySelector('[data-floating-tab-actions="true"]')).toBeNull()
        expect(screen.queryByRole('button', { name: '平铺选择标签' })).toBeNull()
        expect(screen.queryByRole('button', { name: '新建工作标签' })).toBeNull()

        bridge.emit({ action: 'new-session' })
        expect(topbarState.createSession).toHaveBeenCalledWith('project')

        view.rerender(
          <WorkspaceTabsProvider>
            <Topbar visible />
          </WorkspaceTabsProvider>,
        )
        expect(document.querySelector('[data-floating-tab-actions="true"]')).toBeNull()
        expect(screen.queryByRole('button', { name: '平铺选择标签' })).toBeNull()
        expect(screen.queryByRole('button', { name: '新建工作标签' })).toBeNull()
      })
    } finally {
      bridge.restore()
    }
  })

  it('ConversationFrame 仅在 overlayComposer 启用时挂载单层顶部渐进遮罩', () => {
    const view = render(
      <ConversationFrame width={null} onWidthChange={undefined} overlayComposer>
        <div>对话正文</div>
      </ConversationFrame>,
    )
    const blur = document.querySelector<HTMLElement>('[data-top-progressive-blur="true"]')
    expect(blur).not.toBeNull()
    expect(blur?.getAttribute('aria-hidden')).toBe('true')
    expect(blur?.children).toHaveLength(0)

    view.rerender(
      <ConversationFrame width={null} onWidthChange={undefined} overlayComposer={false}>
        <div>非对话内容</div>
      </ConversationFrame>,
    )
    expect(document.querySelector('[data-top-progressive-blur="true"]')).toBeNull()
  })

  it('全部项目模式下新建浏览器归属活跃项目，且 replaceSplitTab 原位替换分屏成员', () => {
    const bridge = installTabActionBridge()
    topbarState.allProjectsMode = true
    topbarState.view = 'conversation'
    let tabsApi!: NonNullable<ReturnType<typeof useWorkspaceTabs>>
    function Harness() {
      tabsApi = useWorkspaceTabs()!
      return <Topbar visible />
    }

    try {
      render(
        <WorkspaceTabsProvider>
          <Harness />
        </WorkspaceTabsProvider>,
      )

      bridge.emit({ action: 'new-browser' })
      expect(tabsApi.browserTabs).toHaveLength(1)
      expect(tabsApi.browserTabs[0]?.projectId).toBe('project')

      act(() => {
        expect(tabsApi.splitTab('session-b', 'session-a', 'right')).toBe(true)
        expect(tabsApi.replaceSplitTab('session-b', 'session-c')).toBe(true)
      })
      expect(tabsApi.splitGroups[0]?.tabs).toEqual(['session-a', 'session-c'])
      expect(tabsApi.focusedTabId).toBe('session-c')
    } finally {
      bridge.restore()
    }
  })

  it('仅剩窗口级 SSH 标签时顶栏正常展示分组与选中态，右键不提供整组关闭工作区入口', () => {
    const onlySsh = resolveWorkTabGroups(
      [createWorkTab({ id: 'ssh:prod', kind: 'ssh', projectId: 'unassigned', active: true })],
      [{ id: 'project', name: '项目' }],
      undefined,
    )
    expect(onlySsh.groups).toHaveLength(0)
    expect(onlySsh.activeGroup).toBeUndefined()
    expect(onlySsh.sshTabs).toHaveLength(1)
    expect(onlySsh.groupTabs).toHaveLength(1)
    expect(shouldShowSessionTabs(false, onlySsh.groupTabs)).toBe(true)
    expect(shouldShowSessionTabs(true, onlySsh.groupTabs)).toBe(true)

    topbarState.allProjectsMode = true
    topbarState.unassigned = true
    topbarState.openedSessionIds = ['other']
    topbarState.openFiles = []
    topbarState.view = 'connections'

    const closeSsh = vi.fn()
    let tabsApi!: NonNullable<ReturnType<typeof useWorkspaceTabs>>
    function SshTopbarHarness() {
      tabsApi = useWorkspaceTabs()!
      return <Topbar visible />
    }

    const view = render(
      <WorkspaceTabsProvider>
        <SshTopbarHarness />
      </WorkspaceTabsProvider>,
    )
    act(() => {
      tabsApi.publishSshGroup({
        activeId: 'prod',
        busy: false,
        tabs: [{ id: 'prod', title: '生产主机', description: 'root@prod:22' }],
        select: vi.fn(),
        close: closeSsh,
        render: () => null,
      })
    })

    expect(screen.getByRole('group', { name: '历史会话' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '无项目聊天' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '生产主机' }).getAttribute('aria-selected')).toBe('true')

    const workGroup = resolveWorkTabGroups(
      [
        createWorkTab({ id: 'work-1', kind: 'session', projectId: 'project:work', active: true }),
        createWorkTab({ id: 'ssh:prod', kind: 'ssh', projectId: 'unassigned' }),
      ],
      [
        { id: 'project:work', name: 'Work' },
        { id: 'project', name: '项目' },
      ],
      'project:work',
    )
    expect(workGroup.activeGroup?.name).toBe('Work')
    expect(workGroup.groupTabs).toHaveLength(2)

    topbarState.openedSessionIds = []
    view.rerender(
      <WorkspaceTabsProvider>
        <SshTopbarHarness />
      </WorkspaceTabsProvider>,
    )
    const sshGroup = screen.getByRole('group', { name: 'SSH' })
    const sshTab = screen.getByRole('tab', { name: '生产主机' })
    expect(sshGroup.contains(sshTab)).toBe(true)
    expect(sshTab.dataset.workTab).toBe('ssh')
    expect(sshTab.getAttribute('aria-selected')).toBe('true')
    expect(document.querySelector('.session-tabs-empty')).toBeNull()
    expect(document.querySelector('.session-tab-glass')?.hasAttribute('data-no-selection')).toBe(
      false,
    )

    fireEvent.contextMenu(sshTab)
    expect(screen.getByText('关闭标签')).toBeTruthy()
    expect(screen.queryByText('关闭当前工作区全部标签')).toBeNull()

    topbarState.allProjectsMode = false
    view.rerender(
      <WorkspaceTabsProvider>
        <SshTopbarHarness />
      </WorkspaceTabsProvider>,
    )
    expect(screen.getByRole('group', { name: '项目' }).contains(sshTab)).toBe(true)
    fireEvent.contextMenu(sshTab)
    expect(screen.queryByText('关闭当前工作区全部标签')).toBeNull()
    expect(closeSsh).not.toHaveBeenCalled()
  })
})
