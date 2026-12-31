// @vitest-environment jsdom
/**
 * 工作标签关闭顺序回归测试：验证纯顺序算法、WorkspaceStore 与 WorkspaceTabsProvider 同域关闭，
 * 以及 WorkTabPanels 跨类型混排与拖动重排后严格遵守「优先左邻，首位右邻，无剩余再回欢迎态」规则。
 */
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { projectIdForCwd } from '../src/renderer/src/domain/project.ts'
import {
  resolveAdjacentItemAfterClose,
  resolveAdjacentTabAfterClose,
} from '../src/renderer/src/features/workspace-tabs/tab-order.ts'
import {
  WorkspaceTabsProvider,
  useWorkspaceTabs,
  type WorkTab,
} from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { WorkTabPanels } from '../src/renderer/src/features/workspace-tabs/WorkTabPanels.tsx'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type { DesktopBridge } from '../src/renderer/src/platform/contracts.ts'

const panelMocks = vi.hoisted(() => ({
  activeView: 'conversation',
  selectedProjectId: 'project:alpha' as string | null,
  projects: [
    { id: 'project:alpha', name: 'Alpha' },
    { id: 'project:beta', name: 'Beta' },
  ] as readonly { readonly id: string; readonly name: string }[],
  tabs: [] as WorkTab[],
  enterNewSessionWelcome: vi.fn(),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  SessionScope: { Provider: ({ children }: { children: unknown }) => children },
  useWorkspaceSnapshot: () => ({
    activeView: panelMocks.activeView,
    selectedProjectId: panelMocks.selectedProjectId,
    projects: panelMocks.projects,
    workProject: null,
  }),
  useWorkspaceStore: () => ({
    selectedProject: () =>
      panelMocks.projects.find(item => item.id === panelMocks.selectedProjectId),
    enterNewSessionWelcome: panelMocks.enterNewSessionWelcome,
  }),
}))
vi.mock('../src/renderer/src/features/workspace-tabs/useWorkTabs.ts', () => ({
  useWorkTabs: () => panelMocks.tabs,
}))
vi.mock('../src/renderer/src/plugins/builtin/session.tsx', () => ({
  ConversationMain: () => <div>会话内容</div>,
}))
vi.mock('../src/renderer/src/features/browser/BrowserPanel.tsx', () => ({
  BrowserPanel: () => <div>浏览器内容</div>,
}))
vi.mock('../src/renderer/src/features/files/FileViewer.tsx', () => ({
  FileViewer: () => <div>文件内容</div>,
}))
vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  FileDocumentScope: ({ children }: { children: unknown }) => children,
}))
vi.mock('../src/renderer/src/features/source-control/SourceControlProvider.tsx', () => ({
  diffKey: () => 'diff',
  useOptionalSourceControl: () => null,
  useOptionalSourceControlTabs: () => null,
}))
vi.mock('../src/renderer/src/features/source-control/SourceControlView.tsx', () => ({
  SourceControlView: () => <div>差异内容</div>,
}))
vi.mock('../src/renderer/src/features/window/WindowControls.tsx', () => ({
  WindowControls: () => null,
  useSharedWindowState: () => ({ state: null, readError: '' }),
}))

class StubResizeObserver {
  observe(): void {}
  disconnect(): void {}
  unobserve(): void {}
}

function makeTab(id: string, kind: WorkTab['kind'], patch: Partial<WorkTab> = {}): WorkTab {
  const select = patch.select ?? vi.fn()
  return {
    id,
    kind,
    projectId: patch.projectId ?? 'project:alpha',
    title: id,
    description: id,
    active: false,
    navigate: patch.navigate ?? select,
    select,
    close: vi.fn(),
    ...patch,
  }
}

