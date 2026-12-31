/**
 * 内置预设压缩装配与无上限摘要单元测试（运行在 Vitest Node 进程）：
 * 核对 standard、minimal、gpt-coding 预设中的 `@mydsh/compaction-chatgpt` 配置，
 * 验证 `maxTokens: null` 策略透传、模型级覆盖解析，以及无效配置与失败 SSE 的错误处理。
 * 测试内创建的 Cordis 容器与适配器均在 finally 块释放。
 */
import { readFile } from 'node:fs/promises'
import { zstdDecompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import {
  resolveConfig,
  resolveTargetPolicy,
} from '../packages/compaction/compaction-basic/lib/config.js'
import { BasicCompactionEngine } from '../packages/compaction/compaction-basic/lib/index.js'
import { summarizeWithLlm } from '../packages/compaction/compaction-basic/lib/summarizer.js'
import { ChatGPTAdapter, PROVIDER } from '../packages/llm/llm-chatgpt/lib/index.js'
import { LlmRuntime, createUserMessage } from '../packages/llm/llm/lib/index.js'

const TEST_MODEL = {
  id: 'fixture-gpt',
  name: '隔离 GPT',
  contextWindow: 128_000,
  reasoningEfforts: ['medium', 'high'],
}

const TEST_AGENT = {
  options: { provider: PROVIDER, model: TEST_MODEL.id },
  session: {
    id: 'fixture-session',
    requestHeader: () => undefined,
    toolHistory: () => undefined,
  },
}

const SAMPLE_SUMMARY_INPUT = {
  messages: [
    createUserMessage({
      content: [{ type: 'text', text: '保留公共接口；当前文件已经修改，下一步运行相关检查。' }],
      source: { kind: 'user' },
    }),
  ],
}

async function readCompactionPluginEntry(presetName) {
  const fileUrl = new URL(
    `../packages/preset/mydsh-presets/presets/${presetName}/agent.cordis.yml`,
    import.meta.url,
  )
  const rawYaml = await readFile(fileUrl, 'utf8')
  // 静态核对预设装配结构，不执行 YAML 中的 `!js` 平台条件表达式。
  const rows = parseYaml(rawYaml, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => ({ __jsExpr: value }) }],
  })
  return rows
    .find(entry => entry.id === 'compaction')
    .config.find(entry => entry.id === 'compaction-chatgpt')
}

function buildSummarySse(text) {
  const outputItem = {
    type: 'message',
    id: 'msg_summary',
    role: 'assistant',
    phase: 'final_answer',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: outputItem },
    { type: 'response.output_item.done', output_index: 0, item: outputItem },
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [outputItem],
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      },
    },
  ]
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('MyDSH 预设压缩装配与 maxTokens 策略', () => {
  it('standard 与 minimal 预设均启用 @mydsh/compaction-chatgpt 并保持 65536 摘要上限', async () => {
    const entries = await Promise.all(
      ['standard', 'minimal'].map(name => readCompactionPluginEntry(name)),
    )
    for (const pluginEntry of entries) {
      expect(pluginEntry.name).toBe('@mydsh/compaction-chatgpt')
      expect(resolveConfig(pluginEntry.config).maxTokens).toBe(65_536)
    }
  })

  it('gpt-coding 预设放开摘要硬上限，支持模型级策略覆盖并在 Responses 请求中省略 max_output_tokens', async () => {
    const pluginEntry = await readCompactionPluginEntry('gpt-coding')
    expect(pluginEntry.name).toBe('@mydsh/compaction-chatgpt')

    const parsedConfig = resolveConfig(BasicCompactionEngine.Config(pluginEntry.config))
    expect(parsedConfig.maxTokens).toBeNull()
    expect(resolveConfig().maxTokens).toBe(65_536)

    const target = { provider: PROVIDER, model: TEST_MODEL.id }
    expect(
      resolveTargetPolicy(
        resolveConfig({ maxTokens: 1000, modelPolicies: [{ ...target, maxTokens: null }] }),
        target,
      ).maxTokens,
    ).toBeNull()
    expect(
      resolveTargetPolicy(
        resolveConfig({ maxTokens: null, modelPolicies: [{ ...target, maxTokens: 2048 }] }),
        target,
      ).maxTokens,
    ).toBe(2048)

    const ctx = new Context()
    const capturedPayloads = []
    const adapter = new ChatGPTAdapter({
      models: () => [TEST_MODEL],
      credential: async () => ({ accountId: 'fixture-account', accessToken: 'fixture-token' }),
      fetch: async (url, init) => {
        expect(url).toBe('https://api.openai.com/v1/responses')
        expect(init.headers['content-encoding']).toBe('zstd')
        capturedPayloads.push(JSON.parse(zstdDecompressSync(init.body).toString('utf8')))
        return buildSummarySse('目标：保留公共接口。现状：文件已修改。下一步：运行相关检查。')
      },
    })

    try {
      await ctx.plugin(LlmRuntime).await()
      ctx.llm.registerAdapter([PROVIDER], adapter)

      const result = await summarizeWithLlm(
        ctx,
        parsedConfig,
        SAMPLE_SUMMARY_INPUT,
        TEST_AGENT,
        target,
        new AbortController().signal,
      )
      expect(result.summary).toEqual([
        { type: 'text', text: '目标：保留公共接口。现状：文件已修改。下一步：运行相关检查。' },
      ])
      expect(result).not.toHaveProperty('maxTokens')
      expect(capturedPayloads).toHaveLength(1)
      expect(capturedPayloads[0]).not.toHaveProperty('max_output_tokens')
      expect(capturedPayloads[0].input[0].content[0].text).toContain('保留公共接口')
      expect(result.usage.totalTokens).toBe(120)
    } finally {
      adapter.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('拒绝非法 maxTokens 配置并在摘要流报错时直接向上抛错', async () => {
    expect(() => resolveConfig({ maxTokens: 0 })).toThrow('maxTokens')

    const ctx = new Context()
    const adapter = new ChatGPTAdapter({
      models: () => [TEST_MODEL],
      credential: async () => ({ accountId: 'fixture-account', accessToken: 'fixture-token' }),
      fetch: async () =>
        new Response(
          'data: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}}\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    })

    try {
      await ctx.plugin(LlmRuntime).await()
      ctx.llm.registerAdapter([PROVIDER], adapter)
      await expect(
        summarizeWithLlm(
          ctx,
          resolveConfig({ maxTokens: null }),
          SAMPLE_SUMMARY_INPUT,
          TEST_AGENT,
          { provider: PROVIDER, model: TEST_MODEL.id },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'subscription_sharing_usage_limit_exceeded' })
    } finally {
      adapter.dispose()
      await ctx.fiber.dispose()
    }
  })
})
