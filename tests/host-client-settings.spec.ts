/**
 * Host RPC 客户端设置、凭据、模型发现与目录操作单元测试（运行在 Vitest Node 进程）：
 * 覆盖设置描述与路径变更、提供方与预设目录聚合、凭据读写与密钥脱敏报错、模型发现请求头防线、
 * 预设读取/选择/删除/复制、插件目录透传，以及未知字段与原型链键名拦截；
 * 纯内存 `fetch` 桩测试，无真实网络访问。
 */
import { describe, expect, it } from 'vitest'
import { callDshHost } from '../src/main/host/host-client.ts'
import {
  HOST_TEST_URL,
  callHostAndCapture,
  createHostMethodFetch,
  createHostOkFetch,
  extractCapturedRequest,
} from './helpers/host-client-fixture.ts'

describe('Host 设置与目录聚合 RPC 白名单', () => {
  it.each([
    ['describeSettings', 'settings/describe'],
    ['openSettingsDocument', 'settings/openSettingsDocument'],
    ['listHostModels', 'models/catalog'],
  ] as const)('%s 仅映射为 %s 空参数调用', async (operation, endpoint) => {
    const captured = await callHostAndCapture(operation, {})
    expect(captured).toMatchObject({
      url: new URL(`http://127.0.0.1:3080/api/${endpoint}`),
      body: { method: endpoint, payload: { args: {} } },
    })
  })

  it('聚合模型提供方目录与 Agent 预设目录的启用和文档能力', async () => {
    const providerFetch = createHostMethodFetch({
      'llm/listConfigurableProviders': [
        {
          provider: 'deepseek',
          displayName: 'DeepSeek',
          settingsNs: 'llm-pi-ai',
          settingsPath: ['providers', 'deepseek'],
          declared: true,
        },
      ],
      'llm/listProviders': [{ id: 'deepseek' }],
    })

    await expect(
      callDshHost(HOST_TEST_URL, 'listModelProviders', {}, providerFetch),
    ).resolves.toEqual({
      providers: [
        {
          provider: 'deepseek',
          displayName: 'DeepSeek',
          settingsNs: 'llm-pi-ai',
          settingsPath: ['providers', 'deepseek'],
          active: true,
          declared: true,
        },
      ],
    })
    expect(providerFetch).toHaveBeenCalledTimes(2)
    expect(
      providerFetch.mock.calls.map(([input, init]) => ({
        url: input,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      })),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: new URL('http://127.0.0.1:3080/api/llm/listConfigurableProviders'),
          body: expect.objectContaining({
            method: 'llm/listConfigurableProviders',
            payload: { args: {} },
          }),
        }),
        expect.objectContaining({
          url: new URL('http://127.0.0.1:3080/api/llm/listProviders'),
          body: expect.objectContaining({ method: 'llm/listProviders', payload: { args: {} } }),
        }),
      ]),
    )

    const presetFetch = createHostMethodFetch({
      'agentPresets/list': { presets: [{ id: 'standard', name: '标准' }], authorable: true },
      'settings/canOpenAgentPresetDirectory': true,
    })
    await expect(callDshHost(HOST_TEST_URL, 'listAgentPresets', {}, presetFetch)).resolves.toEqual({
      presets: [{ id: 'standard', name: '标准' }],
      authorable: true,
      hasDocument: true,
    })
    expect(presetFetch).toHaveBeenCalledTimes(2)
  })

  it('按路径操作与 expectedRevision 提交设置变更，凭据操作去重引用且查询不携带密文', async () => {
    const mutateReq = await callHostAndCapture('mutateSettings', {
      ns: 'agent-default-model',
      ops: [
        { op: 'set', path: ['provider'], value: 'deepseek' },
        { op: 'set', path: ['model'], value: 'deepseek-chat' },
        { op: 'unset', path: ['reasoningEffort'] },
      ],
      expectedRevision: 17,
    })
    expect(mutateReq).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/settings/mutate'),
      body: {
        method: 'settings/mutate',
        payload: {
          args: {
            ns: 'agent-default-model',
            ops: [
              { op: 'set', path: ['provider'], value: 'deepseek' },
              { op: 'set', path: ['model'], value: 'deepseek-chat' },
              { op: 'unset', path: ['reasoningEffort'] },
            ],
            expectedRevision: 17,
          },
        },
      },
    })

    const describeCredReq = await callHostAndCapture('describeCredentials', {
      refs: ['DEEPSEEK_API_KEY', 'CUSTOM_API_KEY', 'DEEPSEEK_API_KEY'],
    })
    expect(describeCredReq).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/credentials/describe'),
      body: {
        method: 'credentials/describe',
        payload: { args: { refs: ['DEEPSEEK_API_KEY', 'CUSTOM_API_KEY'] } },
      },
    })
    expect(JSON.stringify(describeCredReq.body)).not.toContain('secret-value')

    const setCredReq = await callHostAndCapture('setCredential', {
      ref: 'DEEPSEEK_API_KEY',
      value: 'sk-secret-value',
    })
    expect(setCredReq).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/credentials/set'),
      body: {
        method: 'credentials/set',
        payload: { args: { ref: 'DEEPSEEK_API_KEY', value: 'sk-secret-value' } },
      },
    })

    const unsetCredReq = await callHostAndCapture('unsetCredential', { ref: 'DEEPSEEK_API_KEY' })
    expect(unsetCredReq).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/credentials/unset'),
      body: {
        method: 'credentials/unset',
        payload: { args: { ref: 'DEEPSEEK_API_KEY' } },
      },
    })
  })

  it('模型发现包装数组结果并校验自定义请求头安全与返回结构', async () => {
    const discoveredModels = [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', contextWindow: 1_048_576, maxTokens: 65_536 },
    ]
    const okFetch = createHostOkFetch(discoveredModels)

    await expect(
      callDshHost(
        HOST_TEST_URL,
        'discoverProviderModels',
        {
          settingsNs: 'llm-pi-ai',
          provider: 'openai-compatible',
          baseURL: 'https://example.test/v1',
          api: 'openai-completions',
          apiKey: 'sk-temporary',
          headers: { 'X-Gateway-Tenant': 'team-alpha' },
        },
        okFetch,
      ),
    ).resolves.toEqual({ models: discoveredModels })

    expect(extractCapturedRequest(okFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/llm/discoverModels'),
      body: {
        method: 'llm/discoverModels',
        payload: {
          args: {
            settingsNs: 'llm-pi-ai',
            request: {
              provider: 'openai-compatible',
              baseURL: 'https://example.test/v1',
              api: 'openai-completions',
              apiKey: 'sk-temporary',
              headers: { 'X-Gateway-Tenant': 'team-alpha' },
            },
          },
        },
      },
    })

    const unusedFetch = createHostOkFetch(discoveredModels)
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'discoverProviderModels',
        {
          settingsNs: 'llm-pi-ai',
          baseURL: 'https://example.test/v1',
          headers: { 'X-Bad\r\nHeader': 'value' },
        },
        unusedFetch,
      ),
    ).rejects.toThrow('模型发现请求头名称无效')
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'discoverProviderModels',
        {
          settingsNs: 'llm-pi-ai',
          baseURL: 'https://example.test/v1',
          headers: { 'X-Custom': 'bad\nvalue' },
        },
        unusedFetch,
      ),
    ).rejects.toThrow('模型发现请求头“X-Custom”的值包含非法字符或过长')
    expect(unusedFetch).not.toHaveBeenCalled()

    await expect(
      callDshHost(
        HOST_TEST_URL,
        'discoverProviderModels',
        { settingsNs: 'llm-pi-ai', provider: 'google' },
        createHostOkFetch({ models: discoveredModels }),
      ),
    ).rejects.toThrow('无效的模型发现目录')
  })

  it('预设读取、打开、切换、删除、复制与插件目录均使用固定接口并保持载荷严格', async () => {
    const readReq = await callHostAndCapture('readAgentPreset', { agentPreset: 'standard' })
    expect(readReq).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/agentPresets/read'),
      body: { method: 'agentPresets/read', payload: { args: { agentPreset: 'standard' } } },
    })

    const openReq = await callHostAndCapture('openAgentPreset', { agentPreset: 'standard' })
    expect(openReq).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/settings/openAgentPresetDirectory'),
      body: {
        method: 'settings/openAgentPresetDirectory',
        payload: { args: { agentPreset: 'standard' } },
      },
    })

    const selectReq = await callHostAndCapture('selectSessionAgentPreset', {
      sessionId: 'session-1',
      agentPreset: 'standard',
    })
    expect(selectReq.body).toMatchObject({
      method: 'agentPresets/select',
      payload: { args: { agentId: 'session-1', agentPreset: 'standard' } },
    })

    const deleteReq = await callHostAndCapture('removeAgentPreset', { agentPreset: 'standard' })
    expect(deleteReq).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/agentPresets/deletePreset'),
      body: { method: 'agentPresets/deletePreset', payload: { args: { id: 'standard' } } },
    })

    const copyReq = await callHostAndCapture('copyAgentPreset', {
      from: 'standard',
      agentPreset: 'my-standard',
      name: '我的标准预设',
    })
    expect(copyReq).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/agentPresets/copy'),
      body: {
        method: 'agentPresets/copy',
        payload: { args: { from: 'standard', id: 'my-standard', name: '我的标准预设' } },
      },
    })

    const pluginInventoryResult = {
      ok: true,
      value: {
        entries: [
          {
            entryId: 'shell',
            moduleName: '@deepseek-ai/dsh-plugin-shell',
            enabled: true,
            fiberPhase: 'active',
          },
        ],
      },
    }
    const pluginFetch = createHostOkFetch(pluginInventoryResult)
    await expect(callDshHost(HOST_TEST_URL, 'listHostPlugins', {}, pluginFetch)).resolves.toEqual(
      pluginInventoryResult,
    )
    expect(extractCapturedRequest(pluginFetch)).toMatchObject({
      url: new URL('http://127.0.0.1:3080/api/pluginInventory/list'),
      body: { method: 'pluginInventory/list', payload: { args: {} } },
    })
  })
})

