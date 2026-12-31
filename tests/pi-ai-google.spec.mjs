/**
 * Google Gemini 4 目录、思考等级与在线模型发现单元测试（运行在 Vitest Node 进程）：
 * 验证 @deepseek-ai/dsh-llm-pi-ai 内置 Gemini 4 能力元数据、自定义路由继承、
 * `xhigh` 思考等级透传至 `thinkingLevel: 'XHIGH'`，以及 Google AI Studio 分页拉取与离线回退。
 * 测试在 afterEach 中统一恢复全部全局 fetch 与间谍桩。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { catalogModels, resolveRouteModels } from '../packages/llm/llm-pi-ai/lib/catalog.js'
import { resolveProfiles } from '../packages/llm/llm-pi-ai/lib/config.js'
import { discoverModels } from '../packages/llm/llm-pi-ai/lib/discovery.js'
import { getSupportedThinkingLevels } from '../packages/llm/llm-pi-ai/lib/models.js'
import { buildProvider, supportedProtocols } from '../packages/llm/llm-pi-ai/lib/provider.js'
import { LlmError } from '../packages/llm/llm/lib/index.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function buildGeminiSseChunk(parts, usageMetadata) {
  const payload = {
    candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
    ...(usageMetadata ? { usageMetadata } : {}),
  }
  return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('pi-ai Google Gemini 4 目录与思考等级透传', () => {
  it('内置 google 目录暴露 Gemini 4 全系列规格与对应思考等级', () => {
    const catalog = catalogModels('google')
    const neon = catalog.get('gemini-4-neon')
    const hydrogen = catalog.get('gemini-4-hydrogen')
    const carbon = catalog.get('gemini-4-carbon')
    const argon = catalog.get('gemini-4-argon')

    expect(neon).toBeDefined()
    expect(neon.reasoning).toBe(true)
    expect(neon.contextWindow).toBe(1_048_576)
    expect(neon.maxTokens).toBe(65_536)
    expect(neon.input).toEqual(['text', 'image'])
    expect(getSupportedThinkingLevels(neon)).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(getSupportedThinkingLevels(hydrogen)).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(getSupportedThinkingLevels(carbon)).toEqual(['low', 'medium', 'high'])
    expect(getSupportedThinkingLevels(argon)).toEqual(['low', 'medium', 'high'])
  })

  it('手动声明 gemini-4-neon 时自动补齐内置思考等级、视觉输入与上下文窗口', () => {
    const route = resolveRouteModels({
      provider: 'google',
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      defaultContextWindow: 262_144,
      defaultMaxTokens: 32_768,
      defaultInput: ['text'],
    })
    const [resolvedNeon] = route.models
    expect(resolvedNeon.reasoning).toBe(true)
    expect(resolvedNeon.input).toEqual(['text', 'image'])
    expect(resolvedNeon.contextWindow).toBe(1_048_576)
    expect(getSupportedThinkingLevels(resolvedNeon)).toEqual(['low', 'medium', 'high', 'xhigh'])
  })

  it('支持协议清单包含 google-generative-ai', () => {
    expect(supportedProtocols()).toContain('google-generative-ai')
  })

  it('gemini-4-neon 启用 xhigh 时同时在 onPayload 与实际请求体透传 thinkingLevel=XHIGH', async () => {
    const googleProfile = resolveProfiles({ google: { apiKeyEnv: 'GOOGLE_API_KEY' } }).get('google')
    const neonModel = googleProfile.piProvider.getModels().find(item => item.id === 'gemini-4-neon')

    let sentUrl = ''
    let sentBody
    let hookPayload

    const fetchStub = vi.fn(async (input, init) => {
      sentUrl = String(input)
      sentBody = JSON.parse(String(init.body))
      return buildGeminiSseChunk([{ thought: true, text: '先核对思路' }, { text: '完成' }], {
        promptTokenCount: 10,
        candidatesTokenCount: 5,
        thoughtsTokenCount: 3,
        totalTokenCount: 18,
      })
    })

    const result = await googleProfile.piProvider
      .streamSimple(
        neonModel,
        { messages: [{ role: 'user', content: '测试 xhigh', timestamp: 1 }] },
        {
          apiKey: 'AIza-test-only-key',
          reasoning: 'xhigh',
          fetch: fetchStub,
          onPayload: payload => {
            hookPayload = payload
            return payload
          },
        },
      )
      .result()

    expect(result.stopReason).toBe('stop')
    expect(sentUrl).toContain('models/gemini-4-neon:streamGenerateContent')
    expect(hookPayload.config.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: 'XHIGH',
    })
    expect(sentBody.generationConfig.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: 'XHIGH',
    })
  })

  it('自定义 google-generative-ai 代理提供方同样透传 xhigh 思考配置', async () => {
    const proxyRoute = resolveRouteModels({
      provider: 'my-gemini-proxy',
      api: 'google-generative-ai',
      baseURL: 'https://gemini-proxy.example/v1beta',
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Proxy Gemini 4 Neon',
          contextWindow: 1_048_576,
          maxTokens: 65_536,
          input: ['text', 'image'],
          reasoningEfforts: { low: 'low', high: 'high', xhigh: 'xhigh' },
        },
      ],
      defaultContextWindow: 262_144,
      defaultMaxTokens: 32_768,
      defaultInput: ['text'],
    })
    const proxyProvider = buildProvider({
      provider: 'my-gemini-proxy',
      displayName: 'My Gemini Proxy',
      api: 'google-generative-ai',
      baseURL: 'https://gemini-proxy.example/v1beta',
      models: proxyRoute.models,
      namesCredential: true,
    })

    let sentBody
    const fetchStub = vi.fn(async (_input, init) => {
      sentBody = JSON.parse(String(init.body))
      return buildGeminiSseChunk([{ text: 'ok' }])
    })

    const result = await proxyProvider
      .streamSimple(
        proxyRoute.models[0],
        { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] },
        { apiKey: 'AIza-proxy-key', reasoning: 'xhigh', fetch: fetchStub },
      )
      .result()

    expect(result.stopReason).toBe('stop')
    expect(sentBody.generationConfig.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: 'XHIGH',
    })
  })
})

describe('Google AI Studio 在线模型发现与降级', () => {
  it('使用请求头传递密钥并分页查询 /v1beta/models，过滤非 generateContent 条目', async () => {
    const recordedCalls = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input, init) => {
        const url = String(input)
        recordedCalls.push({ url, headers: new Headers(init?.headers) })
        if (!url.includes('pageToken=')) {
          return Response.json({
            models: [
              {
                name: 'models/gemini-4-neon',
                displayName: 'Gemini 4 Neon',
                inputTokenLimit: 1_048_576,
                outputTokenLimit: 65_536,
                supportedGenerationMethods: ['generateContent', 'countTokens'],
              },
              {
                name: 'models/text-embedding-004',
                displayName: 'Text Embedding 004',
                inputTokenLimit: 2048,
                supportedGenerationMethods: ['embedContent'],
              },
            ],
            nextPageToken: 'page-2',
          })
        }
        return Response.json({
          models: [
            {
              name: 'models/gemini-4.5-future-preview',
              displayName: 'Gemini 4.5 Future Preview',
              inputTokenLimit: 2_000_000,
              outputTokenLimit: 131_072,
              supportedGenerationMethods: ['generateContent'],
            },
          ],
        })
      }),
    )

    const discovered = await discoverModels({
      provider: 'google',
      apiKey: 'AIza-test-live-key',
    })

    expect(recordedCalls).toHaveLength(2)
    expect(recordedCalls[0].url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
    )
    expect(recordedCalls[0].url).not.toContain('AIza-test-live-key')
    expect(recordedCalls[0].headers.get('x-goog-api-key')).toBe('AIza-test-live-key')
    expect(recordedCalls[1].url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=page-2',
    )
    expect(discovered).toEqual([
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        contextWindow: 1_048_576,
        maxTokens: 65_536,
        inputModalities: ['text', 'image'],
      },
      {
        id: 'gemini-4.5-future-preview',
        name: 'Gemini 4.5 Future Preview',
        contextWindow: 2_000_000,
        maxTokens: 131_072,
        inputModalities: ['text', 'image'],
      },
    ])
  })

  it('缺少凭据时静默回退随包内置目录且不触发网络请求', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const fallbackModels = await discoverModels({ provider: 'google' }, () => ({
      headers: undefined,
      resolveApiKey: async () => {
        throw new LlmError('missing key', 'MISSING_CREDENTIAL')
      },
    }))

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(fallbackModels.some(item => item.id === 'gemini-4-neon')).toBe(true)
  })

  it('上游返回 403 时抛出明确密钥校验错误', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"error":{"code":403}}', { status: 403 })),
    )

    await expect(discoverModels({ provider: 'google', apiKey: 'AIza-invalid' })).rejects.toThrow(
      'answered 403; check the API key',
    )
  })
})
