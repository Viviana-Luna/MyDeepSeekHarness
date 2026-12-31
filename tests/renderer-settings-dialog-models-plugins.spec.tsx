// @vitest-environment jsdom
/**
 * 设置中心模型提供商、插件管理与 ChatGPT 订阅页单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖 Host 配置热更新不覆写未保存表单字段、自定义提供商校验与密钥分存、内置提供商模型发现、
 * 插件安装/筛选/停用失败保留/卸载确认流程，以及 ChatGPT 订阅多状态视图。
 * 每次用例结束后通过 `teardownSettingsDomEnvironment` 释放环境资源。
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Provider } from '@umijs/max'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppearanceSystem } from '../src/renderer/src/features/appearance/appearance-system.tsx'
import { ChatGPTSettings } from '../src/renderer/src/features/settings/ChatGPTSettings.tsx'
import useWorkspaceModel from '../src/renderer/src/models/workspace.ts'
import type { DesktopBridge } from '../src/renderer/src/platform/contracts.ts'
import type { DesktopHostFrame } from '../src/shared/host-live.ts'
import {
  READY_HOST_STATUS,
  StandalonePluginManagerFixture,
  buildHostSettingsDocument,
  buildSettingsDesktopBridge,
  buildSettingsNamespace,
  createStandardSettingsHostCall,
  mountAndOpenSettingsDialog,
  setupSettingsDomEnvironment,
  teardownSettingsDomEnvironment,
} from './renderer-settings-dialog-fixtures.tsx'

beforeEach(setupSettingsDomEnvironment)
afterEach(teardownSettingsDomEnvironment)

describe('设置中心模型提供商、插件管理与订阅页', () => {
  it('收到 Host settings-updated 事件刷新配置时保留插件表单中未保存的输入值', async () => {
    const baseCall = createStandardSettingsHostCall(true)
    let onHostFrame: ((frame: DesktopHostFrame) => void) | undefined
    let timeoutMs = 30_000

    const hostCall = vi.fn<DesktopBridge['host']['call']>(async (operation, payload) => {
      if (operation === 'describeSettings') {
        const doc = buildHostSettingsDocument(true)
        return {
          ...doc,
          namespaces: doc.namespaces.map(ns =>
            ns.ns === 'shell'
              ? Object.assign({}, ns, {
                  revision: timeoutMs,
                  value: { timeoutMs, maxOutputBytes: 1_000_000 },
                })
              : ns,
          ),
        }
      }
      return baseCall(operation, payload)
    })

    const bridge = buildSettingsDesktopBridge(READY_HOST_STATUS, hostCall)
    bridge.host.onHostFrame = listener => {
      onHostFrame = listener
      return () => {
        onHostFrame = undefined
      }
    }
    window.dshDesktop = bridge

    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <AppearanceSystem>
          <StandalonePluginManagerFixture />
        </AppearanceSystem>
      </Provider>,
    )

    fireEvent.click(await screen.findByRole('button', { name: '配置 终端' }))
    const timeoutInput = await screen.findByRole<HTMLInputElement>('spinbutton', {
      name: /命令超时/u,
    })
    fireEvent.change(timeoutInput, { target: { value: '45000' } })

    const readsBeforeUpdate = hostCall.mock.calls.filter(([op]) => op === 'describeSettings').length
    timeoutMs = 60_000
    onHostFrame?.({ type: 'host/settings-updated', namespace: 'shell', revision: 2 })

    await waitFor(() => {
      expect(
        hostCall.mock.calls.filter(([op]) => op === 'describeSettings').length,
      ).toBeGreaterThan(readsBeforeUpdate)
    })
    await waitFor(() => {
      expect(timeoutInput.value).toBe('45000')
    })
  })

  it('自定义提供商表单校验必填项、支持预置厂商回退，并分别保存配置与 API 密钥', async () => {
    const piAiNamespace = buildSettingsNamespace(
      'llm-pi-ai',
      { providers: { existing: { api: 'openai-completions' } } },
      {
        schema: { properties: { api: { enum: ['openai-completions', 'openai-responses'] } } },
        user: { providers: { existing: { api: 'openai-completions' } } },
      },
    )
    const fallback = createStandardSettingsHostCall(true)
    const hostCall = vi.fn<DesktopBridge['host']['call']>(async (operation, payload) => {
      if (operation === 'describeSettings') {
        const doc = buildHostSettingsDocument(true)
        return { ...doc, namespaces: [...doc.namespaces, piAiNamespace] }
      }
      if (operation === 'mutateSettings') return { ...piAiNamespace, revision: 2 }
      if (operation === 'setCredential') return undefined
      return fallback(operation, payload)
    })

    await mountAndOpenSettingsDialog(buildSettingsDesktopBridge(READY_HOST_STATUS, hostCall))
    fireEvent.click(screen.getByRole('menuitem', { name: '模型' }))

    expect(await screen.findByRole('heading', { level: 3, name: '提供商' })).toBeTruthy()
    expect(screen.queryByText('模型服务')).toBeNull()
    const deepseekEmblem = document.querySelector<HTMLElement>(
      '.models-provider-emblem[data-brand="deepseek"]',
    )
    expect(deepseekEmblem?.dataset.brandMode).toBe('color')
    expect(deepseekEmblem?.querySelector('img.models-provider-emblem__img')).toBeTruthy()

    fireEvent.click(await screen.findByRole('button', { name: '添加提供商' }))
    const dialog = screen.getByRole('dialog', { name: '设置' })
    const vendorGrid = await within(dialog).findByRole('region', { name: '模型厂商' })
    expect(within(vendorGrid).queryByRole('button', { name: /自定义提供商/u })).toBeNull()
    expect(within(dialog).getByRole('button', { name: '添加自定义提供商' })).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: /BaiLing/u }))
    expect((await within(dialog).findByLabelText<HTMLInputElement>('提供商 ID')).value).toBe(
      'bai-ling',
    )
    expect(within(dialog).getByLabelText<HTMLInputElement>('API 地址').value).toBe(
      'https://api.ant-ling.com/v1',
    )
    fireEvent.click(within(dialog).getByRole('button', { name: '更换' }))

    fireEvent.change(within(dialog).getByLabelText('搜索模型厂商'), {
      target: { value: 'no-such-vendor' },
    })
    expect(within(dialog).getByText('未找到匹配的模型厂商')).toBeTruthy()

    fireEvent.click(await within(dialog).findByRole('button', { name: '添加自定义提供商' }))
    fireEvent.click(await within(dialog).findByRole('button', { name: '创建提供商' }))
    expect(await within(dialog).findByText(/提供商 ID 必须/u)).toBeTruthy()
    expect(hostCall.mock.calls.some(([op]) => op === 'mutateSettings')).toBe(false)

    fireEvent.change(within(dialog).getByLabelText('提供商 ID'), {
      target: { value: 'my-gateway' },
    })
    fireEvent.change(within(dialog).getByLabelText('提供商显示名称'), {
      target: { value: '我的提供商' },
    })
    fireEvent.change(within(dialog).getByLabelText('API 地址'), {
      target: { value: 'https://example.invalid/v1' },
    })
    fireEvent.change(within(dialog).getByLabelText('自定义提供商 API 密钥'), {
      target: { value: 'test-only-key' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: '添加模型' }))
    fireEvent.change(within(dialog).getByLabelText('第 1 个模型 ID'), {
      target: { value: 'my-model' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: '创建提供商' }))

    await waitFor(() => {
      expect(hostCall).toHaveBeenCalledWith('mutateSettings', {
        ns: 'llm-pi-ai',
        expectedRevision: 1,
        ops: [
          {
            op: 'set',
            path: ['providers', 'my-gateway'],
            value: {
              displayName: '我的提供商',
              baseURL: 'https://example.invalid/v1',
              api: 'openai-completions',
              apiKeyEnv: 'MY_GATEWAY_API_KEY',
              models: [{ id: 'my-model' }],
            },
          },
        ],
      })
    })
    await waitFor(() => {
      expect(hostCall).toHaveBeenCalledWith('setCredential', {
        ref: 'MY_GATEWAY_API_KEY',
        value: 'test-only-key',
      })
    })
  })

  it('内置提供商展示官方彩色标志，拉取远端模型列表时不附带误判协议参数', async () => {
    const piAiNamespace = buildSettingsNamespace(
      'llm-pi-ai',
      { providers: { google: { apiKeyEnv: 'GOOGLE_API_KEY' } } },
      {
        schema: {
          properties: {
            api: { enum: ['openai-completions', 'openai-responses', 'google-generative-ai'] },
          },
        },
        user: { providers: { google: { apiKeyEnv: 'GOOGLE_API_KEY' } } },
      },
    )
    const fallback = createStandardSettingsHostCall(true)
    const hostCall = vi.fn<DesktopBridge['host']['call']>(async (operation, payload) => {
      if (operation === 'describeSettings') {
        const doc = buildHostSettingsDocument(true)
        return { ...doc, namespaces: [...doc.namespaces, piAiNamespace] }
      }
      if (operation === 'listModelProviders') {
        return {
          providers: [
            {
              provider: 'google',
              displayName: 'google',
              settingsNs: 'llm-pi-ai',
              settingsPath: ['providers', 'google'],
              active: true,
              declared: false,
            },
          ],
        }
      }
      if (operation === 'discoverProviderModels') {
        return {
          models: [
            {
              id: 'gemini-4-neon',
              name: 'Gemini 4 Neon',
              contextWindow: 1_048_576,
              maxTokens: 65_536,
              inputModalities: ['text', 'image'],
            },
          ],
        }
      }
      return fallback(operation, payload)
    })

    await mountAndOpenSettingsDialog(buildSettingsDesktopBridge(READY_HOST_STATUS, hostCall))
    fireEvent.click(screen.getByRole('menuitem', { name: '模型' }))

    const googleButton = await screen.findByRole('button', { name: '编辑 google' })
    const googleEmblem = googleButton.querySelector<HTMLElement>(
      '.models-provider-emblem[data-brand="google"]',
    )
    expect(googleEmblem?.dataset.brandMode).toBe('color')
    expect(googleEmblem?.querySelector('img.models-provider-emblem__img')).toBeTruthy()

    fireEvent.click(googleButton)
    expect(await screen.findByRole('button', { name: '返回提供商' })).toBeTruthy()
    expect(screen.getByRole('region', { name: '模型' })).toBeTruthy()

    fireEvent.click(await screen.findByRole('button', { name: '获取模型列表' }))
    expect(await screen.findByText('选择要添加的模型（1）')).toBeTruthy()
    expect(screen.getByText('Gemini 4 Neon')).toBeTruthy()
    expect(hostCall).toHaveBeenCalledWith('discoverProviderModels', {
      settingsNs: 'llm-pi-ai',
      provider: 'google',
    })
  })

  it('插件管理页覆盖安装错误保留路径、分类筛选、停用失败回滚开关以及卸载二次确认与重启待生效状态', async () => {
    let installed = false
    let pendingUninstall = false
    const fallback = createStandardSettingsHostCall(true)

    const hostCall = vi.fn<DesktopBridge['host']['call']>(async (operation, payload) => {
      if (operation === 'mydshPlugins.list') {
        if (!installed) return []
        return [
          {
            id: 'sample',
            name: '测试扩展',
            version: '1.0.0',
            source: 'user',
            enabled: true,
            status: pendingUninstall ? 'pending' : 'active',
            ...(pendingUninstall ? { pending: { action: 'uninstall' } } : {}),
          },
        ]
      }
      if (operation === 'mydshPlugins.chooseDirectory') return 'C:/plugins/sample'
      if (operation === 'mydshPlugins.install') {
        if ((payload as { path: string }).path === 'bad') throw new Error('未找到插件清单')
        installed = true
        return {}
      }
      if (operation === 'mydshPlugins.disable') throw new Error('请先停用依赖此插件的扩展')
      if (operation === 'mydshPlugins.uninstall') {
        pendingUninstall = true
        return {}
      }
      return fallback(operation, payload)
    })

    const bridge = buildSettingsDesktopBridge(READY_HOST_STATUS, hostCall)
    bridge.remote.call = vi.fn(async endpoint => {
      if (endpoint === 'chatgpt/status') {
        return {
          connected: false,
          registered: false,
          planEnabled: false,
          connecting: false,
          needsPlanNotice: false,
          account: null,
          authorizationUrl: null,
          message: null,
          models: [],
        }
      }
      throw new Error(`测试未声明扩展 Remote：${endpoint}`)
    })
    window.dshDesktop = bridge

    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <AppearanceSystem>
          <StandalonePluginManagerFixture />
        </AppearanceSystem>
      </Provider>,
    )

    fireEvent.click(await screen.findByRole('button', { name: '添加插件' }))
    fireEvent.change(screen.getByLabelText('插件文件夹'), { target: { value: 'bad' } })
    fireEvent.click(screen.getByRole('button', { name: '安装并启用' }))
    expect(await screen.findByText('未找到插件清单')).toBeTruthy()
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: '插件文件夹' }).value).toBe('bad')

    fireEvent.click(screen.getByRole('button', { name: '选择插件文件夹' }))
    await waitFor(() => {
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: '插件文件夹' }).value).toBe(
        'C:/plugins/sample',
      )
    })
    fireEvent.click(screen.getByRole('button', { name: '安装并启用' }))
    await screen.findByRole('switch', { name: '启用 测试扩展' })

    fireEvent.click(screen.getByRole('radio', { name: '内置 (6)' }))
    expect(screen.queryByRole('switch', { name: '启用 测试扩展' })).toBeNull()
    expect(screen.getByRole('button', { name: '配置 ChatGPT 订阅' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '配置 ACP 外部代理' })).toBeTruthy()
    expect(screen.getByRole('switch', { name: '启用 ACP 外部代理' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '配置 ChatGPT 订阅' }))
    expect(await screen.findByText('尚未连接 ChatGPT 订阅')).toBeTruthy()
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1)
    expect(screen.getByRole('heading', { level: 2, name: 'ChatGPT 订阅' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '所有插件' }))
    expect(await screen.findByRole('button', { name: '配置 ChatGPT 订阅' })).toBeTruthy()

    fireEvent.click(screen.getByRole('radio', { name: '用户扩展 (1)' }))
    expect(screen.queryByRole('button', { name: '配置 终端' })).toBeNull()
    expect(screen.queryByRole('button', { name: '配置 ChatGPT 订阅' })).toBeNull()
    expect(screen.getByRole('switch', { name: '启用 测试扩展' })).toBeTruthy()

    fireEvent.click(screen.getByRole('radio', { name: '全部 (7)' }))
    const enableToggle = screen.getByRole('switch', { name: '启用 测试扩展' })
    fireEvent.click(enableToggle)
    expect(await screen.findByText('请先停用依赖此插件的扩展')).toBeTruthy()
    await waitFor(() => {
      expect(enableToggle.getAttribute('aria-checked')).toBe('true')
    })

    fireEvent.click(screen.getByRole('button', { name: '查看 测试扩展' }))
    fireEvent.click(screen.getByRole('button', { name: '卸载插件' }))
    const cancelModal = (await screen.findByText('卸载 测试扩展')).closest(
      '[role="dialog"]',
    ) as HTMLElement
    fireEvent.click(within(cancelModal).getByRole('button', { name: /取\s*消/u }))
    expect(hostCall.mock.calls.some(([op]) => op === 'mydshPlugins.uninstall')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: '卸载插件' }))
    const confirmModal = (await screen.findByText('卸载 测试扩展')).closest(
      '[role="dialog"]',
    ) as HTMLElement
    fireEvent.click(within(confirmModal).getByRole('button', { name: /卸\s*载/u }))
    expect(await screen.findByText('重启后卸载')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('switch', { name: '启用 测试扩展' }).disabled).toBe(
      true,
    )
  })

  it('ChatGPT 订阅页完整呈现未连接、授权等待中以及已连接模型目录和告警文案', async () => {
    let statusPayload: Record<string, unknown> = {
      connected: false,
      registered: false,
      planEnabled: false,
      connecting: false,
      needsPlanNotice: false,
      account: null,
      authorizationUrl: null,
      message: null,
      models: [],
    }
    const bridge = buildSettingsDesktopBridge(
      READY_HOST_STATUS,
      createStandardSettingsHostCall(true),
    )
    bridge.remote.call = vi.fn(async endpoint => {
      if (endpoint === 'chatgpt/connect') {
        statusPayload = {
          connected: false,
          registered: true,
          planEnabled: false,
          connecting: true,
          needsPlanNotice: false,
          account: null,
          authorizationUrl: 'https://auth.openai.com/api/accounts/authorize?client_id=test',
          message: null,
          models: [],
        }
      }
      return statusPayload
    })
    window.dshDesktop = bridge

    const view = render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <AppearanceSystem>
          <ChatGPTSettings />
        </AppearanceSystem>
      </Provider>,
    )

    expect(await screen.findByText('尚未连接 ChatGPT 订阅')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'OpenAI 隐私政策' })).toBeTruthy()
    expect(screen.getByRole('link', { name: '管理 ChatGPT 用量与 MyDSH 访问权限' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '继续使用 ChatGPT' }))
    expect(await screen.findByText('在浏览器中完成授权')).toBeTruthy()
    expect(screen.getByRole('link', { name: '打开 ChatGPT 授权页面' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '取消授权' })).toBeTruthy()

    statusPayload = {
      connected: true,
      registered: true,
      planEnabled: true,
      connecting: false,
      needsPlanNotice: false,
      account: 'user@example.com',
      authorizationUrl: null,
      message: '令牌同步告警',
      models: [
        {
          id: 'gpt-5-codex',
          name: 'GPT-5 Codex',
          contextWindow: 192000,
          reasoningEfforts: ['low', 'medium', 'high'],
        },
      ],
    }
    view.unmount()

    render(
      <Provider models={{ workspace: useWorkspaceModel }}>
        <AppearanceSystem>
          <ChatGPTSettings />
        </AppearanceSystem>
      </Provider>,
    )
    expect(await screen.findByText('已连接 · user@example.com')).toBeTruthy()
    expect(screen.getByText('令牌同步告警')).toBeTruthy()
    expect(screen.getByRole('list', { name: 'ChatGPT 可用模型目录' })).toBeTruthy()
    expect(screen.getByText('GPT-5 Codex')).toBeTruthy()
    expect(screen.getByText('上下文 192,000 Token')).toBeTruthy()
    expect(screen.getByText('low / medium / high')).toBeTruthy()
    expect(screen.getByRole('button', { name: '刷新模型目录' })).toBeTruthy()
  })
})
