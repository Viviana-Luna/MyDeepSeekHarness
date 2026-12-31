/**
 * 设置中心 Host 投影与模型提供方元数据单元测试（运行在 Vitest Node 环境）：
 * 覆盖 `settings/describe` 文档解析、Schemastery 引用图枚举提取（含环引用防御）、
 * 模型目录/提供方/预设/凭据状态校验、官方品牌识别以及三态思考程度草稿校验构建。
 * 纯函数边界验证，不持有外部资源。
 */
import { describe, expect, it } from 'vitest'
import {
  buildValidatedModelDraft,
  formatReasoningSummary,
  parseInitialReasoning,
  resolveProviderBrand,
  validateReasoningEfforts,
} from '../src/renderer/src/features/settings/model-provider-meta.ts'
import {
  enumStringsAtField,
  namespaceOf,
  parseAgentPresetRoster,
  parseCredentialStates,
  parseHostModelCatalog,
  parseHostModelProviders,
  parseHostSettingsDocument,
  parseModelSelection,
  preferenceOf,
  valueAtPath,
} from '../src/renderer/src/features/settings/settings-model.ts'

describe('设置中心 Host 文档与 Schema 投影', () => {
  it('解析 settings/describe 文档并安全查询命名空间、值路径和联合枚举', () => {
    const doc = parseHostSettingsDocument({
      writable: true,
      hasDocument: true,
      namespaces: [
        {
          ns: 'ui-conversation',
          schema: {
            type: 'object',
            properties: {
              busyEnter: {
                type: 'union',
                list: [
                  { type: 'const', value: 'queue' },
                  { type: 'const', value: 'steer' },
                ],
              },
            },
          },
          value: { busyEnter: 'queue', nested: { enabled: true } },
          base: { busyEnter: 'queue' },
          user: {},
          applies: 'live',
          secrets: [{ path: ['provider', 'apiKey'], set: true }],
          revision: 12,
        },
      ],
    })

    expect(doc).not.toBeNull()
    expect(namespaceOf(doc, 'ui-theme', 'ui-conversation')).toMatchObject({
      ns: 'ui-conversation',
      revision: 12,
    })
    expect(preferenceOf(doc, 'ui-conversation', 'busyEnter')).toBe('queue')
    expect(valueAtPath(namespaceOf(doc, 'ui-conversation')?.value, ['nested', 'enabled'])).toBe(
      true,
    )
    expect(
      valueAtPath(namespaceOf(doc, 'ui-conversation')?.value, ['nested', 'missing']),
    ).toBeUndefined()
    expect(enumStringsAtField(namespaceOf(doc, 'ui-conversation')?.schema, 'busyEnter')).toEqual([
      'queue',
      'steer',
    ])
  })

  it('解析 Schemastery 引用图枚举并忽略元数据默认值及循环引用节点', () => {
    const cyclicApiSchema = {
      uid: 100,
      refs: {
        '100': { type: 'object', dict: { providers: 101 } },
        '101': { type: 'dict', inner: 102 },
        '102': {
          type: 'object',
          dict: { fallbackApi: 153, api: 151, nestedSelf: 102 },
          meta: { default: { api: 'ignored-meta' } },
        },
        '151': { type: 'union', list: [153, 155, 157, 159] },
        '153': { type: 'const', value: 'openai-completions' },
        '155': { type: 'const', value: 'openai-responses' },
        '157': { type: 'const', value: 'anthropic-messages' },
        '159': { type: 'const', value: 'google-generative-ai' },
      },
    }
    expect(enumStringsAtField(cyclicApiSchema, 'api')).toEqual([
      'openai-completions',
      'openai-responses',
      'anthropic-messages',
      'google-generative-ai',
    ])

    const presetRefSchema = {
      uid: 'root',
      refs: {
        root: { type: 'object', dict: { defaultPreset: 'presetUnion' } },
        presetUnion: { type: 'union', list: ['p1', 'p2'] },
        p1: { type: 'const', value: 'workspace-write' },
        p2: { type: 'const', value: 'read-only' },
      },
    }
    expect(enumStringsAtField(presetRefSchema, 'defaultPreset')).toEqual([
      'workspace-write',
      'read-only',
    ])
  })

  it('拒绝缺字段文档、负 revision 以及空路径段密钥声明', () => {
    expect(
      parseHostSettingsDocument({ writable: true, hasDocument: true, namespaces: [] }),
    ).toEqual({ writable: true, hasDocument: true, namespaces: [] })

    expect(parseHostSettingsDocument({ writable: true, namespaces: [] })).toBeNull()

    expect(
      parseHostSettingsDocument({
        writable: true,
        hasDocument: false,
        namespaces: [
          { ns: 'locale', schema: {}, value: {}, applies: 'live', secrets: [], revision: -1 },
        ],
      }),
    ).toBeNull()

    expect(
      parseHostSettingsDocument({
        writable: true,
        hasDocument: false,
        namespaces: [
          {
            ns: 'locale',
            schema: {},
            value: {},
            applies: 'live',
            secrets: [{ path: [''], set: false }],
            revision: 0,
          },
        ],
      }),
    ).toBeNull()
  })
})

