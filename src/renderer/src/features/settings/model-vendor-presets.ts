/**
 * 模型厂商预设目录与本地附加展示元数据（备注、官网链接）：
 * 为「添加提供商」双列卡片库与「编辑提供商」统一表单提供官方域名、API Key 获取地址、默认端点及起始模型。
 * 运行在 renderer；仅将纯界面备注存于本机 localStorage，不向后端 `llm-pi-ai` 写入非 Schema 字段。
 */
import type { ModelDraft } from './ModelCatalogEditor.tsx'
import type { HostModelProvider } from './settings-model.ts'

/** 单个厂商可选接入版本（如国内站、国际站、Coding Plan）。 */
export interface VendorEndpointVariant {
  readonly id: string
  readonly label: string
  readonly baseURL: string
  readonly api: string
  readonly builtin?: boolean | undefined
  readonly websiteUrl?: string | undefined
  readonly apiKeyUrl?: string | undefined
  readonly defaultModels: readonly ModelDraft[]
}

/** 模型厂商卡片预设项定义。 */
export interface ModelVendorPreset {
  readonly key: string
  readonly name: string
  readonly defaultRoute: string
  readonly domain: string
  readonly websiteUrl: string
  readonly apiKeyUrl: string
  readonly builtinProviderId?: string | undefined
  readonly custom?: boolean | undefined
  readonly variants: readonly VendorEndpointVariant[]
}

/** 仅保存在本机前端的供应商附加说明（不进入后端协议配置）。 */
export interface ProviderLocalMeta {
  readonly note?: string | undefined
  readonly websiteUrl?: string | undefined
}

const LOCAL_META_STORAGE_KEY = 'mydsh:model-provider-ui-meta:v1'

