/**
 * 插件模式左侧插件列表与非收缩侧栏测试：验证 `pluginManagerUi` 注册配置仅收起右栏并挂载
 * `PluginSidebar`，进入插件模式后左侧保留展开并列出内置与已安装插件，且与主区配置页双向同步。
 */
// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ConfigProvider } from 'antd'
import { useSyncExternalStore } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginManager } from '../src/renderer/src/features/plugins/PluginManager.tsx'
import { PluginSidebar } from '../src/renderer/src/features/plugins/PluginSidebar.tsx'
import { PluginWorkspaceProvider } from '../src/renderer/src/features/plugins/PluginWorkspaceProvider.tsx'
import { WorkspaceStore } from '../src/renderer/src/models/workspace/store.ts'
import type {
  DesktopBridge,
  DesktopSettings,
  HostStatus,
} from '../src/renderer/src/platform/contracts.ts'
import { pluginManagerUi } from '../src/renderer/src/plugins/builtin/plugin-manager.tsx'
import { UiRuntimeContext } from '../src/renderer/src/plugins/react.tsx'
import { UiRuntime, type SettingsPageProps } from '../src/renderer/src/plugins/registry.ts'
import type { MydshPluginInfo } from '../src/shared/plugins.ts'

const mockState = vi.hoisted(() => ({
  store: null as WorkspaceStore | null,
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => {
    if (mockState.store === null) throw new Error('测试未初始化 WorkspaceStore')
    return mockState.store
  },
  useWorkspaceSnapshot: () => {
    const store = mockState.store
    if (store === null) throw new Error('测试未初始化 WorkspaceStore')
    return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  },
}))

vi.mock('../src/renderer/src/hooks/useWorkspaceSelector.ts', () => ({
  shallowEqual: (left: unknown, right: unknown) => Object.is(left, right),
  useWorkspaceSelector: <T,>(selector: (state: ReturnType<WorkspaceStore['getSnapshot']>) => T) => {
    const store = mockState.store
    if (store === null) throw new Error('测试未初始化 WorkspaceStore')
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    return selector(snapshot)
  },
}))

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

const sampleInstalledPlugins: readonly MydshPluginInfo[] = [
  {
    id: 'demo.installed-tool',
    name: '示例扩展插件',
    version: '1.2.0',
    source: 'user',
    enabled: true,
    running: true,
    status: 'active',
    directory: '/mock/plugins/demo-installed-tool',
    apiVersion: 1,
  },
]