describe('模型目录、预设与凭据信封解析', () => {
  it('解析模型分组、推理档位、提供方元数据与默认模型选择并拦截畸形项', () => {
    const validCatalog = {
      groups: [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          models: [
            {
              id: 'deepseek-chat',
              name: 'DeepSeek Chat',
              description: '通用对话模型',
              reasoning: {
                efforts: [
                  { id: 'high', name: '高' },
                  { id: 'max', name: '最高', description: '最充分推理' },
                ],
                defaultEffort: 'high',
              },
            },
          ],
        },
      ],
      failures: [{ id: 'custom', name: '自定义提供方', message: '未配置凭据' }],
    }
    expect(parseHostModelCatalog(validCatalog)).toEqual(validCatalog)

    expect(
      parseHostModelProviders({
        providers: [
          {
            provider: 'deepseek',
            displayName: 'DeepSeek',
            settingsNs: 'llm-deepseek',
            settingsPath: ['profiles', 'default'],
            active: true,
            declared: true,
          },
        ],
      }),
    ).toEqual([
      {
        provider: 'deepseek',
        displayName: 'DeepSeek',
        settingsNs: 'llm-deepseek',
        settingsPath: ['profiles', 'default'],
        active: true,
        declared: true,
      },
    ])

    expect(
      parseModelSelection({
        provider: 'deepseek',
        model: 'deepseek-chat',
        reasoningEffort: 'high',
      }),
    ).toEqual({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })

    expect(
      parseHostModelCatalog({
        groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{}] }],
        failures: [],
      }),
    ).toBeNull()

    expect(
      parseHostModelProviders({
        providers: [{ provider: 'deepseek', active: true, settingsPath: [] }],
      }),
    ).toBeNull()

    expect(
      parseHostModelProviders({
        providers: [
          {
            provider: 'route-only',
            displayName: '路由展示',
            settingsNs: '',
            settingsPath: [],
            active: false,
          },
        ],
      }),
    ).toEqual([
      {
        provider: 'route-only',
        displayName: '路由展示',
        settingsNs: '',
        settingsPath: [],
        active: false,
      },
    ])
  })

  it('解析合法 Agent 预设与凭据状态信封', () => {
    expect(
      parseAgentPresetRoster({
        authorable: true,
        hasDocument: true,
        presets: [
          { id: 'standard', trust: 'system', isDefault: true, name: '标准模式' },
          { id: 'review', trust: 'user', isDefault: false, description: '只读审查' },
        ],
      }),
    ).toEqual({
      authorable: true,
      hasDocument: true,
      presets: [
        { id: 'standard', trust: 'system', isDefault: true, name: '标准模式' },
        { id: 'review', trust: 'user', isDefault: false, description: '只读审查' },
      ],
    })

    expect(
      parseCredentialStates({
        credentials: {
          DEEPSEEK_API_KEY: { configured: true, source: 'keychain', writable: true },
          CUSTOM_API_KEY: { configured: false, writable: false },
        },
      }),
    ).toEqual({
      DEEPSEEK_API_KEY: { configured: true, source: 'keychain', writable: true },
      CUSTOM_API_KEY: { configured: false, writable: false },
    })
  })

  it('拒绝伪造来源的预设与非法凭据键名，同时兼容 shipped/user 来源映射', () => {
    expect(
      parseAgentPresetRoster({
        authorable: true,
        hasDocument: true,
        presets: [{ id: 'custom', trust: 'remote', isDefault: false }],
      }),
    ).toBeNull()

    expect(
      parseAgentPresetRoster({
        authorable: true,
        presets: [{ id: 'custom', source: 'remote', isDefault: false }],
      }),
    ).toBeNull()

    expect(
      parseAgentPresetRoster({
        authorable: true,
        presets: [
          { id: 'standard', source: 'shipped', isDefault: true },
          { id: 'custom', source: 'user', isDefault: false },
        ],
      }),
    ).toEqual({
      authorable: true,
      hasDocument: true,
      presets: [
        { id: 'standard', trust: 'system', isDefault: true },
        { id: 'custom', trust: 'user', isDefault: false },
      ],
    })

    expect(
      parseCredentialStates({
        credentials: { 'bad-reference': { configured: true, writable: true } },
      }),
    ).toBeNull()
  })
})

