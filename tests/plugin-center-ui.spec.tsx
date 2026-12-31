/**
 * 插件管理中心三分区前端交互测试：验证侧栏与主区「插件 / Skills / MCP 服务」切换、
 * Skills 全宽列表、点击「查看详情」进入独立文档详情页（渲染预览与原始源码切换）与启停开关、
 * MCP 工具列表及 `mcpServers` JSON 一键导入剥离敏感字段。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
import { UiRuntimeContext } from '../src/renderer/src/plugins/react.tsx'
import { UiRuntime, type SettingsPageProps } from '../src/renderer/src/plugins/registry.ts'
import type { ManagedSkillListResult, McpServerViewItem } from '../src/shared/skills-mcp.ts'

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

describe('插件管理中心三分区前端交互', () => {
  it('支持三分区切换（插件 / Skills / MCP 服务），并在 Skills 与 MCP 视图完成启停、预览与 JSON 导入', async () => {
    const skillToggleCalls: unknown[] = []
    const mcpSaveCalls: unknown[] = []
    const skillsData: ManagedSkillListResult = {
      disabledNames: [],
      skills: [
        {
          key: 'bundled:mydsh-capabilities:/mock/SKILL.md',
          name: 'mydsh-capabilities',
          description: '内置工作台二级能力',
          source: 'bundled',
          sourceLabel: '内置',
          path: '/mock/SKILL.md',
          directory: '/mock',
          enabled: true,
          modelInvocable: true,
          userInvocable: true,
        },
      ],
    }
    const mcpItems: McpServerViewItem[] = [
      {
        config: {
          id: 'mcp-1',
          name: 'context7',
          enabled: true,
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@upstash/context7-mcp'],
          secretEnvKeys: ['CONTEXT7_API_KEY'],
          updatedAt: Date.now(),
        },
        runtime: {
          id: 'mcp-1',
          status: 'connected',
          connected: true,
          tools: [
            {
              name: 'query-docs',
              registeredName: 'mcp__context7__query_docs',
              description: '查询最新库文档',
              inputSchemaJson: '{\n  "type": "object"\n}',
            },
          ],
          resourceCount: 0,
        },
      },
    ]

    const bridge: DesktopBridge = {
      version: 11,
      remote: { call: async () => ({}), cancelCall: async () => {}, follow: () => () => {} },
      setPluginBusyReasons: async () => {},
      getFrontendPlugins: async () => [],
      onFrontendPluginsChanged: () => () => undefined,
      host: {
        status: async () => readyHost,
        call: async (operation, payload) => {
          if (operation === 'mydshPlugins.list') return []
          if (operation === 'mydshSkills.list') return skillsData
          if (operation === 'mydshSkills.read') {
            return { path: '/mock/SKILL.md', directory: '/mock', content: '# MyDSH 技能正文' }
          }
          if (operation === 'mydshSkills.setEnabled') {
            skillToggleCalls.push(payload)
            return { disabledNames: ['mydsh-capabilities'] }
          }
          if (operation === 'mydshMcp.list') return mcpItems
          if (operation === 'mydshMcp.save') {
            mcpSaveCalls.push(payload)
            return {
              config: {
                id: 'mcp-new',
                name: (payload as { name: string }).name,
                enabled: true,
                transport: 'stdio',
                command: 'npx',
                args: ['-y', 'demo-mcp'],
                secretEnvKeys: ['API_TOKEN'],
                updatedAt: Date.now(),
              },
              runtime: {
                id: 'mcp-new',
                status: 'connected',
                connected: true,
                tools: [],
                resourceCount: 0,
              },
            }
          }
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

    window.dshDesktop = bridge
    const storage = new Map<string, string>()
    const store = new WorkspaceStore(bridge, {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => {
        storage.set(k, v)
      },
    })
    store.configureModes([
      { id: 'conversation', mainIslandId: 'conversation', sessionHome: true, left: () => null },
      {
        id: 'plugins',
        mainIslandId: 'plugins',
        collapsePanelsOnEnter: 'right',
        left: PluginSidebar,
      },
    ])
    store.setView('plugins', { syncNavigation: true })
    mockState.store = store

    const uiRuntime = new UiRuntime()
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
          <UiRuntimeContext.Provider value={uiRuntime}>
            <PluginWorkspaceProvider>
              <PluginSidebar />
              <PluginManager {...settingsProps} standalone />
            </PluginWorkspaceProvider>
          </UiRuntimeContext.Provider>
        </ConfigProvider>,
      )

      const sidebar = screen.getByRole('navigation', { name: '插件列表' })
      // 切至 Skills 分区，默认显示全宽列表；点击「查看详情」进入独立文档详情页，支持渲染预览与原始源码切换。
      fireEvent.click(within(sidebar).getByRole('radio', { name: 'Skills' }))
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: 'Skills 技能管理' })).toBeTruthy()
        expect(screen.getByText('mydsh-capabilities')).toBeTruthy()
      })
      expect(screen.queryByText('MyDSH 技能正文')).toBeNull()
      fireEvent.click(screen.getByRole('switch', { name: '启用 Skill mydsh-capabilities' }))
      await waitFor(() => {
        expect(skillToggleCalls).toEqual([{ name: 'mydsh-capabilities', enabled: false }])
      })
      fireEvent.click(screen.getByRole('button', { name: '查看详情' }))
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: 'MyDSH 技能正文' })).toBeTruthy()
      })
      fireEvent.click(screen.getByRole('radio', { name: '原始文档' }))
      await waitFor(() => {
        expect(screen.getByText('# MyDSH 技能正文')).toBeTruthy()
      })
      fireEvent.click(screen.getByRole('button', { name: '返回 Skills 列表' }))
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: 'Skills 技能管理' })).toBeTruthy()
      })

      // 切至 MCP 服务分区，校验已发现工具展示与 JSON 一键导入。
      fireEvent.click(within(sidebar).getByRole('radio', { name: 'MCP 服务' }))
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: 'MCP 服务管理' })).toBeTruthy()
        expect(screen.getByText('context7')).toBeTruthy()
        expect(screen.getByText(/1 项密钥托管于 credentials.yaml/)).toBeTruthy()
      })

      fireEvent.click(screen.getByRole('button', { name: 'JSON 导入' }))
      const textarea = await screen.findByLabelText('粘贴主流客户端 mcpServers JSON 片段')
      fireEvent.change(textarea, {
        target: {
          value: JSON.stringify({
            mcpServers: {
              importedServer: {
                command: 'npx',
                args: ['-y', 'demo-mcp'],
                env: { API_TOKEN: 'secret-value' },
              },
            },
          }),
        },
      })
      fireEvent.click(screen.getByRole('button', { name: '解析并导入' }))
      await waitFor(() => {
        expect(mcpSaveCalls).toHaveLength(1)
        expect(mcpSaveCalls[0]).toMatchObject({
          name: 'importedServer',
          secretEnv: { API_TOKEN: 'secret-value' },
        })
      })
    } finally {
      await uiRuntime.dispose()
    }
  })
})