/** 内置与主流国内外大模型厂商预设清单。 */
export const MODEL_VENDOR_PRESETS: readonly ModelVendorPreset[] = [
  {
    key: 'deepseek',
    name: 'DeepSeek',
    defaultRoute: 'deepseek-custom',
    domain: 'platform.deepseek.com',
    websiteUrl: 'https://platform.deepseek.com/api-docs',
    apiKeyUrl: 'https://platform.deepseek.com/api_keys',
    builtinProviderId: 'deepseek-official',
    variants: [
      {
        id: 'official',
        label: '官方 API',
        baseURL: 'https://api.deepseek.com/v1',
        api: 'openai-completions',
        builtin: true,
        defaultModels: [
          { id: 'deepseek-chat', name: 'DeepSeek V3' },
          { id: 'deepseek-reasoner', name: 'DeepSeek R1' },
        ],
      },
    ],
  },
  {
    key: 'volcengine',
    name: '火山引擎',
    defaultRoute: 'volcengine',
    domain: 'volcengine.com',
    websiteUrl: 'https://www.volcengine.com/docs/82379',
    apiKeyUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
    variants: [
      {
        id: 'ark-cn',
        label: '火山方舟（北京）',
        baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
        api: 'openai-completions',
        defaultModels: [{ id: 'doubao-seed-1-6-250615', name: 'Doubao Seed 1.6' }],
      },
      {
        id: 'coding-plan',
        label: 'Coding Plan',
        baseURL: 'https://ark.cn-beijing.volces.com/api/coding/v3',
        api: 'openai-completions',
        defaultModels: [{ id: 'ark-code-latest', name: 'Ark Code Latest' }],
      },
    ],
  },
  {
    key: 'kimi',
    name: 'Kimi',
    defaultRoute: 'kimi',
    domain: 'platform.moonshot.cn',
    websiteUrl: 'https://platform.moonshot.cn/docs',
    apiKeyUrl: 'https://platform.moonshot.cn/console/api-keys',
    builtinProviderId: 'kimi-coding',
    variants: [
      {
        id: 'cn',
        label: '中国大陆节点',
        baseURL: 'https://api.moonshot.cn/v1',
        api: 'openai-completions',
        websiteUrl: 'https://platform.moonshot.cn/docs',
        apiKeyUrl: 'https://platform.moonshot.cn/console/api-keys',
        defaultModels: [{ id: 'kimi-k2-0905-preview', name: 'Kimi K2' }],
      },
      {
        id: 'global',
        label: '国际节点',
        baseURL: 'https://api.moonshot.ai/v1',
        api: 'openai-completions',
        websiteUrl: 'https://platform.moonshot.ai/docs',
        apiKeyUrl: 'https://platform.moonshot.ai/console/api-keys',
        defaultModels: [{ id: 'kimi-k2-0905-preview', name: 'Kimi K2' }],
      },
      {
        id: 'kimi-coding',
        label: 'Kimi Coding（内置）',
        baseURL: 'https://api.kimi.com/coding/v1',
        api: 'openai-completions',
        builtin: true,
        websiteUrl: 'https://www.kimi.com/coding',
        apiKeyUrl: 'https://www.kimi.com/coding',
        defaultModels: [],
      },
    ],
  },
  {
    key: 'zhipu',
    name: 'Zhipu GLM',
    defaultRoute: 'zhipu-glm',
    domain: 'open.bigmodel.cn',
    websiteUrl: 'https://open.bigmodel.cn/dev/howuse/introduction',
    apiKeyUrl: 'https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys',
    builtinProviderId: 'zai',
    variants: [
      {
        id: 'bigmodel',
        label: '智谱开放平台',
        baseURL: 'https://open.bigmodel.cn/api/paas/v4',
        api: 'openai-completions',
        websiteUrl: 'https://open.bigmodel.cn/dev/howuse/introduction',
        apiKeyUrl: 'https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys',
        defaultModels: [{ id: 'glm-4.6', name: 'GLM-4.6' }],
      },
      {
        id: 'zai',
        label: 'Z.ai 国际站（内置）',
        baseURL: 'https://api.z.ai/api/paas/v4',
        api: 'openai-completions',
        builtin: true,
        websiteUrl: 'https://docs.z.ai/',
        apiKeyUrl: 'https://z.ai/manage-apikey/apikey-list',
        defaultModels: [{ id: 'glm-4.6', name: 'GLM-4.6' }],
      },
    ],
  },
  {
    key: 'minimax',
    name: 'MiniMax',
    defaultRoute: 'minimax',
    domain: 'platform.minimaxi.com',
    websiteUrl: 'https://platform.minimaxi.com/document/Introduction',
    apiKeyUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
    builtinProviderId: 'minimax',
    variants: [
      {
        id: 'cn',
        label: '国内平台',
        baseURL: 'https://api.minimaxi.com/v1',
        api: 'openai-completions',
        websiteUrl: 'https://platform.minimaxi.com/document/Introduction',
        apiKeyUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
        defaultModels: [{ id: 'MiniMax-M2.1', name: 'MiniMax M2.1' }],
      },
      {
        id: 'global',
        label: '国际平台（内置）',
        baseURL: 'https://api.minimax.io/v1',
        api: 'openai-completions',
        builtin: true,
        websiteUrl: 'https://platform.minimax.io/docs',
        apiKeyUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key',
        defaultModels: [{ id: 'MiniMax-M2.1', name: 'MiniMax M2.1' }],
      },
    ],
  },
  {
    key: 'qwen',
    name: '千问AI平台',
    defaultRoute: 'qwen-dashscope',
    domain: 'dashscope.aliyuncs.com',
    websiteUrl: 'https://help.aliyun.com/zh/model-studio/',
    apiKeyUrl: 'https://bailian.console.aliyun.com/?apiKey=1#/api-key',
    variants: [
      {
        id: 'cn',
        label: '阿里云百炼（北京）',
        baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        api: 'openai-completions',
        defaultModels: [
          { id: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus' },
          { id: 'qwen-max-latest', name: 'Qwen Max' },
        ],
      },
      {
        id: 'intl',
        label: '新加坡国际节点',
        baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        api: 'openai-completions',
        defaultModels: [{ id: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus' }],
      },
    ],
  },
  {
    key: 'openai',
    name: 'OpenAI',
    defaultRoute: 'openai-custom',
    domain: 'platform.openai.com',
    websiteUrl: 'https://platform.openai.com/docs',
    apiKeyUrl: 'https://platform.openai.com/api-keys',
    builtinProviderId: 'openai',
    variants: [
      {
        id: 'official',
        label: 'OpenAI Platform',
        baseURL: 'https://api.openai.com/v1',
        api: 'openai-responses',
        builtin: true,
        defaultModels: [{ id: 'gpt-4.1', name: 'GPT-4.1' }],
      },
    ],
  },
  {
    key: 'anthropic',
    name: 'Anthropic',
    defaultRoute: 'anthropic-custom',
    domain: 'console.anthropic.com',
    websiteUrl: 'https://docs.anthropic.com/',
    apiKeyUrl: 'https://console.anthropic.com/settings/keys',
    builtinProviderId: 'anthropic',
    variants: [
      {
        id: 'official',
        label: 'Anthropic Messages',
        baseURL: 'https://api.anthropic.com',
        api: 'anthropic-messages',
        builtin: true,
        defaultModels: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
      },
    ],
  },
  {
    key: 'google',
    name: 'Google Gemini',
    defaultRoute: 'gemini-custom',
    domain: 'ai.google.dev',
    websiteUrl: 'https://ai.google.dev/gemini-api/docs',
    apiKeyUrl: 'https://aistudio.google.com/apikey',
    builtinProviderId: 'google',
    variants: [
      {
        id: 'official',
        label: 'Google AI Studio',
        baseURL: 'https://generativelanguage.googleapis.com/v1beta',
        api: 'google-generative-ai',
        builtin: true,
        defaultModels: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
      },
    ],
  },
  {
    key: 'siliconflow',
    name: '硅基流动',
    defaultRoute: 'siliconflow',
    domain: 'cloud.siliconflow.cn',
    websiteUrl: 'https://docs.siliconflow.cn/',
    apiKeyUrl: 'https://cloud.siliconflow.cn/account/ak',
    variants: [
      {
        id: 'cn',
        label: '国内节点',
        baseURL: 'https://api.siliconflow.cn/v1',
        api: 'openai-completions',
        defaultModels: [{ id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3 (SiliconFlow)' }],
      },
      {
        id: 'global',
        label: '国际节点',
        baseURL: 'https://api.siliconflow.com/v1',
        api: 'openai-completions',
        defaultModels: [{ id: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek V3 (SiliconFlow)' }],
      },
    ],
  },
  {
    key: 'bailing',
    name: 'BaiLing',
    defaultRoute: 'bai-ling',
    domain: 'developer.ant-ling.com',
    websiteUrl: 'https://developer.ant-ling.com/zh-CN/docs/',
    apiKeyUrl: 'https://developer.ant-ling.com/',
    variants: [
      {
        id: 'official',
        label: '百灵官方接口',
        baseURL: 'https://api.ant-ling.com/v1',
        api: 'openai-completions',
        defaultModels: [{ id: 'Ling-2.6-1T', name: 'Ling 2.6-1T' }],
      },
    ],
  },
  {
    key: 'stepfun',
    name: 'StepFun',
    defaultRoute: 'stepfun',
    domain: 'platform.stepfun.com',
    websiteUrl: 'https://platform.stepfun.com/docs/overview/concept',
    apiKeyUrl: 'https://platform.stepfun.com/interface-key',
    variants: [
      {
        id: 'cn',
        label: '国内节点',
        baseURL: 'https://api.stepfun.com/v1',
        api: 'openai-completions',
        defaultModels: [{ id: 'step-2-16k', name: 'Step 2 16K' }],
      },
      {
        id: 'intl',
        label: '国际节点',
        baseURL: 'https://api.stepfun.ai/v1',
        api: 'openai-completions',
        defaultModels: [{ id: 'step-2-16k', name: 'Step 2 16K' }],
      },
    ],
  },
  {
    key: 'tencent',
    name: '腾讯云',
    defaultRoute: 'tencent-cloud',
    domain: 'cloud.tencent.com',
    websiteUrl: 'https://cloud.tencent.com/document/product/1729',
    apiKeyUrl: 'https://console.cloud.tencent.com/hunyuan/api-key',
    variants: [
      {
        id: 'hunyuan',
        label: '腾讯混元 OpenAI 兼容',
        baseURL: 'https://api.hunyuan.cloud.tencent.com/v1',
        api: 'openai-completions',
        defaultModels: [{ id: 'hunyuan-turbos-latest', name: 'Hunyuan TurboS' }],
      },
      {
        id: 'lkeap',
        label: '知识引擎原子能力',
        baseURL: 'https://api.lkeap.cloud.tencent.com/v1',
        api: 'openai-completions',
        defaultModels: [{ id: 'deepseek-v3', name: 'DeepSeek V3 (腾讯云)' }],
      },
    ],
  },
  {
    key: 'xiaomi',
    name: 'Xiaomi MiMo',
    defaultRoute: 'xiaomi-mimo',
    domain: 'platform.xiaomimimo.com',
    websiteUrl: 'https://platform.xiaomimimo.com/',
    apiKeyUrl: 'https://platform.xiaomimimo.com/',
    variants: [
      {
        id: 'official',
        label: 'MiMo 官方接口',
        baseURL: 'https://api.xiaomimimo.com/v1',
        api: 'openai-completions',
        defaultModels: [{ id: 'MiMo-7B-RL', name: 'MiMo 7B RL' }],
      },
    ],
  },
  {
    key: 'openrouter',
    name: 'OpenRouter',
    defaultRoute: 'openrouter-custom',
    domain: 'openrouter.ai',
    websiteUrl: 'https://openrouter.ai/docs/quickstart',
    apiKeyUrl: 'https://openrouter.ai/settings/keys',
    builtinProviderId: 'openrouter',
    variants: [
      {
        id: 'official',
        label: 'OpenRouter Gateway',
        baseURL: 'https://openrouter.ai/api/v1',
        api: 'openai-completions',
        builtin: true,
        defaultModels: [{ id: 'anthropic/claude-sonnet-4.5', name: 'Claude Sonnet 4.5' }],
      },
    ],
  },
  {
    key: 'mistral',
    name: 'Mistral AI',
    defaultRoute: 'mistral-custom',
    domain: 'mistral.ai',
    websiteUrl: 'https://docs.mistral.ai/',
    apiKeyUrl: 'https://console.mistral.ai/api-keys',
    builtinProviderId: 'mistral',
    variants: [
      {
        id: 'official',
        label: 'Mistral La Plateforme',
        baseURL: 'https://api.mistral.ai/v1',
        api: 'openai-completions',
        builtin: true,
        defaultModels: [{ id: 'mistral-large-latest', name: 'Mistral Large' }],
      },
    ],
  },
  {
    key: 'xai',
    name: 'xAI',
    defaultRoute: 'xai-custom',
    domain: 'console.x.ai',
    websiteUrl: 'https://docs.x.ai/',
    apiKeyUrl: 'https://console.x.ai/',
    builtinProviderId: 'xai',
    variants: [
      {
        id: 'official',
        label: 'xAI Grok API',
        baseURL: 'https://api.x.ai/v1',
        api: 'openai-completions',
        builtin: true,
        defaultModels: [{ id: 'grok-4', name: 'Grok 4' }],
      },
    ],
  },
  {
    key: 'ollama',
    name: 'Ollama',
    defaultRoute: 'ollama',
    domain: 'localhost:11434',
    websiteUrl: 'https://github.com/ollama/ollama/blob/main/docs/openai.md',
    apiKeyUrl: '',
    variants: [
      {
        id: 'local',
        label: '本机 Ollama 服务',
        baseURL: 'http://127.0.0.1:11434/v1',
        api: 'openai-completions',
        defaultModels: [{ id: 'qwen3:8b', name: 'Qwen3 8B (Local)' }],
      },
    ],
  },
  {
    key: 'custom',
    name: '自定义提供商',
    defaultRoute: '',
    domain: '兼容 OpenAI / Anthropic / Gemini 协议网关',
    websiteUrl: '',
    apiKeyUrl: '',
    custom: true,
    variants: [
      {
        id: 'custom',
        label: '自定义兼容网关',
        baseURL: '',
        api: 'openai-completions',
        defaultModels: [],
      },
    ],
  },
]

/** 为厂商预设生成不与现有提供商冲突的唯一路由标识。 */
export function suggestUniqueProviderRoute(baseRoute: string, taken: readonly string[]): string {
  const normalized = baseRoute
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  if (!normalized) return ''
  if (!taken.includes(normalized)) return normalized
  for (let suffix = 2; suffix < 100; suffix += 1) {
    const candidate = `${normalized}-${String(suffix)}`
    if (!taken.includes(candidate)) return candidate
  }
  return `${normalized}-${String(Date.now() % 1000)}`
}

/** 根据已配置提供商的 ID、名称或端点匹配最贴近的厂商预设元数据（用于回填官网与获取密钥链接）。 */
export function matchVendorPresetForProvider(
  provider: Pick<HostModelProvider, 'provider' | 'displayName'>,
  baseURL: string,
): ModelVendorPreset | undefined {
  const idLower = provider.provider.toLowerCase()
  const direct = MODEL_VENDOR_PRESETS.find(
    preset =>
      !preset.custom && (preset.builtinProviderId === idLower || preset.defaultRoute === idLower),
  )
  if (direct !== undefined) return direct
  const haystack = `${provider.provider} ${provider.displayName} ${baseURL}`.toLowerCase()
  return MODEL_VENDOR_PRESETS.find(
    preset =>
      !preset.custom &&
      (haystack.includes(preset.key) ||
        (preset.domain.includes('.') && haystack.includes(preset.domain))),
  )
}

function readAllProviderLocalMeta(): Record<string, ProviderLocalMeta> {
  try {
    const raw = window.localStorage.getItem(LOCAL_META_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return parsed as Record<string, ProviderLocalMeta>
  } catch {
    return {}
  }
}

/** 读取指定提供商保存在本机的备注与官网链接元数据。 */
export function readProviderLocalMeta(providerId: string): ProviderLocalMeta {
  if (!providerId) return {}
  return readAllProviderLocalMeta()[providerId] ?? {}
}

/** 写入或清理指定提供商的本机备注与官网链接元数据。 */
export function writeProviderLocalMeta(providerId: string, meta: ProviderLocalMeta): void {
  if (!providerId) return
  try {
    const all = readAllProviderLocalMeta()
    const note = meta.note?.trim() ?? ''
    const websiteUrl = meta.websiteUrl?.trim() ?? ''
    if (!note && !websiteUrl) {
      delete all[providerId]
    } else {
      all[providerId] = {
        ...(note ? { note } : {}),
        ...(websiteUrl ? { websiteUrl } : {}),
      }
    }
    window.localStorage.setItem(LOCAL_META_STORAGE_KEY, JSON.stringify(all))
  } catch {
    // 隐私模式或存储受限时忽略纯界面附加备注写入失败。
  }
}