describe('模型提供商品牌与思考程度元数据', () => {
  it('按 ID、名称与接口地址匹配官方品牌键，未知项回退 custom 品牌', () => {
    const brandCases: ReadonlyArray<readonly [string, string, string | undefined, string]> = [
      ['deepseek-official', 'DeepSeek', undefined, 'deepseek'],
      ['google', 'google', undefined, 'google'],
      ['google-gemini', 'Gemini', undefined, 'google'],
      ['google-vertex', 'Google Vertex', undefined, 'vertexai'],
      ['anthropic', 'Anthropic', undefined, 'anthropic'],
      ['claude-proxy', 'Claude', undefined, 'claude'],
      ['openai', 'OpenAI', undefined, 'openai'],
      ['zai-coding-cn', 'zai-coding-cn', undefined, 'zai'],
      ['kimi-coding', 'kimi-coding', undefined, 'kimi'],
      ['moonshotai', 'moonshotai', undefined, 'moonshot'],
      ['ant-ling', 'ant-ling', undefined, 'ling'],
      ['cloudflare-workers-ai', 'cloudflare-workers-ai', undefined, 'cloudflare'],
      ['xiaomi-token-plan-cn', 'xiaomi-token-plan-cn', undefined, 'xiaomi'],
      ['github-copilot', 'github-copilot', undefined, 'githubcopilot'],
      ['vercel-ai-gateway', 'vercel-ai-gateway', undefined, 'vercel'],
      ['opencode', 'opencode', undefined, 'opencode'],
      ['typesafe', 'typesafe', undefined, 'typesafe'],
      ['my-gateway', '自建网关', 'https://open.bigmodel.cn/api/paas/v4', 'zhipu'],
    ]

    for (const [id, name, baseUrl, expectedKey] of brandCases) {
      expect(resolveProviderBrand(id, name, baseUrl).key).toBe(expectedKey)
    }

    expect(resolveProviderBrand('private-llm', '内部模型', 'https://llm.internal/v1')).toEqual({
      key: 'custom',
      label: '内部模型',
    })
    expect(resolveProviderBrand('', '')).toEqual({
      key: 'custom',
      label: '自定义提供商',
    })
  })

  it('校验并构建三态 reasoningEfforts 模型草稿及摘要文案', () => {
    expect(validateReasoningEfforts(undefined)).toBeNull()
    expect(validateReasoningEfforts(false)).toBeNull()
    expect(validateReasoningEfforts({ off: null, low: 'low', high: 'high' })).toBeNull()
    expect(validateReasoningEfforts({})).toContain('至少勾选一个非关闭')
    expect(validateReasoningEfforts({ off: null })).toContain('至少勾选一个非关闭')
    expect(validateReasoningEfforts({ low: '  ' })).toContain('参数映射值不能为空')
    expect(validateReasoningEfforts({ turbo: 'turbo' })).toContain('不支持的思考档位')

    expect(formatReasoningSummary(false)).toBe('不启用思考')
    expect(formatReasoningSummary({ low: 'low', medium: 'medium', high: 'high' })).toBe(
      '思考：低 / 中 / 高',
    )
    expect(formatReasoningSummary(undefined)).toBeNull()

    expect(
      parseInitialReasoning({
        id: 'glm-5',
        reasoningEfforts: { off: null, low: 'minimal', high: 'deep' },
        compat: { thinkingFormat: 'zai' },
      }),
    ).toEqual({
      mode: 'custom',
      levels: ['off', 'low', 'high'],
      wireValues: { off: '', low: 'minimal', high: 'deep' },
      thinkingFormat: 'zai',
    })

    const customDraft = buildValidatedModelDraft({
      baseModel: { id: 'glm-5', extraFlag: true, compat: { supportsDeveloperRole: false } },
      id: 'glm-5',
      name: 'GLM-5',
      contextText: '128K',
      maxTokensText: '8K',
      modalities: ['text', 'image'],
      reasoningMode: 'custom',
      reasoningLevels: ['off', 'low', 'high'],
      wireValues: { off: '', low: 'low', high: 'high' },
      thinkingFormat: 'zai',
      existingIds: [],
      inputField: 'input',
    })
    expect('draft' in customDraft && customDraft.draft).toEqual({
      id: 'glm-5',
      name: 'GLM-5',
      contextWindow: 128000,
      maxTokens: 8000,
      input: ['text', 'image'],
      extraFlag: true,
      reasoningEfforts: { off: null, low: 'low', high: 'high' },
      compat: { supportsDeveloperRole: false, thinkingFormat: 'zai' },
    })

    const disabledDraft = buildValidatedModelDraft({
      baseModel: { id: 'fast-1', reasoningEfforts: { low: 'low' } },
      id: 'fast-1',
      name: '',
      contextText: '',
      maxTokensText: '',
      modalities: undefined,
      reasoningMode: 'disabled',
      reasoningLevels: [],
      wireValues: {},
      thinkingFormat: null,
      existingIds: [],
      inputField: 'input',
    })
    expect('draft' in disabledDraft && disabledDraft.draft.reasoningEfforts).toBe(false)

    const emptyCustomDraft = buildValidatedModelDraft({
      baseModel: { id: 'deepseek-chat' },
      id: 'deepseek-chat',
      name: '',
      contextText: '',
      maxTokensText: '',
      modalities: undefined,
      reasoningMode: 'custom',
      reasoningLevels: [],
      wireValues: {},
      thinkingFormat: 'deepseek',
      existingIds: [],
      inputField: 'inputModalities',
    })
    expect('draft' in emptyCustomDraft && 'reasoningEfforts' in emptyCustomDraft.draft).toBe(false)
  })
})