describe('Host 设置、凭据与目录安全边界', () => {
  it('拦截未知字段、原型链键名、非法命名空间、负 revision、非法预设 ID 与作者正文', async () => {
    const unusedFetch = createHostOkFetch(undefined)

    const rejectedCalls = [
      {
        operation: 'describeSettings' as const,
        payload: { endpoint: 'credentials.set' },
        expectedError: '包含未知字段 endpoint',
      },
      {
        operation: 'mutateSettings' as const,
        payload: {
          ns: 'locale',
          ops: [{ op: 'set', path: ['preference'], value: 'zh', secret: 'do-not-forward' }],
        },
        expectedError: '包含未知字段 secret',
      },
      {
        operation: 'listHostPlugins' as const,
        payload: { args: {} },
        expectedError: '包含未知字段 args',
      },
      {
        operation: 'selectSessionAgentPreset' as const,
        payload: {
          sessionId: 'session-1',
          agentPreset: 'standard',
          endpoint: '不允许指定其他接口',
        },
        expectedError: '包含未知字段 endpoint',
      },
      {
        operation: 'mutateSettings' as const,
        payload: { ns: '../credentials', ops: [{ op: 'unset', path: [] }] },
        expectedError: '命名空间包含不支持的字符',
      },
      {
        operation: 'mutateSettings' as const,
        payload: { ns: 'locale', ops: [{ op: 'unset', path: [] }], expectedRevision: -1 },
        expectedError: 'revision 必须是非负安全整数',
      },
      {
        operation: 'readAgentPreset' as const,
        payload: { agentPreset: '../standard' },
        expectedError: '预设 ID 只能使用',
      },
      {
        operation: 'copyAgentPreset' as const,
        payload: { from: 'standard', agentPreset: 'custom', content: '不应越过桌面边界' },
        expectedError: '包含未知字段 content',
      },
    ]

    await Promise.all(
      rejectedCalls.map(item =>
        expect(
          callDshHost(HOST_TEST_URL, item.operation, item.payload, unusedFetch),
        ).rejects.toThrow(item.expectedError),
      ),
    )

    await Promise.all(
      [['__proto__'], ['prototype'], ['constructor']].map(reservedPath =>
        expect(
          callDshHost(
            HOST_TEST_URL,
            'mutateSettings',
            { ns: 'locale', ops: [{ op: 'set', path: reservedPath, value: 'zh' }] },
            unusedFetch,
          ),
        ).rejects.toThrow('包含保留字段'),
      ),
    )

    expect(unusedFetch).not.toHaveBeenCalled()
  })

  it('拦截非法凭据引用、不可打印密钥（且不回显密文）以及原型链和大小写重复请求头', async () => {
    const unusedFetch = createHostOkFetch(undefined)

    await expect(
      callDshHost(
        HOST_TEST_URL,
        'describeCredentials',
        { refs: ['DEEPSEEK-API-KEY'] },
        unusedFetch,
      ),
    ).rejects.toThrow('环境变量格式')

    const sensitiveSecret = 'sk-top-secret 密钥'
    const secretError = await callDshHost(
      HOST_TEST_URL,
      'setCredential',
      { ref: 'DEEPSEEK_API_KEY', value: sensitiveSecret },
      unusedFetch,
    ).catch((error: unknown) => error)

    expect(secretError).toBeInstanceOf(Error)
    expect((secretError as Error).message).toContain('可打印 ASCII')
    expect((secretError as Error).message).not.toContain(sensitiveSecret)

    const protoHeaders = Object.defineProperty({}, '__proto__', {
      value: 'polluted',
      enumerable: true,
    }) as Record<string, string>
    await expect(
      callDshHost(
        HOST_TEST_URL,
        'discoverProviderModels',
        {
          settingsNs: 'llm-pi-ai',
          baseURL: 'https://gateway.example.test/v1',
          headers: protoHeaders,
        },
        unusedFetch,
      ),
    ).rejects.toThrow('请求头名称无效')

    await expect(
      callDshHost(
        HOST_TEST_URL,
        'discoverProviderModels',
        {
          settingsNs: 'llm-pi-ai',
          baseURL: 'https://gateway.example.test/v1',
          headers: { 'X-Tenant': 'a', 'x-tenant': 'b' },
        },
        unusedFetch,
      ),
    ).rejects.toThrow('请求头名称重复')

    expect(unusedFetch).not.toHaveBeenCalled()
  })
})
