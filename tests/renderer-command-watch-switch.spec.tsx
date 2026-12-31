// @vitest-environment jsdom

/**
 * 命令观察标签页切换与宿主协调回归测试：
 * - 验证内置 `terminalUi` 注册 `command-watch` 视图模式，防止工作台将 `activeView='command-watch'` 误回退至对话；
 * - 验证点击「在终端标签页查看」或切换 `watch:*` 标签时，`activeView` 切至 `command-watch` 并正确挂载 `CommandWatchView`；
 * - 验证切入 `command-watch` 时不把交互终端 `TerminalWorkspace` 置于 `foreground`（不误开空终端 PTY），且左侧模式栏不出现多余入口。
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ConfigProvider } from 'antd'
import { useEffect, useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type {
  DesktopBridge,
  DesktopSettings,
  HostStatus,
} from '../src/renderer/src/platform/contracts.ts'
import { UiRuntimeContext, useIslands, useModes } from '../src/renderer/src/plugins/react.tsx'
import { UiRuntime } from '../src/renderer/src/plugins/registry.ts'

const harness = vi.hoisted(() => ({
  store: null as WorkspaceStore | null,
  terminalVisibilities: [] as string[],
  navigateProjectTab: vi.fn((_projectId: string, action: () => void) => {
    action()
  }),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => {
    if (harness.store === null) throw new Error('测试未初始化 WorkspaceStore')
    return harness.store
  },
  useWorkspaceSnapshot: () => {
    const store = harness.store
    if (store === null) throw new Error('测试未初始化 WorkspaceStore')
    return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  },
  SessionScope: {
    Provider: ({ children }: { readonly children: React.ReactNode }) => children,
  },
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: () => ({
    openFiles: [],
    selectedFile: null,
    fileDirty: false,
    documents: {},
    selectProject: vi.fn(),
    selectSession: vi.fn(),
    selectSessionTab: vi.fn(),
    closeSessionTab: vi.fn(),
    selectFileTab: vi.fn(),
    closeFileTab: vi.fn(),
    pinFile: vi.fn(),
    createWorkspace: vi.fn(),
    navigateProjectTab: harness.navigateProjectTab,
  }),
  useOptionalProjectWorkspace: () => ({
    openFiles: [],
    selectedFile: null,
    fileDirty: false,
    documents: {},
    selectProject: vi.fn(),
    selectSession: vi.fn(),
    selectSessionTab: vi.fn(),
    closeSessionTab: vi.fn(),
    selectFileTab: vi.fn(),
    closeFileTab: vi.fn(),
    pinFile: vi.fn(),
    createWorkspace: vi.fn(),
    navigateProjectTab: harness.navigateProjectTab,
  }),
  FileDocumentScope: ({ children }: { readonly children: React.ReactNode }) => children,
}))

vi.mock('../src/renderer/src/features/terminal/TerminalWorkspace.tsx', () => ({
  TerminalWorkspace: ({ visibility }: { readonly visibility: string }) => {
    harness.terminalVisibilities.push(visibility)
    return <div data-testid="terminal-island" data-visibility={visibility} />
  },
}))

import {
  CommandWatchProvider,
  useOptionalCommandWatch,
} from '../src/renderer/src/features/command-watch/CommandWatchProvider.tsx'
import { WorkspaceTabsProvider } from '../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx'
import { useWorkTabs } from '../src/renderer/src/features/workspace-tabs/useWorkTabs.ts'
import { LeftPanel } from '../src/renderer/src/pages/workspace/components/leftpanel/index.tsx'
import { MainPanel } from '../src/renderer/src/pages/workspace/components/mainpanel/index.tsx'
import { terminalUi } from '../src/renderer/src/plugins/builtin/terminal.tsx'

const defaultSettings: DesktopSettings = {
  version: 7,
  revision: 0,
  colorScheme: 'dark',
  canvasColorScheme: 'follow-interface',
  fontFamily: 'system',
  fontSize: 12,
  editorFontSize: 13,
  editorLineHeight: 'standard',
  editorLigatures: false,
  islandGap: 8,
  accentColor: '#5b6cff',
  canvasTransparency: 0.32,
  contentScrimOpacity: 0.16,
  backgrounds: { canvas: null, sidebar: null, content: null },
}

const readyHost: HostStatus = {
  kind: 'ready',
  ownership: 'external',
  identity: { reportedVersion: '测试版本' },
}

function createStore(): WorkspaceStore {
  const bridge: DesktopBridge = {
    version: 11,
    remote: { call: async () => ({}), cancelCall: async () => {}, follow: () => () => {} },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: () => () => undefined,
    host: {
      status: async () => readyHost,
      call: async () => ({ items: [] }),
      onStatusChanged: () => () => undefined,
      onSessionFrame: () => () => undefined,
      onHostFrame: () => () => undefined,
    },
    settings: {
      read: async () => defaultSettings,
      update: async patch => ({ ...defaultSettings, ...patch }),
      chooseBackground: async () => null,
      applyBackground: async () => defaultSettings,
      cancelBackground: async () => undefined,
      clearBackground: async () => defaultSettings,
      onChanged: () => () => undefined,
      onOpenRequested: () => () => undefined,
    },
  }
  const storage = new Map<string, string>()
  return new WorkspaceStore(bridge, {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => {
      storage.set(key, value)
    },
  })
}

const StubIcon = () => <span aria-hidden="true">icon</span>

function TabSwitchHarness() {
  const commandWatch = useOptionalCommandWatch()
  const workTabs = useWorkTabs()
  const modes = useModes()
  const islands = useIslands()
  const store = harness.store!
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  useEffect(() => {
    const homeModeId = store.configureModes(modes, islands)
    if (homeModeId !== null && !modes.some(mode => mode.id === snapshot.activeView)) {
      store.setView(homeModeId)
    }
  }, [islands, modes, snapshot.activeView, store])
  return (
    <div>
      <button
        type="button"
        onClick={() => {
          commandWatch?.openWatchTab({
            source: 'acp',
            projectId: 'proj-1',
            acpSessionId: 'acp-1',
            callId: 'call-rg-1',
            command: 'rg -n "top-progressive-blur" src',
            cwd: 'E:/Projects/MyDeepSeekHarness',
            fallbackOutput: 'src/demo.css:10: matched\n',
            fallbackStatus: 'completed',
          })
        }}
      >
        打开观察标签
      </button>
      <div role="tablist" aria-label="测试标签条">
        {workTabs.map(tab => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={tab.active}
            onClick={tab.select}
          >
            {tab.title}
          </button>
        ))}
      </div>
    </div>
  )
}

afterEach(() => {
  cleanup()
  harness.store?.dispose()
  harness.store = null
  harness.terminalVisibilities = []
  harness.navigateProjectTab.mockClear()
  vi.unstubAllGlobals()
})

describe('命令观察标签页模式注册与点击切换', () => {
  it('注册 command-watch 模式、支持点击切入观察视图且不误激活交互终端或污染左侧模式栏', async () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        disconnect(): void {}
      },
    )

    const store = createStore()
    harness.store = store

    const runtime = new UiRuntime()
    await runtime.install('fixture.chat', {
      apply(ctx) {
        ctx.mydshSlots.registerIsland({
          id: 'conversation',
          label: '对话',
          icon: StubIcon,
          component: () => <div>原生对话主区</div>,
          placements: ['main'],
          scope: 'session',
        })
        ctx.mydshSlots.registerIsland({
          id: 'session-info',
          label: '会话概览',
          icon: StubIcon,
          component: () => <div>右侧概览</div>,
          placements: ['right'],
          scope: 'session',
        })
        ctx.mydshSlots.registerMode({
          id: 'conversation',
          label: '对话',
          icon: StubIcon,
          mainIslandId: 'conversation',
          left: () => <div>对话侧栏</div>,
          defaultRightIslandId: 'session-info',
          sessionHome: true,
        })
      },
    })
    await runtime.install('mydsh.terminal-ui', terminalUi)

    const view = render(
      <ConfigProvider>
        <UiRuntimeContext.Provider value={runtime}>
          <WorkspaceTabsProvider>
            <CommandWatchProvider>
              <TabSwitchHarness />
              <LeftPanel searchTrigger={null} />
              <MainPanel />
            </CommandWatchProvider>
          </WorkspaceTabsProvider>
        </UiRuntimeContext.Provider>
      </ConfigProvider>,
    )

    try {
      // 左侧模式栏不包含 command-watch 按钮。
      expect(document.querySelector('.view-tabs [data-view="command-watch"]')).toBeNull()

      // 点击「在终端标签页查看」后直接切换到 command-watch 并渲染观察内容。
      fireEvent.click(screen.getByRole('button', { name: '打开观察标签' }))
      expect(store.getSnapshot().activeView).toBe('command-watch')
      expect(screen.getByText('src/demo.css:10: matched')).toBeTruthy()
      expect(screen.queryByText('当前模式暂时不可用')).toBeNull()
      // 交互终端浮岛全程保持 hidden，不顺带拉起空终端 PTY。
      expect(harness.terminalVisibilities.includes('foreground')).toBe(false)

      // 切回对话模式后，再点击顶部观察标签应可靠切回 command-watch 并重新显示观察内容。
      act(() => {
        store.setView('conversation')
      })
      expect(store.getSnapshot().activeView).toBe('conversation')

      const watchTab = screen.getByRole('tab', { name: /rg -n "top-progressive-blu/u })
      expect(watchTab.getAttribute('aria-selected')).toBe('false')
      fireEvent.click(watchTab)
      expect(store.getSnapshot().activeView).toBe('command-watch')
      expect(watchTab.getAttribute('aria-selected')).toBe('true')
      expect(screen.getByText('src/demo.css:10: matched')).toBeTruthy()
      expect(harness.terminalVisibilities.includes('foreground')).toBe(false)
    } finally {
      view.unmount()
      await runtime.dispose()
    }
  })
})
