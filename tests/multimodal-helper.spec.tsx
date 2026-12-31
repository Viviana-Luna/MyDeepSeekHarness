// @vitest-environment jsdom
/**
 * 多模态辅助路由回归测试：验证内置多模态辅助路由的 0-Token 硬隔离基准、纯文本模型三路识图补盲与缓存、
 * Gemini Native / OpenAI Images 生图与参考图修图闭环，以及设置页多模态配置筛选交互。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { MultimodalHelperService } from '../packages/llm/multimodal-helper/src/index.ts'
import type { MultimodalHelperConfig } from '../packages/llm/multimodal-helper/src/types.ts'
import { assertVisionModelForBrowser } from '../packages/automation/browser/src/screenshot-output.ts'
import { assertVisionModelForComputerUse } from '../packages/automation/computer-use/src/screenshot-output.ts'
import { parseSessionModels } from '../src/renderer/src/domain/session-controls.ts'
import { MultimodalHelperSection } from '../src/renderer/src/features/settings/MultimodalHelperSection.tsx'
import { parseHostModelCatalog } from '../src/renderer/src/features/settings/settings-model.ts'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5+kL8AAAAASUVORK5CYII='
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, 'base64')

function createMockAgent(id: string, route: { provider: string; model: string }, cwd = '/project') {
  const registeredTools = new Map<string, { readonly name: string }>()
  let currentRoute = { ...route }
  const appended: Array<{ type: string; data: unknown }> = []
  const agent = {
    id,
    options: { ...route },
    model: {
      current: () => ({ ...currentRoute }),
      setRoute: (next: { provider: string; model: string }) => {
        currentRoute = { ...next }
      },
    },
    session: {
      id,
      header: { cwd },
      requestHeader: () => ({ config: { ...currentRoute } }),
      snapshotEvents: () => [],
      append: (type: string, data: unknown) => {
        appended.push({ type, data })
      },
    },
    ctx: {
      tools: {
        register: (tool: { readonly name: string }) => {
          registeredTools.set(tool.name, tool)
          return () => {
            if (registeredTools.get(tool.name) === tool) registeredTools.delete(tool.name)
          }
        },
        getAll: () => [...registeredTools.values()],
        get: (name: string) => registeredTools.get(name),
      },
    },
  }
  return { agent, registeredTools, appended }
}

function createHelperHarness(options: {
  initialConfig: MultimodalHelperConfig
  modelModalities: Record<string, readonly ('text' | 'image')[]>
  visionStreamHandler?: (req: unknown) => AsyncIterable<unknown>
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
  providers?: Array<{
    provider: string
    settingsNs: string
    settingsPath: string[]
    baseURL?: string
    nativeAuth?: { env: string[] }
  }>
  settingsValues?: Record<string, Record<string, unknown>>
  credentials?: Record<string, string>
}) {
  let currentConfig = structuredClone(options.initialConfig)
  const storedImages = new Map<string, Uint8Array>()
  let saveCounter = 0
  const ctx = new Context()
  const agentsList: ReturnType<typeof createMockAgent>['agent'][] = []
  const cliBridgeTools = new Map<string, { readonly name: string }>()
  const mount = (key: string, value: unknown) => {
    ctx.provide(key)
    ctx.set(key, value)
  }

  mount('llm', {
    resolveModelInfo: async (provider: string, model: string) => ({
      provider,
      id: model,
      name: model,
      inputModalities: options.modelModalities[`${provider}/${model}`] ?? ['text'],
    }),
    listConfigurableProviders: () => options.providers ?? [],
    stream: (req: unknown) => {
      if (options.visionStreamHandler) return options.visionStreamHandler(req)
      return (async function* () {
        yield { type: 'text-delta' as const, index: 0, text: '画面包含主按钮与报错文本 TypeError' }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      })()
    },
  })
  mount('tools', {})
  mount('agents', {
    list: () => agentsList,
    get: (id: string) => agentsList.find(item => item.id === id),
    turnBoundaryOf: () => ({ openTurnStartSeq: 1, lastTurn: 1 }),
  })
  mount('attachments', {
    saveImage: async (input: { data: Uint8Array; mediaType: string; name?: string }) => {
      saveCounter += 1
      const hex = String(saveCounter).padStart(64, 'a')
      const attachmentId = `sha256:${hex}`
      storedImages.set(attachmentId, new Uint8Array(input.data))
      return {
        attachmentId,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 128,
        height: 128,
        name: input.name ?? `img-${String(saveCounter)}.png`,
      }
    },
    readImage: async (ref: { readonly attachmentId: string }) => ({
      data: storedImages.get(String(ref.attachmentId)) ?? TINY_PNG_BYTES,
    }),
  })
  mount('settings', {
    configure: () => () => {},
    describe: () =>
      Object.entries(options.settingsValues ?? {}).map(([ns, value]) => ({ ns, value })),
  })
  mount('credentials', {
    resolve: async (ref: string) => {
      const value = options.credentials?.[String(ref)]
      return value ? { value } : undefined
    },
  })
  mount('mydshCliBridge', {
    registerTool: (def: { readonly name: string }) => {
      cliBridgeTools.set(def.name, def)
      return () => {
        if (cliBridgeTools.get(def.name) === def) cliBridgeTools.delete(def.name)
      }
    },
  })

  const service = new MultimodalHelperService(
    ctx,
    {
      vision: { get: () => currentConfig.vision } as never,
      imageGeneration: { get: () => currentConfig.imageGeneration } as never,
    },
    { fetchImpl: options.fetchImpl },
  )

  return {
    ctx,
    service,
    agentsList,
    cliBridgeTools,
    storedImages,
    setConfig: async (next: MultimodalHelperConfig) => {
      currentConfig = structuredClone(next)
      await service.syncAllAgents()
    },
  }
}

afterEach(() => {
  cleanup()
})

describe('多模态辅助路由 0-Token 硬隔离与动态工具切换', () => {
  it('原生多模态主模型启用识图辅助时 0 字节 / 0 Token 工具增量，纯文本↔多模态切换动态增删无残留', async () => {
    const harness = createHelperHarness({
      initialConfig: {
        vision: { enabled: true, provider: 'google', model: 'gemini-3-flash' },
        imageGeneration: {
          enabled: false,
          provider: 'google',
          model: 'gemini-2.5-flash-image',
          protocol: 'gemini-native',
        },
      },
      modelModalities: {
        'deepseek-official/deepseek-flash': ['text', 'image'],
        'zhipu/glm-5.3': ['text'],
      },
    })

    const visionAgent = createMockAgent('sess-vision', {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
    const baselineSchemaBytes = Buffer.byteLength(
      JSON.stringify(visionAgent.agent.ctx.tools.getAll()),
      'utf8',
    )
    harness.agentsList.push(visionAgent.agent)
    await harness.service.syncAgentTools(visionAgent.agent as never)

    // 硬隔离基准断言：原生支持 image 的主模型绝不注入 inspect_image 或未启用的 generate_image。
    expect(visionAgent.registeredTools.has('inspect_image')).toBe(false)
    expect(visionAgent.registeredTools.has('generate_image')).toBe(false)
    expect(Buffer.byteLength(JSON.stringify(visionAgent.agent.ctx.tools.getAll()), 'utf8')).toBe(
      baselineSchemaBytes,
    )
    expect(harness.cliBridgeTools.has('generate_image')).toBe(false)

    // 切换至纯文本模型 GLM-5.3：立即挂载 inspect_image。
    visionAgent.agent.model.setRoute({ provider: 'zhipu', model: 'glm-5.3' })
    await harness.service.syncAgentTools(visionAgent.agent as never)
    expect(visionAgent.registeredTools.has('inspect_image')).toBe(true)
    expect(visionAgent.registeredTools.has('generate_image')).toBe(false)

    // 反向切回原生多模态模型：立即卸载 inspect_image，恢复 0 残留。
    visionAgent.agent.model.setRoute({ provider: 'deepseek-official', model: 'deepseek-flash' })
    await harness.service.syncAgentTools(visionAgent.agent as never)
    expect(visionAgent.registeredTools.has('inspect_image')).toBe(false)
    expect(Buffer.byteLength(JSON.stringify(visionAgent.agent.ctx.tools.getAll()), 'utf8')).toBe(
      baselineSchemaBytes,
    )

    // 动态启停生图辅助：仅启用时向 Agent 与 CLI 桥（media 域）挂载 generate_image。
    await harness.setConfig({
      vision: { enabled: true, provider: 'google', model: 'gemini-3-flash' },
      imageGeneration: {
        enabled: true,
        provider: 'google',
        model: 'gemini-2.5-flash-image',
        protocol: 'gemini-native',
      },
    })
    expect(visionAgent.registeredTools.has('generate_image')).toBe(true)
    expect(harness.cliBridgeTools.has('generate_image')).toBe(true)

    await harness.setConfig({
      vision: { enabled: true, provider: 'google', model: 'gemini-3-flash' },
      imageGeneration: {
        enabled: false,
        provider: 'google',
        model: 'gemini-2.5-flash-image',
        protocol: 'gemini-native',
      },
    })
    expect(visionAgent.registeredTools.has('generate_image')).toBe(false)
    expect(harness.cliBridgeTools.has('generate_image')).toBe(false)
  })

  it('纯文本模型图像转译按 attachmentId 缓存复用，并透明放行浏览器与桌面截图校验', async () => {
    const visionCalls = vi.fn()
    const harness = createHelperHarness({
      initialConfig: {
        vision: { enabled: true, provider: 'google', model: 'gemini-3-flash' },
        imageGeneration: {
          enabled: false,
          provider: '',
          model: '',
          protocol: 'gemini-native',
        },
      },
      modelModalities: {
        'zhipu/glm-5.3': ['text'],
        'google/gemini-3-flash': ['text', 'image'],
      },
      visionStreamHandler: req => {
        visionCalls(req)
        return (async function* () {
          yield {
            type: 'text-delta' as const,
            index: 0,
            text: '顶部有红色报错栏：EADDRINUSE :8080',
          }
          yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
        })()
      },
    })

    const ref = {
      attachmentId: `sha256:${'b'.repeat(64)}`,
      mediaType: 'image/png' as const,
      bytes: 120,
      width: 640,
      height: 480,
      name: 'error.png',
    }
    const originalMessage = {
      id: 'msg-1',
      role: 'user' as const,
      content: [
        { type: 'text' as const, text: '帮我看一下这个报错' },
        { type: 'image' as const, attachment: ref },
      ],
      source: { kind: 'user' as const },
    }

    const first = await harness.service.describeImagesForTextModel([originalMessage as never])
    const second = await harness.service.describeImagesForTextModel([originalMessage as never])
    // 同一 attachmentId 二次命中 LRU 缓存，不再重复调用视觉模型。
    expect(visionCalls).toHaveBeenCalledTimes(1)
    expect(first[0]?.content[1]?.type).toBe('text')
    const translatedBlock = first[0]?.content[1] as { text?: string } | undefined
    expect(translatedBlock?.text).toContain('EADDRINUSE :8080')
    expect(translatedBlock?.text).toContain(String(ref.attachmentId))
    expect(second[0]?.content[1]).toEqual(first[0]?.content[1])
    // 原始会话消息保持 ImageBlock 原样未改写。
    expect(originalMessage.content[1]?.type).toBe('image')

    // 浏览器与桌面截图视觉校验：纯文本模型在启用识图辅助时返回 'vision-helper' 而不是抛 MODEL_NO_VISION。
    const textAgent = createMockAgent('sess-text', { provider: 'zhipu', model: 'glm-5.3' })
    const exec = { agent: textAgent.agent, signal: new AbortController().signal } as never
    expect(await assertVisionModelForBrowser(harness.ctx, exec)).toBe('vision-helper')
    expect(await assertVisionModelForComputerUse(harness.ctx, exec)).toBe('vision-helper')

    // 关闭识图辅助后立即恢复原有 MODEL_NO_VISION 拒绝对齐。
    await harness.setConfig({
      vision: { enabled: false, provider: 'google', model: 'gemini-3-flash' },
      imageGeneration: { enabled: false, provider: '', model: '', protocol: 'gemini-native' },
    })
    await expect(assertVisionModelForBrowser(harness.ctx, exec)).rejects.toThrow('MODEL_NO_VISION')
    await expect(assertVisionModelForComputerUse(harness.ctx, exec)).rejects.toThrow(
      'MODEL_NO_VISION',
    )
  })
})

describe('Gemini Native / OpenAI Images 生图与参考图修图闭环', () => {
  it('支持 Gemini Native 文生图、项目内落盘与 deliverables/presented 交付，以及 OpenAI Images 参考图修图', async () => {
    const projectDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mydsh-mm-gen-')))
    const refFile = join(projectDir, 'ref.png')
    writeFileSync(refFile, TINY_PNG_BYTES)
    const calls: Array<{ url: string; init?: RequestInit | undefined }> = []
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (url.includes(':generateContent')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: '已按要求调整为暖光海报风格' },
                    { inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          data: [{ b64_json: TINY_PNG_BASE64, revised_prompt: 'edited version' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    try {
      const harness = createHelperHarness({
        initialConfig: {
          vision: { enabled: false, provider: '', model: '' },
          imageGeneration: {
            enabled: true,
            provider: 'google',
            model: 'gemini-2.5-flash-image',
            protocol: 'gemini-native',
          },
        },
        modelModalities: {},
        fetchImpl: mockFetch,
        providers: [
          {
            provider: 'google',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'google'],
            baseURL: 'https://generativelanguage.googleapis.com/v1beta',
          },
          {
            provider: 'openai',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'openai'],
            baseURL: 'https://api.openai.com/v1',
          },
        ],
        settingsValues: {
          'llm-pi-ai': {
            providers: {
              google: { apiKeyEnv: 'GEMINI_API_KEY' },
              openai: { apiKeyEnv: 'OPENAI_API_KEY' },
            },
          },
        },
        credentials: {
          GEMINI_API_KEY: 'test-gemini-key',
          OPENAI_API_KEY: 'test-openai-key',
        },
      })

      const agentHarness = createMockAgent(
        'sess-gen',
        { provider: 'deepseek-official', model: 'deepseek-flash' },
        projectDir,
      )
      const exec = {
        agent: agentHarness.agent,
        callId: 'call-gen-1',
        signal: new AbortController().signal,
      } as never

      const geminiResult = await harness.service.generateImage(
        {
          prompt: '生成赛博朋克玻璃海报',
          referenceImages: [refFile],
          aspectRatio: '16:9',
          outputPath: 'poster.png',
        },
        exec,
      )
      expect(geminiResult.path).toBe(join(projectDir, 'poster.png'))
      expect(readFileSync(join(projectDir, 'poster.png')).byteLength).toBe(
        TINY_PNG_BYTES.byteLength,
      )
      expect(geminiResult.markdown).toContain('file://')
      expect(geminiResult.caption).toContain('暖光海报风格')
      expect(agentHarness.appended).toHaveLength(1)
      expect(agentHarness.appended[0]?.type).toBe('deliverables/presented')
      expect(calls[0]?.url).toContain('gemini-2.5-flash-image:generateContent')

      // 越出项目目录的 output_path 必须被拦截。
      await expect(
        harness.service.generateImage({ prompt: 'test', outputPath: '../escape.png' }, exec),
      ).rejects.toThrow('output_path 必须位于当前项目目录内')

      // 切换至 OpenAI Images 协议并带参考图触发 /images/edits FormData 路径。
      await harness.setConfig({
        vision: { enabled: false, provider: '', model: '' },
        imageGeneration: {
          enabled: true,
          provider: 'openai',
          model: 'gpt-image-1',
          protocol: 'openai-images',
        },
      })
      const openaiEdit = await harness.service.generateImage(
        { prompt: '把背景改成深蓝色', referenceImages: [refFile], aspectRatio: '1:1' },
        exec,
      )
      expect(openaiEdit.image.attachmentId).toMatch(/^sha256:/u)
      expect(calls.at(-1)?.url).toBe('https://api.openai.com/v1/images/edits')
      expect(calls.at(-1)?.init?.body).toBeInstanceOf(FormData)
    } finally {
      rmSync(projectDir, { recursive: true, force: true })
    }
  })
})

describe('模型模态透传与设置页多模态辅助卡片', () => {
  it('模型目录正确透传 inputModalities，且识图下拉框仅列出支持图像输入的模型', () => {
    const rawCatalog = {
      default: { provider: 'zhipu', model: 'glm-5.3' },
      routableProviders: ['zhipu', 'google'],
      groups: [
        {
          id: 'zhipu',
          name: '智谱',
          models: [{ id: 'glm-5.3', name: 'GLM-5.3', inputModalities: ['text'] }],
        },
        {
          id: 'google',
          name: 'Google',
          models: [
            { id: 'gemini-3-flash', name: 'Gemini 3 Flash', inputModalities: ['text', 'image'] },
          ],
        },
      ],
      failures: [],
    }
    const sessionModels = parseSessionModels(rawCatalog)
    const hostCatalog = parseHostModelCatalog(rawCatalog)
    expect(sessionModels?.groups[0]?.models[0]?.inputModalities).toEqual(['text'])
    expect(sessionModels?.groups[1]?.models[0]?.inputModalities).toEqual(['text', 'image'])
    expect(hostCatalog?.groups[1]?.models[0]?.inputModalities).toEqual(['text', 'image'])

    const mutate = vi.fn(async () => true)
    render(
      <MultimodalHelperSection
        document={{
          writable: true,
          hasDocument: true,
          namespaces: [
            {
              ns: 'multimodal-helper',
              schema: {},
              value: {
                vision: { enabled: false, provider: '', model: '' },
                imageGeneration: {
                  enabled: false,
                  provider: 'google',
                  model: 'gemini-2.5-flash-image',
                  protocol: 'gemini-native',
                },
              },
              applies: 'live',
              secrets: [],
              revision: 1,
            },
          ],
        }}
        groups={hostCatalog!.groups}
        configuredProviders={[
          {
            provider: 'google',
            displayName: 'Google',
            settingsNs: 'llm-pi-ai',
            settingsPath: ['providers', 'google'],
            active: true,
          },
        ]}
        saving={null}
        mutate={mutate}
      />,
    )

    expect(screen.getByText('多模态辅助（识图补盲 & 生图/修图）')).toBeTruthy()
    expect(screen.getByText(/原生多模态模型 100% 旁路/)).toBeTruthy()
    fireEvent.click(screen.getByRole('switch', { name: '启用纯文本模型识图补盲' }))
    expect(mutate).toHaveBeenCalledWith(
      'multimodal-helper',
      [{ op: 'set', path: ['vision'], value: { enabled: true, provider: '', model: '' } }],
      'multimodal-vision',
    )
    fireEvent.click(screen.getByRole('switch', { name: '启用生图与参考图修图' }))
    expect(mutate).toHaveBeenCalledWith(
      'multimodal-helper',
      [
        {
          op: 'set',
          path: ['imageGeneration'],
          value: {
            enabled: true,
            provider: 'google',
            model: 'gemini-2.5-flash-image',
            protocol: 'gemini-native',
          },
        },
      ],
      'multimodal-image-gen',
    )
  })

  it('loader/volatile-update 热更新后立即清空识图缓存并重新同步 Agent 动态工具，且拦截纯文本识图模型自递归', async () => {
    const streamCalls = vi.fn()
    const harness = createHelperHarness({
      initialConfig: {
        vision: { enabled: false, provider: '', model: '' },
        imageGeneration: { enabled: false, provider: '', model: '', protocol: 'gemini-native' },
      },
      modelModalities: {
        'opencode-go/glm-5.3': ['text'],
        'opencode-go/hy4-flash': ['text', 'image'],
      },
      visionStreamHandler: req => {
        streamCalls(req)
        return (async function* () {
          yield { type: 'text-delta' as const, index: 0, text: '热更新后的识图描述' }
          yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
        })()
      },
    })
    const { agent, registeredTools } = createMockAgent('agent-volatile', {
      provider: 'opencode-go',
      model: 'glm-5.3',
    })
    harness.agentsList.push(agent)
    await harness.service.syncAllAgents()
    expect(registeredTools.has('inspect_image')).toBe(false)

    // 模拟 Loader volatile 热更新开启识图辅助。
    harness.setConfig({
      vision: { enabled: true, provider: 'opencode-go', model: 'hy4-flash' },
      imageGeneration: { enabled: false, provider: '', model: '', protocol: 'gemini-native' },
    })
    harness.ctx.emit('loader/volatile-update' as never, [['vision']] as never)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(harness.service.isVisionConfigured()).toBe(true)
    expect(registeredTools.has('inspect_image')).toBe(true)

    // 误将纯文本模型配作识图辅助模型时必须快速报错，不得再次进入 llm.stream 造成无限递归。
    harness.setConfig({
      vision: { enabled: true, provider: 'opencode-go', model: 'glm-5.3' },
      imageGeneration: { enabled: false, provider: '', model: '', protocol: 'gemini-native' },
    })
    await expect(
      harness.service.analyzeImages({
        images: [
          {
            attachmentId: `sha256:${'f'.repeat(64)}` as never,
            mediaType: 'image/png',
            bytes: TINY_PNG_BYTES.byteLength,
            width: 1,
            height: 1,
          },
        ],
      }),
    ).rejects.toThrow(/不支持图像输入/)
    expect(streamCalls).not.toHaveBeenCalled()

    // 恢复为视觉模型，验证透传主会话 sessionId 以及无上下文时自动兜底生成非空 sessionId（供 opencode-go 生成 x-opencode-session）。
    harness.setConfig({
      vision: { enabled: true, provider: 'opencode-go', model: 'hy4-flash' },
      imageGeneration: { enabled: false, provider: '', model: '', protocol: 'gemini-native' },
    })
    await harness.service.analyzeImages({
      images: [
        {
          attachmentId: `sha256:${'1'.repeat(64)}` as never,
          mediaType: 'image/png',
          bytes: TINY_PNG_BYTES.byteLength,
          width: 1,
          height: 1,
        },
      ],
      sessionId: 'session-opencode-123',
    })
    expect(streamCalls).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-opencode-123' }),
    )
    await harness.service.analyzeImages({
      images: [
        {
          attachmentId: `sha256:${'2'.repeat(64)}` as never,
          mediaType: 'image/png',
          bytes: TINY_PNG_BYTES.byteLength,
          width: 1,
          height: 1,
        },
      ],
    })
    const fallbackCall = streamCalls.mock.calls.at(-1)?.[0] as { sessionId?: string } | undefined
    expect(typeof fallbackCall?.sessionId).toBe('string')
    expect(fallbackCall?.sessionId?.startsWith('mydsh-vision-')).toBe(true)
  })
})
