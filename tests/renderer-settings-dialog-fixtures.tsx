/**
 * 设置中心测试共用夹具与挂载辅助（供 Vitest jsdom 用例复用）：
 * 提供默认桌面设置、Host 设置命名空间/文档/调用处理器、DesktopBridge 工厂、
 * Popover/Observer 浏览器环境初始化，以及 `SettingsDialog` 与 `PluginManager` 测试挂载壳。
 * 每次用例结束后需调用 `teardownSettingsDomEnvironment` 清理样式节点与全局替身。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Provider } from '@umijs/max'
import { expect, vi } from 'vitest'
import { AppearanceSystem } from '../src/renderer/src/features/appearance/appearance-system.tsx'
import { PluginManager } from '../src/renderer/src/features/plugins/PluginManager.tsx'
import { SettingsDialog } from '../src/renderer/src/features/settings/SettingsDialog.tsx'
import { useSettingsCenter } from '../src/renderer/src/features/settings/useSettingsCenter.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../src/renderer/src/hooks/useWorkspace.ts'
import useWorkspaceModel from '../src/renderer/src/models/workspace.ts'
import type {
  DesktopBridge,
  DesktopSettings,
  HostStatus,
} from '../src/renderer/src/platform/contracts.ts'

/** 测试默认桌面外观与交互设置基线。 */
export const BASE_DESKTOP_SETTINGS: DesktopSettings = {
  version: 7,
  revision: 0,
  colorScheme: 'system',
  canvasColorScheme: 'follow-interface',
  fontFamily: 'system',
  fontSize: 12,
  editorFontSize: 13,
  editorLineHeight: 'standard',
  editorLigatures: false,
  closeBehavior: 'ask',
  shortcuts: {},
  islandGap: 8,
  accentColor: '#4d6bfe',
  canvasTransparency: 0.32,
  contentScrimOpacity: 0.82,
  backgrounds: { canvas: null, sidebar: null, content: null },
}

/** 已就绪的测试 Host 状态。 */
export const READY_HOST_STATUS: HostStatus = {
  kind: 'ready',
  ownership: 'external',
  identity: { reportedVersion: '测试版本' },
}

/** 不可用的测试 Host 状态。 */
export const UNAVAILABLE_HOST_STATUS: HostStatus = {
  kind: 'unavailable',
  message: '测试 Host 未启动',
}

/** 构造单个设置中心命名空间快照。 */
export function buildSettingsNamespace(
  ns: string,
  value: Record<string, unknown>,
  options: {
    readonly schema?: unknown
    readonly user?: Record<string, unknown>
    readonly secrets?: ReadonlyArray<{ readonly path: readonly string[]; readonly set: boolean }>
  } = {},
) {
  return {
    ns,
    schema: options.schema ?? {},
    value,
    base: value,
    user: options.user ?? {},
    applies: 'live',
    secrets: options.secrets ?? [],
    revision: 1,
  }
}

/** 构造包含默认模型、权限、语言、对话、DeepSeek 与 Shell 命名空间的 Host 设置文档。 */
export function buildHostSettingsDocument(writable: boolean) {
  return {
    writable,
    hasDocument: true,
    namespaces: [
      buildSettingsNamespace('agent-default-model', {
        provider: 'deepseek',
        model: 'deepseek-chat',
      }),
      buildSettingsNamespace('agent-presets', { default: 'standard' }),
      buildSettingsNamespace(
        'permission',
        { defaultPreset: 'workspace-write' },
        {
          schema: {
            properties: {
              defaultPreset: { enum: ['workspace-write', 'danger-full-access'] },
            },
          },
        },
      ),
      buildSettingsNamespace('locale', { preference: 'zh' }),
      buildSettingsNamespace('ui-conversation', { busyEnter: 'queue' }),
      buildSettingsNamespace('llm-deepseek', {
        profiles: {
          default: {
            baseURL: 'https://api.deepseek.com',
            api: 'openai-completions',
            apiKeyEnv: 'DEEPSEEK_API_KEY',
          },
        },
      }),
      buildSettingsNamespace('shell', { timeoutMs: 30_000, maxOutputBytes: 1_000_000 }),
    ],
  }
}