function createBridge(
  installed: readonly MydshPluginInfo[] = sampleInstalledPlugins,
): DesktopBridge {
  return {
    version: 11,
    remote: {
      call: async () => ({}),
      cancelCall: async () => {},
      follow: () => () => {},
    },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: () => () => undefined,
    host: {
      status: async () => readyHost,
      call: async operation => {
        if (operation === 'mydshPlugins.list') return installed
        if (operation === 'describeSettings') return { namespaces: [] }
        return { items: [] }
      },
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
}

function createStore(bridge: DesktopBridge): WorkspaceStore {
  const storage = new Map<string, string>()
  return new WorkspaceStore(bridge, {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => {
      storage.set(key, value)
    },
  })
}

beforeEach(() => {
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
  mockState.store?.dispose()
  mockState.store = null
  delete (window as { dshDesktop?: DesktopBridge }).dshDesktop
  vi.unstubAllGlobals()
})

describe('插件模式侧栏与非收缩行为', () => {
  it('插件模式取消默认收起左侧栏，进入后保持左侧展开并同步 navigationView 为 plugins', async () => {
    const bridge = createBridge()
    const store = createStore(bridge)
    const runtime = new UiRuntime()
    await runtime.install('mydsh.plugin-manager-ui', pluginManagerUi)

    try {
      const modes = runtime.slots.core.winners('modes').map(entry => entry.component) as Parameters<
        WorkspaceStore['configureModes']
      >[0]
      const pluginMode = modes.find(mode => mode.id === 'plugins')
      expect(pluginMode).toBeDefined()
      expect(pluginMode?.collapsePanelsOnEnter).toBe('right')
      expect(pluginMode?.left).toBe(PluginSidebar)

      store.configureModes([
        {
          id: 'conversation',
          mainIslandId: 'conversation',
          sessionHome: true,
          left: () => null,
        },
        ...modes,
      ])
      expect(store.getSnapshot().navigationCollapsed).toBe(false)

      store.setView('plugins', { syncNavigation: true })
      expect(store.getSnapshot()).toMatchObject({
        activeView: 'plugins',
        navigationView: 'plugins',
        navigationCollapsed: false,
        informationCollapsed: true,
      })
    } finally {
      await runtime.dispose()
      store.dispose()
    }
  })

  it('左侧插件列表展示全部 6 个内置插件与已安装扩展，点击后与主区配置页双向同步', async () => {
    const bridge = createBridge()
    window.dshDesktop = bridge
    const store = createStore(bridge)
    const runtime = new UiRuntime()
    await runtime.install('mydsh.plugin-manager-ui', pluginManagerUi)
    mockState.store = store

    const modes = runtime.slots.core.winners('modes').map(entry => entry.component) as Parameters<
      WorkspaceStore['configureModes']
    >[0]
    store.configureModes([
      { id: 'conversation', mainIslandId: 'conversation', sessionHome: true, left: () => null },
      ...modes,
    ])
    store.setView('plugins', { syncNavigation: true })

    const settingsProps: SettingsPageProps = {
      state: {
        loading: false,
        saving: null,
        document: null,
        modelCatalog: null,
        modelProviders: [],
        credentials: {},
        presetRoster: null,
        error: null,
      },
      load: vi.fn(async () => undefined),
      mutate: vi.fn(async () => true),
      setCredential: vi.fn(async () => true),
      unsetCredential: vi.fn(async () => true),
      openDocument: vi.fn(async () => undefined),
      setState: vi.fn(),
    }

    try {
      render(
        <ConfigProvider theme={{ token: { motion: false } }}>
          <UiRuntimeContext.Provider value={runtime}>
            <PluginWorkspaceProvider>
              <PluginSidebar />
              <PluginManager {...settingsProps} standalone />
            </PluginWorkspaceProvider>
          </UiRuntimeContext.Provider>
        </ConfigProvider>,
      )

      const sidebar = screen.getByRole('navigation', { name: '插件列表' })
      const builtinSection = within(sidebar).getByRole('region', { name: '内置插件列表' })
      expect(within(builtinSection).getAllByRole('button')).toHaveLength(6)
      expect(within(builtinSection).getByRole('button', { name: '打开 终端' })).toBeTruthy()
      expect(within(builtinSection).getByRole('button', { name: '打开 ChatGPT 订阅' })).toBeTruthy()
      expect(within(builtinSection).getByRole('button', { name: '打开 ACP 外部代理' })).toBeTruthy()

      const installedSection = within(sidebar).getByRole('region', { name: '已安装插件列表' })
      const installedItem = await within(installedSection).findByRole('button', {
        name: '打开 示例扩展插件',
      })
      expect(installedItem).toBeTruthy()

      // 点击左侧已安装插件后主区直接切入详情页，侧栏同步高亮。
      fireEvent.click(installedItem)
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: '示例扩展插件' })).toBeTruthy()
        expect(installedItem.getAttribute('aria-current')).toBe('page')
      })

      // 点击主区「所有插件」返回总览，侧栏同步回到「全部插件」。
      fireEvent.click(screen.getByRole('button', { name: '所有插件' }))
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: '插件与能力扩展' })).toBeTruthy()
        expect(
          within(sidebar)
            .getByRole('button', { name: /全部插件/ })
            .getAttribute('aria-current'),
        ).toBe('page')
      })

      // 点击左侧「安装本地插件」按钮触发主区添加插件弹窗。
      fireEvent.click(within(sidebar).getByRole('button', { name: '安装本地插件' }))
      await waitFor(() => {
        expect(screen.getByRole('dialog')).toBeTruthy()
        expect(screen.getByLabelText('插件文件夹')).toBeTruthy()
      })

      act(() => {
        store.setView('conversation', { syncNavigation: true })
      })
      expect(store.getSnapshot().navigationView).toBe('conversation')
    } finally {
      await runtime.dispose()
    }
  })

  it('主区停留在其他视图时点击侧栏添加插件仍会在首次挂载主区后打开安装弹窗，重进时刷新列表并清理旧提示', async () => {
    const listCalls = vi.fn(async () => sampleInstalledPlugins)
    const bridge = createBridge()
    const patchedBridge: DesktopBridge = {
      ...bridge,
      host: {
        ...bridge.host,
        call: async (operation, payload) => {
          if (operation === 'mydshPlugins.list') return listCalls()
          if (operation === 'mydshPlugins.disable') return {}
          return bridge.host.call(operation, payload)
        },
      },
    }
    window.dshDesktop = patchedBridge
    const store = createStore(patchedBridge)
    const runtime = new UiRuntime()
    await runtime.install('mydsh.plugin-manager-ui', pluginManagerUi)
    mockState.store = store

    const modes = runtime.slots.core.winners('modes').map(entry => entry.component) as Parameters<
      WorkspaceStore['configureModes']
    >[0]
    store.configureModes([
      { id: 'conversation', mainIslandId: 'conversation', sessionHome: true, left: () => null },
      ...modes,
    ])
    // 左侧导航停留在插件列表，而主区处于 conversation（PluginManager 尚未挂载）。
    store.setView('plugins', { syncNavigation: true })
    store.setView('conversation', { syncNavigation: false })
    expect(store.getSnapshot().activeView).toBe('conversation')
    expect(store.getSnapshot().navigationView).toBe('plugins')

    const settingsProps: SettingsPageProps = {
      state: {
        loading: false,
        saving: null,
        document: null,
        modelCatalog: null,
        modelProviders: [],
        credentials: {},
        presetRoster: null,
        error: null,
      },
      load: vi.fn(async () => undefined),
      mutate: vi.fn(async () => true),
      setCredential: vi.fn(async () => true),
      unsetCredential: vi.fn(async () => true),
      openDocument: vi.fn(async () => undefined),
      setState: vi.fn(),
    }

    function Harness() {
      const activeView = useSyncExternalStore(
        store.subscribe,
        () => store.getSnapshot().activeView,
        () => store.getSnapshot().activeView,
      )
      return (
        <ConfigProvider theme={{ token: { motion: false } }}>
          <UiRuntimeContext.Provider value={runtime}>
            <PluginWorkspaceProvider>
              <PluginSidebar />
              {activeView === 'plugins' && <PluginManager {...settingsProps} standalone />}
            </PluginWorkspaceProvider>
          </UiRuntimeContext.Provider>
        </ConfigProvider>
      )
    }

    try {
      render(<Harness />)
      expect(screen.queryByRole('dialog')).toBeNull()

      const sidebar = screen.getByRole('navigation', { name: '插件列表' })
      fireEvent.click(within(sidebar).getByRole('button', { name: '安装本地插件' }))

      await waitFor(() => {
        expect(store.getSnapshot().activeView).toBe('plugins')
        expect(screen.getByRole('dialog')).toBeTruthy()
        expect(screen.getByLabelText('插件文件夹')).toBeTruthy()
      })

      // 离开并重新进入插件页后不应重复弹出已消费的安装弹窗，且应自动刷新插件列表。
      const loadsBeforeReenter = listCalls.mock.calls.length
      act(() => {
        store.setView('conversation', { syncNavigation: false })
      })
      act(() => {
        store.setView('plugins', { syncNavigation: false })
      })
      await waitFor(() => {
        expect(listCalls.mock.calls.length).toBeGreaterThan(loadsBeforeReenter)
      })
      expect(screen.queryByRole('dialog')).toBeNull()
    } finally {
      await runtime.dispose()
    }
  })
})
