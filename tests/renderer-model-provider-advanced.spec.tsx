// @vitest-environment jsdom
/**
 * 模型提供商高级配置（自定义请求头、pi-ai 额外选项、双向配置 JSON）与 API Key 显隐/复制测试。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ModelProviderEditor } from '../src/renderer/src/features/settings/ModelProviderEditor.tsx'
import {
  compileHeaderRows,
  formatProviderProfileJson,
  parseAndValidateProviderProfileJson,
  parseExtraOptionInput,
  serializeProviderProfileJson,
} from '../src/renderer/src/features/settings/provider-advanced-config.ts'
import type {
  CredentialState,
  HostModelProvider,
  HostSettingsNamespace,
} from '../src/renderer/src/features/settings/settings-model.ts'

const storeMock = vi.hoisted(() => ({
  callHost: vi.fn(),
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => storeMock,
}))

const PROVIDER: HostModelProvider = {
  provider: 'acme-gateway',
  displayName: 'Acme Gateway',
  settingsNs: 'llm-pi-ai',
  settingsPath: ['providers', 'acme-gateway'],
  active: true,
  declared: true,
}

const NAMESPACE: HostSettingsNamespace = {
  ns: 'llm-pi-ai',
  schema: {
    properties: {
      api: {
        enum: [
          'openai-completions',
          'openai-responses',
          'anthropic-messages',
          'google-generative-ai',
        ],
      },
    },
  },
  value: {
    providers: {
      'acme-gateway': {
        displayName: 'Acme Gateway',
        api: 'openai-completions',
        baseURL: 'https://gateway.acme.test/v1',
        apiKeyEnv: 'ACME_GATEWAY_API_KEY',
        models: [{ id: 'acme-pro', name: 'Acme Pro' }],
      },
    },
  },
  user: {
    providers: {
      'acme-gateway': {
        displayName: 'Acme Gateway',
        api: 'openai-completions',
        baseURL: 'https://gateway.acme.test/v1',
        apiKeyEnv: 'ACME_GATEWAY_API_KEY',
        models: [{ id: 'acme-pro', name: 'Acme Pro' }],
      },
    },
  },
  applies: 'live',
  secrets: [],
  revision: 3,
}

const CREDENTIALS: Record<string, CredentialState> = {
  ACME_GATEWAY_API_KEY: { configured: true, source: 'file', writable: true },
}

beforeEach(() => {
  window.localStorage.clear()
  storeMock.callHost.mockReset()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('pi-ai 提供商高级配置纯函数校验', () => {
  it('校验请求头、额外选项按类型自动解析与配置 JSON 严格 schema 门禁', () => {
    expect(
      compileHeaderRows([
        { id: '1', key: 'X-Tenant', value: 'alpha' },
        { id: '2', key: '', value: '' },
      ]),
    ).toEqual({ headers: { 'X-Tenant': 'alpha' }, error: null })
    expect(
      compileHeaderRows([
        { id: '1', key: 'X-Tenant', value: 'a' },
        { id: '2', key: 'x-tenant', value: 'b' },
      ]).error,
    ).toContain('重复')

    expect(parseExtraOptionInput('timeoutMs', '45000')).toEqual({ value: 45_000, error: null })
    expect(parseExtraOptionInput('timeoutMs', '-1').error).toContain('非负整数')
    expect(parseExtraOptionInput('cacheRetention', 'long')).toEqual({ value: 'long', error: null })
    expect(
      parseExtraOptionInput('compat', '{"supportsDeveloperRole": false, "thinkingFormat": "zai"}'),
    ).toEqual({
      value: { supportsDeveloperRole: false, thinkingFormat: 'zai' },
      error: null,
    })
    expect(parseExtraOptionInput('compat', '{"unknownSwitch": true}').error).toContain(
      '不受支持的开关字段',
    )
    // retryPolicy 与后端 RetryPolicySchema 对齐：mode 必填，延迟参数嵌套在 backoff 中。
    expect(
      parseExtraOptionInput(
        'retryPolicy',
        '{"mode":"normal","maxRetries":3,"backoff":{"initialDelayMs":500,"maxDelayMs":5000,"jitterRatio":0.2}}',
      ).error,
    ).toBeNull()
    expect(parseExtraOptionInput('retryPolicy', '{"maxRetries":3}').error).toContain('必填项')
    expect(
      parseExtraOptionInput('retryPolicy', '{"mode":"normal","initialDelayMs":500}').error,
    ).toContain('不受支持的字段')
    expect(
      parseExtraOptionInput(
        'retryPolicy',
        '{"mode":"normal","backoff":{"initialDelayMs":9000,"maxDelayMs":1000}}',
      ).error,
    ).toContain('不能大于 maxDelayMs')

    // DeepSeek 提供商显式拒绝 headers 与 protocol。
    expect(
      parseAndValidateProviderProfileJson('{"headers":{"X-A":"1"}}', {
        isDeepSeek: true,
        protocols: [],
      }).error,
    ).toContain('不支持自定义请求头')
    expect(
      parseAndValidateProviderProfileJson('{"protocol":"anthropic"}', {
        isDeepSeek: true,
        protocols: [],
      }).error,
    ).toContain('protocol')

    // 序列化绝不输出明文密钥字段，仅保留 apiKeyEnv。
    const serialized = serializeProviderProfileJson(
      { baseURL: 'https://a.test/v1', apiKey: 'sk-should-drop', apiKeyEnv: 'A_API_KEY' },
      { keyRef: 'A_API_KEY', includeKeyRef: true },
    )
    expect(serialized).toContain('"apiKeyEnv": "A_API_KEY"')
    expect(serialized).not.toContain('sk-should-drop')

    // JSON 校验拒绝明文密钥字段与未知字段。
    expect(
      parseAndValidateProviderProfileJson('{"apiKey":"sk-plain"}', {
        isDeepSeek: false,
        protocols: ['openai-completions'],
      }).error,
    ).toContain('仅保存 apiKeyEnv 凭据引用')
    expect(
      parseAndValidateProviderProfileJson('{"unsupportedField":1}', {
        isDeepSeek: false,
        protocols: ['openai-completions'],
      }).error,
    ).toContain('不支持字段')
    expect(formatProviderProfileJson('{"timeoutMs":1000}').formatted).toBe(
      '{\n  "timeoutMs": 1000\n}',
    )
  })
})

describe('ModelProviderEditor 升级体验：API Key 显隐/复制、请求头、额外选项与配置 JSON', () => {
  it('默认密文展示已保存密钥，点击显示按需读取明文且隐藏即清零，点击复制直接拷贝', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    storeMock.callHost.mockImplementation(async (operation: string) => {
      if (operation === 'readCredentialSecret') {
        return { configured: true, value: 'sk-saved-plaintext-key', source: 'file' }
      }
      return {}
    })

    render(
      <ModelProviderEditor
        provider={PROVIDER}
        namespace={NAMESPACE}
        taken={['acme-gateway']}
        credentials={CREDENTIALS}
        readOnly={false}
        removable
        inheritedModels={[]}
        onClose={vi.fn()}
        onRequestRemove={vi.fn()}
        reload={vi.fn().mockResolvedValue(undefined)}
        setCredential={vi.fn().mockResolvedValue(true)}
        unsetCredential={vi.fn().mockResolvedValue(true)}
      />,
    )

    const keyInput = screen.getByLabelText<HTMLInputElement>('Acme Gateway API 密钥')
    expect(keyInput.type).toBe('password')
    expect(keyInput.value).toBe('')
    expect(storeMock.callHost).not.toHaveBeenCalled()

    // 密文态直接点击「复制」：按需读取并写入剪贴板，但输入框保持密文不泄露到 DOM。
    fireEvent.click(screen.getByRole('button', { name: '复制密钥' }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('sk-saved-plaintext-key')
    })
    expect(storeMock.callHost).toHaveBeenCalledWith('readCredentialSecret', {
      ref: 'ACME_GATEWAY_API_KEY',
    })
    expect(keyInput.type).toBe('password')
    expect(keyInput.value).toBe('')
    expect(screen.getByText('已复制')).toBeTruthy()

    // 点击「显示」：切换为明文展示；点击「隐藏」：立刻恢复 password 并清空明文值。
    fireEvent.click(screen.getByRole('button', { name: '显示密钥' }))
    await waitFor(() => {
      expect(keyInput.type).toBe('text')
      expect(keyInput.value).toBe('sk-saved-plaintext-key')
    })
    expect(screen.queryByText('未保存更改')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '隐藏密钥' }))
    expect(keyInput.type).toBe('password')
    expect(keyInput.value).toBe('')
  })

  it('支持自定义请求头随模型发现发送、额外选项类型解析以及配置 JSON 格式化与双向联动', async () => {
    storeMock.callHost.mockImplementation(async (operation: string) => {
      if (operation === 'discoverProviderModels') {
        return { models: [{ id: 'acme-next', name: 'Acme Next' }] }
      }
      if (operation === 'mutateSettings') {
        return { ...NAMESPACE, revision: 4 }
      }
      return {}
    })
    const onClose = vi.fn()
    const reload = vi.fn().mockResolvedValue(undefined)

    render(
      <ModelProviderEditor
        provider={PROVIDER}
        namespace={NAMESPACE}
        taken={['acme-gateway']}
        credentials={CREDENTIALS}
        readOnly={false}
        removable
        inheritedModels={[]}
        onClose={onClose}
        onRequestRemove={vi.fn()}
        reload={reload}
        setCredential={vi.fn().mockResolvedValue(true)}
        unsetCredential={vi.fn().mockResolvedValue(true)}
      />,
    )

    // 1. 添加自定义请求头，并验证点击「获取模型列表」时自动携带当前草稿请求头。
    fireEvent.click(screen.getByRole('button', { name: '添加请求头' }))
    fireEvent.change(screen.getByLabelText('第 1 个请求头名称'), {
      target: { value: 'X-Workspace-Id' },
    })
    fireEvent.change(screen.getByLabelText('第 1 个请求头值'), {
      target: { value: 'ws-42' },
    })
    fireEvent.click(screen.getByRole('button', { name: '获取模型列表' }))
    await waitFor(() => {
      expect(storeMock.callHost).toHaveBeenCalledWith('discoverProviderModels', {
        settingsNs: 'llm-pi-ai',
        provider: 'acme-gateway',
        baseURL: 'https://gateway.acme.test/v1',
        api: 'openai-completions',
        headers: { 'X-Workspace-Id': 'ws-42' },
      })
    })

    // 2. 通过快捷项添加 timeoutMs 与 compat，并切换一个 compat 开关。
    fireEvent.click(screen.getByRole('button', { name: '+ timeoutMs' }))
    fireEvent.change(screen.getByLabelText('额外选项 timeoutMs'), { target: { value: '90000' } })
    fireEvent.click(screen.getByRole('button', { name: '+ compat' }))
    fireEvent.click(screen.getByRole('button', { name: /支持 developer 角色/u }))

    // 3. 展开配置 JSON 编辑器，验证与上方表单实时同步，再通过 JSON 反向修改并一键格式化。
    fireEvent.click(screen.getByRole('button', { name: /配置 JSON/u }))
    const jsonArea = screen.getByLabelText<HTMLTextAreaElement>('提供商配置 JSON')
    expect(jsonArea.value).toContain('"X-Workspace-Id": "ws-42"')
    expect(jsonArea.value).toContain('"timeoutMs": 90000')
    expect(jsonArea.value).toContain('"supportsDeveloperRole": true')
    expect(jsonArea.value).toContain('"apiKeyEnv": "ACME_GATEWAY_API_KEY"')

    // 写入非法明文 apiKey 时报错且阻断保存。
    fireEvent.change(jsonArea, {
      target: { value: '{"baseURL":"https://gateway.acme.test/v1","apiKey":"sk-bad"}' },
    })
    expect(await screen.findByText(/请勿在 JSON 中写入明文字段/u)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }))
    expect(storeMock.callHost).not.toHaveBeenCalledWith('mutateSettings', expect.anything())

    // 写入合法未格式化 JSON -> 一键格式化 -> 验证双向同步回上方表单与保存落盘。
    fireEvent.change(jsonArea, {
      target: {
        value:
          '{"displayName":"Acme Gateway","api":"openai-completions","baseURL":"https://v2.acme.test/v1","apiKeyEnv":"ACME_GATEWAY_API_KEY","headers":{"X-Workspace-Id":"ws-99"},"timeoutMs":120000,"cacheRetention":"long","compat":{"supportsDeveloperRole":false},"models":[{"id":"acme-pro","name":"Acme Pro"}]}',
      },
    })
    fireEvent.click(screen.getByRole('button', { name: '格式化配置 JSON' }))
    expect(jsonArea.value).toContain('\n  "timeoutMs": 120000,')
    expect(screen.getByLabelText<HTMLInputElement>('API 地址').value).toBe(
      'https://v2.acme.test/v1',
    )
    expect(screen.getByLabelText<HTMLInputElement>('第 1 个请求头值').value).toBe('ws-99')

    fireEvent.click(screen.getByRole('button', { name: '保存更改' }))
    await waitFor(() => {
      expect(storeMock.callHost).toHaveBeenCalledWith(
        'mutateSettings',
        expect.objectContaining({
          ns: 'llm-pi-ai',
          expectedRevision: 3,
          ops: expect.arrayContaining([
            {
              op: 'set',
              path: ['providers', 'acme-gateway', 'baseURL'],
              value: 'https://v2.acme.test/v1',
            },
            {
              op: 'set',
              path: ['providers', 'acme-gateway', 'headers'],
              value: { 'X-Workspace-Id': 'ws-99' },
            },
            { op: 'set', path: ['providers', 'acme-gateway', 'timeoutMs'], value: 120_000 },
            { op: 'set', path: ['providers', 'acme-gateway', 'cacheRetention'], value: 'long' },
            {
              op: 'set',
              path: ['providers', 'acme-gateway', 'compat'],
              value: { supportsDeveloperRole: false },
            },
          ]),
        }),
      )
    })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('防止异步读取密钥竞态泄漏、卸载后写剪贴板，并在 JSON 修正后清除过期高级校验错误且不误标脏态', async () => {
    let resolveSecret: ((value: unknown) => void) | undefined
    storeMock.callHost.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveSecret = resolve
        }),
    )
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const { unmount } = render(
      <ModelProviderEditor
        provider={PROVIDER}
        namespace={NAMESPACE}
        credentials={CREDENTIALS}
        taken={[]}
        readOnly={false}
        removable
        inheritedModels={[]}
        onClose={vi.fn()}
        onRequestRemove={vi.fn()}
        reload={vi.fn().mockResolvedValue(undefined)}
        setCredential={vi.fn().mockResolvedValue(true)}
        unsetCredential={vi.fn().mockResolvedValue(true)}
      />,
    )

    // 1. 点击复制发起异步读取，但在返回前卸载组件，不得在卸载后写入剪贴板。
    fireEvent.click(screen.getByRole('button', { name: '复制密钥' }))
    expect(storeMock.callHost).toHaveBeenCalledWith('readCredentialSecret', {
      ref: 'ACME_GATEWAY_API_KEY',
    })
    unmount()
    resolveSecret?.({ configured: true, value: 'sk-should-not-copy', source: 'file' })
    await Promise.resolve()
    expect(writeText).not.toHaveBeenCalled()

    // 2. 通过 JSON 修正请求头和删除非法额外选项后，不应残留旧错误阻塞保存，且格式化未改表单不误标脏态。
    storeMock.callHost.mockResolvedValue({ ...NAMESPACE, revision: 4 })
    const reload = vi.fn().mockResolvedValue(undefined)
    const onClose = vi.fn()
    render(
      <ModelProviderEditor
        provider={PROVIDER}
        namespace={{
          ...NAMESPACE,
          user: {
            providers: {
              'acme-gateway': {
                displayName: 'Acme Gateway',
                api: 'openai-completions',
                baseURL: 'https://gateway.acme.test/v1',
                models: [{ id: 'acme-pro', name: 'Acme Pro' }],
              },
            },
          },
        }}
        credentials={CREDENTIALS}
        taken={[]}
        readOnly={false}
        removable
        inheritedModels={[]}
        onClose={onClose}
        onRequestRemove={vi.fn()}
        reload={reload}
        setCredential={vi.fn().mockResolvedValue(true)}
        unsetCredential={vi.fn().mockResolvedValue(true)}
      />,
    )

    // 先在未修改状态下展开配置 JSON 并点「格式化」，不应误标为“未保存更改”。
    fireEvent.click(screen.getByRole('button', { name: /配置 JSON/u }))
    const saveButton = screen.getByRole<HTMLButtonElement>('button', { name: '保存更改' })
    expect(screen.queryByText('未保存更改')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '格式化配置 JSON' }))
    expect(screen.queryByText('未保存更改')).toBeNull()

    // 制造请求头非法错误与额外选项非法错误，再全部通过配置 JSON 修正/移除，应顺利保存。
    fireEvent.click(screen.getByRole('button', { name: '添加请求头' }))
    fireEvent.change(screen.getByLabelText('第 1 个请求头值'), { target: { value: 'missing-key' } })
    fireEvent.click(screen.getByRole('button', { name: '+ timeoutMs' }))
    fireEvent.change(screen.getByLabelText('额外选项 timeoutMs'), { target: { value: '-5' } })

    const jsonArea = screen.getByLabelText<HTMLTextAreaElement>('提供商配置 JSON')
    fireEvent.change(jsonArea, {
      target: {
        value:
          '{"displayName":"Acme Gateway","api":"openai-completions","baseURL":"https://gateway.acme.test/v1","headers":{"X-Fixed":"ok"},"models":[{"id":"acme-pro","name":"Acme Pro"}]}',
      },
    })
    fireEvent.click(saveButton)
    await waitFor(() => {
      expect(storeMock.callHost).toHaveBeenCalledWith('mutateSettings', expect.anything())
      expect(onClose).toHaveBeenCalledOnce()
    })
  })

  it('异步剪贴板被拒时自动回退同步复制并清零临时节点；全部失败时给出中文错误提示', async () => {
    const prevExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand')
    const writeText = vi
      .fn()
      .mockRejectedValue(
        new DOMException(
          "Failed to execute 'writeText' on 'Clipboard': Write permission denied.",
          'NotAllowedError',
        ),
      )
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    })
    storeMock.callHost.mockImplementation(async (operation: string) => {
      if (operation === 'readCredentialSecret') {
        return { configured: true, value: 'sk-fallback-secret-key', source: 'file' }
      }
      return {}
    })

    try {
      render(
        <ModelProviderEditor
          provider={PROVIDER}
          namespace={NAMESPACE}
          taken={['acme-gateway']}
          credentials={CREDENTIALS}
          readOnly={false}
          removable
          inheritedModels={[]}
          onClose={vi.fn()}
          onRequestRemove={vi.fn()}
          reload={vi.fn().mockResolvedValue(undefined)}
          setCredential={vi.fn().mockResolvedValue(true)}
          unsetCredential={vi.fn().mockResolvedValue(true)}
        />,
      )

      fireEvent.click(screen.getByRole('button', { name: '复制密钥' }))
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith('sk-fallback-secret-key')
        expect(execCommand).toHaveBeenCalledWith('copy')
        expect(screen.getByText('已复制')).toBeTruthy()
      })
      expect(document.querySelectorAll('textarea[readonly]').length).toBe(0)
      expect(
        Array.from(document.querySelectorAll('textarea')).some(node =>
          node.value.includes('sk-fallback-secret-key'),
        ),
      ).toBe(false)

      // 若异步剪贴板与回退复制均失败，应展示友好中文提示而非浏览器原始英文异常。
      execCommand.mockReturnValue(false)
      fireEvent.click(screen.getByRole('button', { name: '复制密钥' }))
      expect(await screen.findByText('写入剪贴板失败，请先点击“显示”后手动复制。')).toBeTruthy()
    } finally {
      if (prevExecCommand === undefined) {
        delete (document as { execCommand?: unknown }).execCommand
      } else {
        Object.defineProperty(document, 'execCommand', prevExecCommand)
      }
    }
  })
})