/** 创建覆盖设置中心常规只读查询的默认 `host.call` 实现。 */
export function createStandardSettingsHostCall(writable: boolean): DesktopBridge['host']['call'] {
  return async operation => {
    if (operation === 'listSessions') return { items: [] }
    if (operation === 'describeSettings') return buildHostSettingsDocument(writable)
    if (operation === 'listHostModels') {
      return {
        groups: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
          },
        ],
        failures: [],
      }
    }
    if (operation === 'listModelProviders') {
      return {
        providers: [
          {
            provider: 'deepseek',
            displayName: 'DeepSeek API',
            settingsNs: 'llm-deepseek',
            settingsPath: ['profiles', 'default'],
            active: true,
            declared: true,
          },
        ],
      }
    }
    if (operation === 'describeCredentials') {
      return {
        credentials: {
          DEEPSEEK_API_KEY: { configured: true, source: 'file', writable: true },
        },
      }
    }
    if (operation === 'listAgentPresets') {
      return {
        presets: [
          {
            id: 'standard',
            name: '标准模式',
            description: '适合日常开发任务',
            trust: 'system',
            isDefault: true,
          },
        ],
        authorable: true,
        hasDocument: true,
      }
    }
    if (operation === 'mydshPlugins.list') {
      return [
        {
          id: 'web-search',
          name: '联网搜索',
          version: '1.0.0',
          apiVersion: 1,
          source: 'user',
          enabled: true,
          status: 'active',
          directory: '/mydsh/plugins/web-search/1.0.0',
        },
      ]
    }
    throw new Error(`测试未处理 Host 操作：${operation}`)
  }
}

const noopUnsubscribe = () => () => undefined

/** 构造可供设置中心与插件管理页挂载的 `DesktopBridge` 测试替身。 */
export function buildSettingsDesktopBridge(
  status: HostStatus,
  hostCall: DesktopBridge['host']['call'] = async operation => {
    if (operation === 'listSessions') return { items: [] }
    throw new Error(`测试未处理 Host 操作：${operation}`)
  },
): DesktopBridge {
  let currentSettings = BASE_DESKTOP_SETTINGS
  return {
    version: 11,
    remote: {
      call: async () => {
        throw new Error('测试未声明扩展 Remote')
      },
      cancelCall: async () => {},
      follow: () => () => {},
    },
    setPluginBusyReasons: async () => {},
    getFrontendPlugins: async () => [],
    onFrontendPluginsChanged: noopUnsubscribe,
    host: {
      status: async () => status,
      call: hostCall,
      onStatusChanged: noopUnsubscribe,
      onSessionFrame: noopUnsubscribe,
      onHostFrame: noopUnsubscribe,
    },
    settings: {
      read: async () => currentSettings,
      update: async patch => {
        currentSettings = { ...currentSettings, ...patch, revision: currentSettings.revision + 1 }
        return currentSettings
      },
      setShortcutCapture: vi.fn(async () => undefined),
      chooseBackground: async () => null,
      applyBackground: async () => currentSettings,
      cancelBackground: async () => undefined,
      clearBackground: async () => currentSettings,
      onChanged: noopUnsubscribe,
      onOpenRequested: noopUnsubscribe,
    },
  }
}

/** 独立渲染 `PluginManager` 的测试包装组件，绑定实时 `useSettingsCenter` 状态。 */
export function StandalonePluginManagerFixture() {
  const settings = useSettingsCenter(true)
  return <PluginManager {...settings} standalone />
}

function SettingsDialogHost() {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  return (
    <>
      <output data-testid="desktop-ready">
        {snapshot.initialized ? (snapshot.hostStatus?.kind ?? 'unknown') : 'initializing'}
      </output>
      <button type="button" onClick={() => store.openSettings()}>
        打开设置测试
      </button>
      <SettingsDialog />
    </>
  )
}

/** 挂载工作区 Provider 与外观系统，点击按钮打开设置中心弹窗并返回触发按钮元素。 */
export async function mountAndOpenSettingsDialog(
  bridge: DesktopBridge,
): Promise<HTMLButtonElement> {
  window.dshDesktop = bridge
  render(
    <Provider models={{ workspace: useWorkspaceModel }}>
      <AppearanceSystem>
        <SettingsDialogHost />
      </AppearanceSystem>
    </Provider>,
  )
  await waitFor(() => {
    expect(screen.getByTestId('desktop-ready').textContent).not.toBe('initializing')
  })
  const trigger = screen.getByRole<HTMLButtonElement>('button', { name: '打开设置测试' })
  trigger.focus()
  fireEvent.click(trigger)
  await screen.findByRole('dialog', { name: '设置' })
  return trigger
}

/** 在 jsdom 中安装 Popover 展开样式、ResizeObserver、getComputedStyle 与减少动态媒体查询替身。 */
export function setupSettingsDomEnvironment() {
  window.localStorage.clear()
  // jsdom 未实现原生 Popover Top Layer，注入强制显示样式以便 role="listbox" 可见。
  const popoverStyle = document.createElement('style')
  popoverStyle.dataset.testPopover = 'true'
  popoverStyle.textContent = '[popover][data-open]{display:block!important;}'
  document.head.appendChild(popoverStyle)

  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  const nativeGetComputedStyle = window.getComputedStyle.bind(window)
  vi.spyOn(window, 'getComputedStyle').mockImplementation(element =>
    nativeGetComputedStyle(element),
  )
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-reduced-motion: reduce)',
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  }))
}

/** 卸载测试 DOM、移除注入的 Popover 样式与 `window.dshDesktop`，并还原全部全局桩。 */
export function teardownSettingsDomEnvironment() {
  cleanup()
  document.head.querySelector('style[data-test-popover="true"]')?.remove()
  delete window.dshDesktop
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
}