function createPanelHarness() {
  let tabsApi!: NonNullable<ReturnType<typeof useWorkspaceTabs>>
  function Harness() {
    tabsApi = useWorkspaceTabs()!
    return <WorkTabPanels />
  }
  const view = render(
    <WorkspaceTabsProvider>
      <Harness />
    </WorkspaceTabsProvider>,
  )
  return {
    get api() {
      return tabsApi
    },
    update(tabs: WorkTab[], next?: { activeView?: string; selectedProjectId?: string | null }) {
      if (next?.activeView !== undefined) panelMocks.activeView = next.activeView
      if (next && 'selectedProjectId' in next) {
        panelMocks.selectedProjectId = next.selectedProjectId ?? null
      }
      panelMocks.tabs = tabs
      view.rerender(
        <WorkspaceTabsProvider>
          <Harness />
        </WorkspaceTabsProvider>,
      )
    },
    unmount: () => view.unmount(),
  }
}

function createMultiSessionStoreHarness(options?: { readonly runningBlankId?: string }) {
  const alphaPath = '/repo/alpha'
  const betaPath = '/repo/beta'
  const sessions = [
    {
      sessionId: 's-1',
      cwd: alphaPath,
      title: '会话一',
      running: false,
      blank: false,
      createdAt: 10,
      updatedAt: 30,
    },
    {
      sessionId: 's-2',
      cwd: alphaPath,
      title: '会话二',
      running: false,
      blank: false,
      createdAt: 20,
      updatedAt: 20,
    },
    {
      sessionId: 's-3',
      cwd: alphaPath,
      title: '会话三',
      running: false,
      blank: false,
      createdAt: 30,
      updatedAt: 10,
    },
    ...(options?.runningBlankId
      ? [
          {
            sessionId: options.runningBlankId,
            cwd: alphaPath,
            title: '新会话',
            running: true,
            blank: true,
            createdAt: 35,
            updatedAt: 35,
          },
        ]
      : []),
    {
      sessionId: 'beta-1',
      cwd: betaPath,
      title: '乙会话',
      running: false,
      blank: false,
      createdAt: 5,
      updatedAt: 5,
    },
  ]
  const alphaIds = sessions.filter(item => item.cwd === alphaPath).map(item => item.sessionId)
  const bridge = {
    version: 19,
    platform: 'darwin',
    host: {
      status: vi.fn(async () => ({
        kind: 'ready' as const,
        ownership: 'external' as const,
        identity: {},
      })),
      call: vi.fn(async (operation: string): Promise<unknown> => {
        if (operation === 'listSessions') return { items: [...sessions] }
        if (operation === 'listWorkspaces') {
          return {
            items: [
              {
                workspaceId: 'ws-alpha',
                path: alphaPath,
                title: 'Alpha',
                createdAt: '2026-11-27T00:00:00.000Z',
                updatedAt: '2026-11-27T00:00:00.000Z',
                sessionIds: alphaIds,
              },
              {
                workspaceId: 'ws-beta',
                path: betaPath,
                title: 'Beta',
                createdAt: '2026-11-27T00:00:00.000Z',
                updatedAt: '2026-11-27T00:00:00.000Z',
                sessionIds: ['beta-1'],
              },
            ],
            archivedSessionIds: [],
          }
        }
        if (operation === 'listArchivedSessions') return { sessionIds: [] }
        if (operation === 'listPermissionPresets') return { items: [] }
        if (operation === 'listModels') return { providers: [], current: null }
        if (operation === 'loadSessionPage') return { records: [], hasMore: false }
        if (operation === 'listSessionCommands') return { commands: [], skills: [] }
        return {}
      }),
      onStatusChanged: () => () => undefined,
      onHostFrame: () => () => undefined,
      onSessionFrame: () => () => undefined,
      followSession: vi.fn(async () => undefined),
      unfollowSession: vi.fn(async () => undefined),
      respondInteraction: vi.fn(async () => ({ accepted: true })),
    },
    settings: {
      read: vi.fn(async () => null),
      update: vi.fn(async () => null),
      onChanged: () => () => undefined,
      onOpenRequested: () => () => undefined,
    },
    project: { list: vi.fn(async () => []), call: vi.fn(async () => ({})) },
  } as unknown as DesktopBridge
  return {
    bridge,
    storage: { getItem: () => null, setItem: () => undefined },
    alphaProjectId: projectIdForCwd(alphaPath),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('ResizeObserver', StubResizeObserver)
  panelMocks.activeView = 'conversation'
  panelMocks.selectedProjectId = 'project:alpha'
  panelMocks.projects = [
    { id: 'project:alpha', name: 'Alpha' },
    { id: 'project:beta', name: 'Beta' },
  ]
  panelMocks.tabs = []
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('标签关闭邻近顺序算法', () => {
  it('优先返回左侧上一项，关闭首位时返回右侧下一项，仅剩一项返回 undefined', () => {
    expect(resolveAdjacentItemAfterClose(['A', 'B', 'C'], 2)).toBe('B')
    expect(resolveAdjacentItemAfterClose(['A', 'B', 'C'], 1)).toBe('A')
    expect(resolveAdjacentItemAfterClose(['A', 'B', 'C'], 0)).toBe('B')
    expect(resolveAdjacentItemAfterClose(['A', 'B'], 1)).toBe('A')
    expect(resolveAdjacentItemAfterClose(['A', 'B'], 0)).toBe('B')
    expect(resolveAdjacentItemAfterClose(['A'], 0)).toBeUndefined()
    expect(resolveAdjacentItemAfterClose(['A', 'B'], -1)).toBeUndefined()
  })

  it('跨类型视觉序列在单项与批量关闭时均先向左找存活标签，左侧无存活再向右找', () => {
    expect(resolveAdjacentTabAfterClose(['A', 'B', 'C'], 'B', new Set(['A', 'C']))).toBe('A')
    expect(resolveAdjacentTabAfterClose(['A', 'B', 'C'], 'A', new Set(['B', 'C']))).toBe('B')
    expect(resolveAdjacentTabAfterClose(['A', 'B', 'C'], 'C', new Set(['A', 'B']))).toBe('B')
    expect(resolveAdjacentTabAfterClose(['A', 'B', 'C', 'D'], 'B', new Set(['A', 'D']))).toBe('A')
    expect(resolveAdjacentTabAfterClose(['A', 'B', 'C'], 'A', new Set(['C']))).toBe('C')
    expect(resolveAdjacentTabAfterClose(['A'], 'A', new Set())).toBeUndefined()
  })
})

describe('同域标签关闭邻近行为', () => {
  it('WorkspaceStore 关闭中间会话跳向左邻、关闭首位跳向右邻、关闭最后标签才进入同项目欢迎态', async () => {
    const harness = createMultiSessionStoreHarness()
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    await store.initialize()

    store.selectSession('s-1')
    store.selectSession('s-2')
    store.selectSession('s-3')
    expect(store.getSnapshot().openedSessionIds).toEqual(['s-1', 's-2', 's-3'])

    store.selectSessionTab('s-2')
    store.closeSessionTab('s-2')
    expect(store.getSnapshot().selectedSessionId).toBe('s-1')
    expect(store.getSnapshot().openedSessionIds).toEqual(['s-1', 's-3'])

    store.closeSessionTab('s-1')
    expect(store.getSnapshot().selectedSessionId).toBe('s-3')

    store.closeSessionTab('s-3')
    expect(store.getSnapshot().selectedSessionId).toBeNull()
    expect(store.getSnapshot().newSessionProjectId).toBe(harness.alphaProjectId)
    store.dispose()
  })

  it('WorkspaceStore 关闭会话时不跳过已开始运行的空白新会话，且在 command-watch 视图关闭后台会话不抢焦点', async () => {
    const harness = createMultiSessionStoreHarness({ runningBlankId: 's-live-blank' })
    const store = new WorkspaceStore(harness.bridge, harness.storage)
    await store.initialize()

    store.selectSession('s-live-blank')
    store.selectSession('s-1')
    store.closeSessionTab('s-1')
    expect(store.getSnapshot().selectedSessionId).toBe('s-live-blank')

    store.setView('command-watch')
    store.closeSessionTab('s-live-blank')
    expect(store.getSnapshot().activeView).toBe('command-watch')
    expect(store.getSnapshot().openedSessionIds).not.toContain('s-live-blank')
    store.dispose()
  })

  it('WorkspaceTabsProvider 关闭同项目浏览器标签按左邻优先、首位右邻切换', () => {
    let tabsApi!: NonNullable<ReturnType<typeof useWorkspaceTabs>>
    function Harness() {
      tabsApi = useWorkspaceTabs()!
      return null
    }
    render(
      <WorkspaceTabsProvider>
        <Harness />
      </WorkspaceTabsProvider>,
    )

    act(() => {
      tabsApi.ensureBrowserTab('b1', 'project:alpha', '网页一')
      tabsApi.ensureBrowserTab('b2', 'project:alpha', '网页二')
      tabsApi.ensureBrowserTab('b3', 'project:alpha', '网页三')
      tabsApi.selectBrowser('b2')
    })
    act(() => tabsApi.removeBrowserTab('b2'))
    expect(tabsApi.activeBrowserId).toBe('b1')

    act(() => tabsApi.removeBrowserTab('b1'))
    expect(tabsApi.activeBrowserId).toBe('b3')
  })
})

describe('跨类型混排与拖动重排后的 WorkTabPanels 关闭回退', () => {
  it('双标签 [原生会话, ACP] 关闭任一激活标签时直接切往另一个标签，绝不落入空欢迎页', () => {
    const selectSession = vi.fn()
    const selectAcp = vi.fn()

    panelMocks.activeView = 'acp'
    panelMocks.tabs = [
      makeTab('session-1', 'session', { select: selectSession }),
      makeTab('acp:a1', 'acp', { active: true, select: selectAcp }),
    ]
    const viewA = createPanelHarness()
    viewA.update([makeTab('session-1', 'session', { select: selectSession })])
    expect(selectSession).toHaveBeenCalledTimes(1)
    expect(panelMocks.enterNewSessionWelcome).not.toHaveBeenCalled()
    viewA.unmount()

    vi.clearAllMocks()
    panelMocks.activeView = 'conversation'
    panelMocks.tabs = [
      makeTab('session-1', 'session', { active: true, select: selectSession }),
      makeTab('acp:a1', 'acp', { select: selectAcp }),
    ]
    const viewB = createPanelHarness()
    viewB.update([makeTab('acp:a1', 'acp', { select: selectAcp })])
    expect(selectAcp).toHaveBeenCalledTimes(1)
    expect(panelMocks.enterNewSessionWelcome).not.toHaveBeenCalled()
  })

  it('[会话1, 文件1, 会话2] 关闭右侧会话2 时优先跳向视觉左邻文件1，即使同域默认曾选中会话1', () => {
    const selectFile = vi.fn()
    panelMocks.tabs = [
      makeTab('s-1', 'session'),
      makeTab('file:project:alpha:a.ts', 'file', { select: selectFile }),
      makeTab('s-2', 'session', { active: true }),
    ]
    const harness = createPanelHarness()
    harness.update([
      makeTab('s-1', 'session', { active: true }),
      makeTab('file:project:alpha:a.ts', 'file', { select: selectFile }),
    ])
    expect(selectFile).toHaveBeenCalledTimes(1)
  })

  it('[会话, 文件] 关闭文件与 [会话, 差异] 关闭差异均切回左侧会话；[终端, 会话, 浏览器] 关闭首位终端切向右邻会话', () => {
    const selectSession = vi.fn()
    const selectBrowser = vi.fn()

    panelMocks.activeView = 'files'
    panelMocks.tabs = [
      makeTab('s-1', 'session', { select: selectSession }),
      makeTab('file:project:alpha:a.ts', 'file', { active: true }),
    ]
    const fileView = createPanelHarness()
    fileView.update([makeTab('s-1', 'session', { select: selectSession })])
    expect(selectSession).toHaveBeenCalledTimes(1)
    fileView.unmount()

    vi.clearAllMocks()
    panelMocks.activeView = 'changes'
    panelMocks.tabs = [
      makeTab('s-1', 'session', { select: selectSession }),
      makeTab('diff:project:alpha:a.ts', 'diff', { active: true }),
    ]
    const diffView = createPanelHarness()
    diffView.update([makeTab('s-1', 'session', { select: selectSession })])
    expect(selectSession).toHaveBeenCalledTimes(1)
    diffView.unmount()

    vi.clearAllMocks()
    panelMocks.activeView = 'terminal'
    panelMocks.tabs = [
      makeTab('terminal:access:t1', 'terminal', { active: true }),
      makeTab('s-1', 'session', { select: selectSession }),
      makeTab('browser:b1', 'browser', { select: selectBrowser }),
    ]
    const termView = createPanelHarness()
    termView.update([
      makeTab('s-1', 'session', { select: selectSession }),
      makeTab('browser:b1', 'browser', { select: selectBrowser }),
    ])
    expect(selectSession).toHaveBeenCalledTimes(1)
    expect(selectBrowser).not.toHaveBeenCalled()
  })

  it('拖动重排顶栏顺序后，关闭当前标签严格按新的视觉左邻切换', () => {
    const selectTerminal = vi.fn()
    const selectFile = vi.fn()
    panelMocks.tabs = [
      makeTab('s-1', 'session', { active: true }),
      makeTab('file:project:alpha:a.ts', 'file', { select: selectFile }),
      makeTab('terminal:access:t1', 'terminal', { select: selectTerminal }),
    ]
    const harness = createPanelHarness()
    act(() => {
      harness.api.setTabOrder(['terminal:access:t1', 's-1', 'file:project:alpha:a.ts'])
    })
    harness.update([
      makeTab('file:project:alpha:a.ts', 'file', { select: selectFile }),
      makeTab('terminal:access:t1', 'terminal', { select: selectTerminal }),
    ])
    expect(selectTerminal).toHaveBeenCalledTimes(1)
    expect(selectFile).not.toHaveBeenCalled()
  })

  it('关闭后台非激活标签（含同视图后台浏览器）、预览文件替换与切换项目均不误抢焦点，关闭分屏一侧保留存活伙伴', () => {
    const selectSession = vi.fn()
    const navigateBrowser = vi.fn()
    panelMocks.activeView = 'browser'
    panelMocks.tabs = [
      makeTab('browser:b1', 'browser', { active: true }),
      makeTab('s-1', 'session', { select: selectSession }),
      makeTab('browser:b2', 'browser'),
    ]
    const harness = createPanelHarness()

    // 1. 关闭后台浏览器标签不抢走当前激活浏览器焦点
    harness.update([
      makeTab('browser:b1', 'browser', { active: true }),
      makeTab('s-1', 'session', { select: selectSession }),
    ])
    expect(selectSession).not.toHaveBeenCalled()

    // 2. 预览文件被新打开的文件替换时不回退到左侧会话
    harness.update(
      [
        makeTab('s-1', 'session', { select: selectSession }),
        makeTab('file:project:alpha:preview-a.ts', 'file', { active: true }),
      ],
      { activeView: 'files' },
    )
    harness.update([
      makeTab('s-1', 'session', { select: selectSession }),
      makeTab('file:project:alpha:preview-b.ts', 'file', { active: true }),
    ])
    expect(selectSession).not.toHaveBeenCalled()

    // 3. 切换项目导致旧项目文件卸载时不把用户拉回旧项目会话
    harness.update(
      [
        makeTab('s-1', 'session', { select: selectSession }),
        makeTab('beta-1', 'session', { projectId: 'project:beta', active: true }),
      ],
      { activeView: 'conversation', selectedProjectId: 'project:beta' },
    )
    expect(selectSession).not.toHaveBeenCalled()

    // 4. 关闭分屏左侧成员时保留右侧存活伙伴，而非跳向分屏外的左邻
    harness.update(
      [
        makeTab('s-1', 'session', { select: selectSession }),
        makeTab('file:project:alpha:split.ts', 'file', { active: true }),
        makeTab('browser:split-b', 'browser', { navigate: navigateBrowser }),
      ],
      { activeView: 'files', selectedProjectId: 'project:alpha' },
    )
    act(() => {
      harness.api.splitTab('file:project:alpha:split.ts', 'browser:split-b', 'left')
    })
    harness.update([
      makeTab('s-1', 'session', { select: selectSession }),
      makeTab('browser:split-b', 'browser', { navigate: navigateBrowser }),
    ])
    expect(navigateBrowser).toHaveBeenCalledTimes(1)
    expect(selectSession).not.toHaveBeenCalled()
  })
})
