// @vitest-environment jsdom
/**
 * 左侧导航面板与工作标签解耦单元测试（运行在 Vitest jsdom 环境）：
 * 校验主工作区切换到无侧栏标签（终端、浏览器）时保留左侧导航内容与高亮状态，
 * 以及进入和离开整页模式（plugins）后恢复原有 `navigationView` 的行为。
 * 测试内创建的 `WorkspaceStore` 与 `UiRuntime` 分别由 `afterEach` 与 `finally` 释放。
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { ConfigProvider } from 'antd'
import { useSyncExternalStore } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import { LeftPanel } from '../src/renderer/src/pages/workspace/components/leftpanel/index.tsx'
import type {
  DesktopBridge,
  DesktopSettings,
  HostStatus,
} from '../src/renderer/src/platform/contracts.ts'
import { UiRuntimeContext } from '../src/renderer/src/plugins/react.tsx'
import { UiRuntime } from '../src/renderer/src/plugins/registry.ts'

const workspaceHarness = vi.hoisted(() => ({
  store: null as WorkspaceStore | null,
  focus: vi.fn(),
  selectSsh: vi.fn(),
  selectProject: vi.fn(),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => {
    if (workspaceHarness.store === null) {
      throw new Error('测试尚未初始化 WorkspaceStore')
    }
    return workspaceHarness.store
  },
  useWorkspaceSnapshot: () => {
    const activeStore = workspaceHarness.store
    if (activeStore === null) {
      throw new Error('测试尚未初始化 WorkspaceStore')
    }
    return useSyncExternalStore(
      activeStore.subscribe,
      activeStore.getSnapshot,
      activeStore.getSnapshot,
    )
  },
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: () => ({ selectProject: workspaceHarness.selectProject }),
  useOptionalProjectWorkspace: () => ({ selectProject: workspaceHarness.selectProject }),
}))

vi.mock('../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx', () => ({
  useWorkspaceTabs: () => ({
    focus: workspaceHarness.focus,
    sshGroup: { select: workspaceHarness.selectSsh },
  }),
}))

const BASE_SETTINGS: DesktopSettings = {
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

const READY_HOST_STATUS: HostStatus = {
  kind: 'ready',
  ownership: 'external',
  identity: { reportedVersion: '测试版本' },
}

const noopUnsubscribe = () => () => undefined

function buildTestWorkspaceStore(): WorkspaceStore {
  const bridge: DesktopBridge = {
    version: 11,
    remote: {
      call: async () => ({}),
      cancelCall: async () => {},
      follow: () => () => {},
    },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: noopUnsubscribe,
    host: {
      status: async () => READY_HOST_STATUS,
      call: async () => ({ items: [] }),
      onStatusChanged: noopUnsubscribe,
      onSessionFrame: noopUnsubscribe,
      onHostFrame: noopUnsubscribe,
    },
    settings: {
      read: async () => BASE_SETTINGS,
      update: async patch => ({ ...BASE_SETTINGS, ...patch }),
      chooseBackground: async () => null,
      applyBackground: async () => BASE_SETTINGS,
      cancelBackground: async () => undefined,
      clearBackground: async () => BASE_SETTINGS,
      onChanged: noopUnsubscribe,
      onOpenRequested: noopUnsubscribe,
    },
  }
  const memory = new Map<string, string>()
  return new WorkspaceStore(bridge, {
    getItem: key => memory.get(key) ?? null,
    setItem: (key, value) => {
      memory.set(key, value)
    },
  })
}

const ModeGlyph = () => <span aria-hidden="true">icon</span>
const ConversationPane = () => <div data-testid="sidebar-conversation">对话侧栏</div>
const FilesPane = () => <div data-testid="sidebar-files">文件侧栏</div>
const PluginsPane = () => <div data-testid="sidebar-plugins">插件侧栏</div>

async function createModesRuntime(): Promise<UiRuntime> {
  const runtime = new UiRuntime()
  await runtime.install('test.modes', {
    inject: ['mydshSlots'],
    apply(ctx) {
      const definitions = [
        {
          id: 'conversation',
          label: '对话',
          mainIslandId: 'conversation',
          left: ConversationPane,
          sessionHome: true,
          order: 1,
        },
        {
          id: 'files',
          label: '项目文件',
          mainIslandId: 'files',
          left: FilesPane,
          order: 2,
        },
        { id: 'terminal', label: '终端', mainIslandId: 'terminal', order: 3 },
        { id: 'browser', label: '浏览器', mainIslandId: 'browser', order: 4 },
        {
          id: 'plugins',
          label: '插件',
          mainIslandId: 'plugins',
          left: PluginsPane,
          collapsePanelsOnEnter: true,
          order: 5,
        },
      ]
      for (const definition of definitions) {
        ctx.mydshSlots.registerMode({ ...definition, icon: ModeGlyph })
      }
    },
  })
  return runtime
}

function getModeButton(viewId: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-view="${viewId}"]`)
  if (!element) {
    throw new Error(`未找到模式按钮：${viewId}`)
  }
  return element
}

function expectActiveNavView(viewId: string, sidebarTestId?: string) {
  expect(getModeButton(viewId).getAttribute('aria-current')).toBe('page')
  if (sidebarTestId) {
    expect(screen.getByTestId(sidebarTestId)).toBeTruthy()
  }
}

beforeEach(() => {
  workspaceHarness.focus.mockReset()
  workspaceHarness.selectSsh.mockReset()
  workspaceHarness.selectProject.mockReset()
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    })),
  )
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
  workspaceHarness.store?.dispose()
  workspaceHarness.store = null
  vi.unstubAllGlobals()
})

describe('左侧导航面板与模式栏解耦', () => {
  it('切到终端/浏览器标签时不清空或改写左侧栏，离开整页插件模式后恢复既有导航视图', async () => {
    const store = buildTestWorkspaceStore()
    const runtime = await createModesRuntime()
    workspaceHarness.store = store
    const registeredModes = runtime.slots.core
      .winners('modes')
      .map(entry => entry.component) as Parameters<WorkspaceStore['configureModes']>[0]
    store.configureModes(registeredModes)

    try {
      render(
        <ConfigProvider theme={{ token: { motion: false } }}>
          <UiRuntimeContext.Provider value={runtime}>
            <LeftPanel searchTrigger={null} />
          </UiRuntimeContext.Provider>
        </ConfigProvider>,
      )

      expectActiveNavView('conversation', 'sidebar-conversation')

      act(() => {
        store.setView('browser')
      })
      expectActiveNavView('conversation', 'sidebar-conversation')
      expect(screen.queryByTestId('sidebar-files')).toBeNull()

      act(() => {
        store.setView('terminal')
      })
      expectActiveNavView('conversation', 'sidebar-conversation')
      expect(screen.queryByTestId('sidebar-files')).toBeNull()

      fireEvent.click(getModeButton('files'))
      expectActiveNavView('files', 'sidebar-files')

      act(() => {
        store.setView('browser')
      })
      expectActiveNavView('files', 'sidebar-files')

      // 整页插件模式只影响当前顶层高亮，不应覆写用户此前停留的 navigationView。
      fireEvent.click(getModeButton('plugins'))
      expectActiveNavView('plugins')
      expect(store.getSnapshot().navigationView).toBe('files')

      act(() => {
        store.setView('browser')
      })
      expectActiveNavView('files', 'sidebar-files')
    } finally {
      await runtime.dispose()
    }
  })
})
