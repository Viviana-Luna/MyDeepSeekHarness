/**
 * 上下文压缩安全性与故障恢复单元测试（运行在 Vitest Node 进程）：
 * 验证通用摘要压缩与 ChatGPT 原生压缩在参数错误、网络抖动、用户取消、服务端过载、
 * 断线工具幂等恢复、上下文超限与运行时切换模型提供方时的状态一致性与防死循环保护。
 * 每个用例在 finally 块内释放 Cordis 上下文与适配器实例。
 */
import { zstdDecompressSync } from 'node:zlib'
import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import BasicCompaction from '../packages/compaction/compaction-basic/lib/index.js'
import NativeCompaction from '../packages/compaction/compaction-chatgpt/lib/index.js'
import AgentLoop from '../packages/core/agent-loop/lib/index.js'
import Agents, { installModelSelection } from '../packages/core/agent/lib/index.js'
import SessionStore from '../packages/core/session-store/lib/index.js'
import SystemPrompt from '../packages/core/system-prompt/lib/index.js'
import * as ToolRegistryNative from '../packages/core/tool-registry-native/lib/index.js'
import Tools, { defineTool } from '../packages/core/tools/lib/index.js'
import { ChatGPTAdapter, PROVIDER } from '../packages/llm/llm-chatgpt/lib/index.js'
import * as LlmRetry from '../packages/llm/llm-retry/lib/index.js'
import {
  LlmAdapter,
  LlmError,
  LlmRuntime,
  createUserMessage,
} from '../packages/llm/llm/lib/index.js'
import TokenMeter from '../packages/llm/token-meter/lib/index.js'
import SessionData from '../packages/session/session-data-persisted/lib/index.js'
import Projections from '../packages/session/session-projection/lib/index.js'

const makeUserInput = text =>
  createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

async function submitAndWait(agent, text) {
  agent.followup(makeUserInput(text))
  await agent.whenIdle()
}

const readEvents = agent => agent.session.snapshotEvents()
const readLastTurnReason = agent =>
  readEvents(agent).findLast(event => event.type === 'turn/end').data.reason

function appendBulkyHistory(agent) {
  for (let index = 0; index < 64; index += 1) {
    agent.session.append('user/message', makeUserInput(`历史${index}：${'history-'.repeat(180)}`), {
      surfaceOp: 'append',
    })
  }
}

function installPluginsInOrder(ctx, entries) {
  return entries.reduce(
    (chain, entry) =>
      chain.then(() =>
        Array.isArray(entry) ? ctx.plugin(entry[0], entry[1]).await() : ctx.plugin(entry).await(),
      ),
    Promise.resolve(),
  )
}

async function createCompactionHarness({
  engine: Engine,
  adapter,
  config = {},
  seed,
  provider = 'fixture',
}) {
  const ctx = new Context()
  await installPluginsInOrder(ctx, [
    LlmRuntime,
    SessionData,
    SessionStore,
    Projections,
    SystemPrompt,
    Tools,
    ToolRegistryNative,
    Agents,
    TokenMeter,
    [AgentLoop, { agents: [] }],
  ])

  if (Engine === NativeCompaction) {
    await ctx
      .plugin(innerCtx => {
        const service = new Service(innerCtx, 'chatgpt')
        service.enableNativeCompaction = () => innerCtx.effect(() => () => {})
      })
      .await()
  }

  ctx.llm.registerAdapter([provider], adapter)
  const engineFork = ctx.plugin(Engine, config)
  await engineFork.await()

  const handle = await ctx.agentLoop.createAgent(ctx, {
    sessionId: '隔离压缩验收',
    agentOptions: { provider, model: 'fixture-model' },
    ...(seed ? { seed } : {}),
  })
  return {
    ctx,
    agent: handle.agent,
    engineFork,
    dispose: () => ctx.fiber.dispose(),
  }
}

class StubSummaryAdapter extends LlmAdapter {
  calls = []
  failure

  async resolveModel(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: 80_000 } }
  }

  async *stream(options) {
    this.calls.push(options)
    if (options.purpose === 'compaction' && this.failure) throw this.failure
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'text', text: options.purpose ? '保留约束，继续验证。' : '已完成' },
    }
    yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function buildNativeSseResponse(withCompaction) {
  const items = [
    ...(withCompaction
      ? [{ type: 'compaction', id: 'checkpoint', encrypted_content: '隔离密文' }]
      : []),
    {
      type: 'message',
      id: 'answer',
      role: 'assistant',
      content: [{ type: 'output_text', text: '继续' }],
    },
  ]
  const events = [
    ...items.flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item },
      { type: 'response.output_item.done', output_index, item },
    ]),
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        output: items,
        usage: { input_tokens: withCompaction ? 395_000 : 200, output_tokens: 20 },
      },
    },
  ]
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function createNativeChatGptAdapter(fetchImpl) {
  return new ChatGPTAdapter({
    models: () => [
      { id: 'fixture-model', name: '隔离模型', contextWindow: 272_000, reasoningEfforts: [] },
    ],
    credential: async () => ({ accountId: 'fixture-account', accessToken: 'fixture-token' }),
    compactionThreshold: () => 217_600,
    fetch: fetchImpl,
  })
}

function shortenRetryBackoff(adapter) {
  const original = adapter.providerRetryPolicy()
  // 保留真实重试次数与错误分类，仅压缩隔离单测中的退避延迟。
  adapter.providerRetryPolicy = () => ({
    ...original,
    initialDelayMs: 1,
    maxDelayMs: 1,
    jitterRatio: 0,
  })
  return original
}

function stripLegacyCompactionFlag(seedEvents) {
  for (const event of seedEvents) {
    if (event.type !== 'assistant/message') continue
    for (const chunk of event.data.stream) {
      if (chunk.type === 'finish') delete chunk.contextCompaction
    }
  }
}

describe('压缩安全性、故障拦截与恢复策略', () => {
  it('确定性摘要错误阻断重复请求、保留用户输入并在修正配置后恢复', async () => {
    const adapter = new StubSummaryAdapter()
    adapter.failure = new LlmError('不支持输出上限', 'UNSUPPORTED_OPTION')
    let harness = await createCompactionHarness({ engine: BasicCompaction, adapter })

    try {
      appendBulkyHistory(harness.agent)
      await submitAndWait(harness.agent, '必须保留的新指令')
      expect(readLastTurnReason(harness.agent)).toMatchObject({
        kind: 'error',
        error: { code: 'UNSUPPORTED_OPTION' },
      })
      expect(adapter.calls).toHaveLength(1)
      expect(harness.agent.inbox.nextTurn.at(-1).content[0].text).toBe('必须保留的新指令')

      const persistedSeed = JSON.parse(JSON.stringify(readEvents(harness.agent)))
      await harness.dispose()

      harness = await createCompactionHarness({
        engine: BasicCompaction,
        adapter,
        seed: persistedSeed,
      })
      await submitAndWait(harness.agent, '恢复后继续')
      expect(adapter.calls).toHaveLength(1)
      expect(readLastTurnReason(harness.agent).error.code).toBe('COMPACTION_BLOCKED')

      await harness.engineFork.dispose()
      await harness.ctx.plugin(BasicCompaction, { maxTokens: null }).await()
      adapter.failure = undefined

      await submitAndWait(harness.agent, '配置已修正')
      expect(readLastTurnReason(harness.agent).kind).toBe('completed')
      expect(
        readEvents(harness.agent).some(
          event =>
            event.type === 'user/message' && event.data.content[0]?.text === '必须保留的新指令',
        ),
      ).toBe(true)
      expect(
        adapter.calls.some(call => call.purpose === 'compaction' && call.maxTokens === undefined),
      ).toBe(true)
    } finally {
      await harness.dispose()
    }
  })

  it('瞬态摘要错误允许冷却后恢复，其他提供方自动与手动压缩均保留原 maxTokens', async () => {
    const adapter = new StubSummaryAdapter()
    adapter.failure = new LlmError('网络暂时不可用', 'NETWORK')
    const harness = await createCompactionHarness({ engine: NativeCompaction, adapter })

    try {
      appendBulkyHistory(harness.agent)
      await submitAndWait(harness.agent, '继续')
      expect(adapter.calls).toHaveLength(1)

      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000)
      adapter.failure = undefined
      await submitAndWait(harness.agent, '连接已恢复')
      expect(readLastTurnReason(harness.agent).kind).toBe('completed')
      expect(
        adapter.calls
          .filter(call => call.purpose === 'compaction')
          .every(call => call.maxTokens === 65_536),
      ).toBe(true)

      appendBulkyHistory(harness.agent)
      const manualResult = await harness.ctx.compaction.compactNow(
        harness.agent,
        new AbortController().signal,
      )
      expect(manualResult.shadowedSeqs.length).toBeGreaterThan(0)
      expect(adapter.calls.at(-1).maxTokens).toBe(65_536)
    } finally {
      vi.restoreAllMocks()
      await harness.dispose()
    }
  })

  it('摘要进行中取消保留已领取输入、不提交摘要也不发起普通补全请求', async () => {
    const startedGate = Promise.withResolvers()
    class BlockingCompaction extends BasicCompaction {
      async summarize(_input, _agent, signal) {
        startedGate.resolve()
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        throw new LlmError('压缩已取消', 'ABORTED')
      }
    }

    const adapter = new StubSummaryAdapter()
    const harness = await createCompactionHarness({ engine: BlockingCompaction, adapter })
    try {
      appendBulkyHistory(harness.agent)
      harness.agent.followup(makeUserInput('取消后不能丢失'))
      await startedGate.promise

      harness.agent.cancel({ kind: 'user' }, { keepInbox: true })
      await harness.agent.whenIdle()

      expect(readLastTurnReason(harness.agent).kind).toBe('aborted')
      expect(adapter.calls).toHaveLength(0)
      expect(readEvents(harness.agent).some(event => event.type === 'compaction/summary')).toBe(
        false,
      )
      expect(harness.agent.inbox.nextTurn.at(-1).content[0].text).toBe('取消后不能丢失')
    } finally {
      await harness.dispose()
    }
  })

  it('原生压缩跳过通用摘要，重启后从检查点续跑并在收到有效用量前保持 awaitingUsage', async () => {
    const sentRequests = []
    const adapter = createNativeChatGptAdapter(async (_url, init) => {
      sentRequests.push(JSON.parse(zstdDecompressSync(init.body).toString()))
      return buildNativeSseResponse(sentRequests.length === 1)
    })
    let harness = await createCompactionHarness({
      engine: NativeCompaction,
      adapter,
      provider: PROVIDER,
    })

    try {
      await submitAndWait(harness.agent, 'x'.repeat(1_580_000))
      expect(sentRequests).toHaveLength(1)
      expect(sentRequests[0].context_management).toEqual([
        { type: 'compaction', compact_threshold: 217_600 },
      ])
      expect(sentRequests[0]).not.toHaveProperty('max_output_tokens')
      expect(readEvents(harness.agent).some(event => event.type === 'compaction/start')).toBe(false)
      expect(
        harness.ctx.sessionProjections.snapshot(harness.agent.session).values.contextPressure,
      ).toEqual({
        contextWindow: 272_000,
        nativeCompaction: true,
        awaitingUsage: true,
      })

      const savedSeed = JSON.parse(JSON.stringify(readEvents(harness.agent)))
      await harness.dispose()

      harness = await createCompactionHarness({
        engine: NativeCompaction,
        adapter,
        seed: savedSeed,
        provider: PROVIDER,
      })
      expect(
        harness.ctx.sessionProjections.snapshot(harness.agent.session).values.contextPressure
          .awaitingUsage,
      ).toBe(true)

      await submitAndWait(harness.agent, '继续核对')
      expect(sentRequests[1].input[0].type).toBe('compaction')
      expect(JSON.stringify(sentRequests[1]).length).toBeLessThan(10_000)

      const updatedPressure = harness.ctx.sessionProjections.snapshot(harness.agent.session).values
        .contextPressure
      expect(updatedPressure.nativeCompaction).toBe(true)
      expect(updatedPressure.awaitingUsage).toBeUndefined()
      expect(updatedPressure.projectedTokens).toBeLessThan(1000)
      expect(JSON.stringify(readEvents(harness.agent))).toContain('x'.repeat(10_000))
    } finally {
      await harness.dispose()
      adapter.dispose()
    }
  })

  it('缺少公开标记的旧检查点依然保持 awaitingUsage，且失败响应不会污染用量读数', async () => {
    const adapter = createNativeChatGptAdapter(async () => buildNativeSseResponse(true))
    let harness = await createCompactionHarness({
      engine: NativeCompaction,
      adapter,
      provider: PROVIDER,
    })

    try {
      await submitAndWait(harness.agent, '隔离旧日志')
      const legacySeed = JSON.parse(JSON.stringify(readEvents(harness.agent)))
      stripLegacyCompactionFlag(legacySeed)
      await harness.dispose()

      const overloadedAdapter = createNativeChatGptAdapter(
        async () =>
          new Response(
            'data: {"type":"response.failed","response":{"error":{"code":"server_is_overloaded"},"usage":{"input_tokens":395000,"output_tokens":0}}}\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          ),
      )
      harness = await createCompactionHarness({
        engine: NativeCompaction,
        adapter: overloadedAdapter,
        seed: legacySeed,
        provider: PROVIDER,
      })

      try {
        expect(
          harness.ctx.sessionProjections.snapshot(harness.agent.session).values.contextPressure
            .awaitingUsage,
        ).toBe(true)
        await submitAndWait(harness.agent, '暂时不可用')
        const pressure = harness.ctx.sessionProjections.snapshot(harness.agent.session).values
          .contextPressure
        expect(pressure).toMatchObject({ awaitingUsage: true, nativeCompaction: true })
        expect(pressure).not.toHaveProperty('projectedTokens')
      } finally {
        overloadedAdapter.dispose()
      }
    } finally {
      await harness.dispose()
      adapter.dispose()
    }
  })

  it('服务端过载按有限重试执行并在后续恢复，不被归类为参数错误', async () => {
    let isOverloaded = true
    const fetchSpy = vi.fn(async () =>
      isOverloaded
        ? new Response(
            'data: {"type":"response.failed","response":{"error":{"code":"server_is_overloaded"}}}\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          )
        : buildNativeSseResponse(false),
    )

    const adapter = createNativeChatGptAdapter(fetchSpy)
    const retryPolicy = shortenRetryBackoff(adapter)
    expect(retryPolicy).toMatchObject({ maxRetries: 5 })
    expect(retryPolicy.retryableCodes).toContain('server_is_overloaded')

    const harness = await createCompactionHarness({
      engine: NativeCompaction,
      adapter,
      provider: PROVIDER,
    })
    try {
      await harness.ctx.plugin(LlmRetry, {}).await()
      await submitAndWait(harness.agent, '保留本轮输入')
      expect(fetchSpy).toHaveBeenCalledTimes(6)
      expect(readEvents(harness.agent).filter(event => event.type === 'llm/retry')).toHaveLength(5)
      expect(readLastTurnReason(harness.agent).error).toMatchObject({
        code: 'server_is_overloaded',
      })
      expect(readLastTurnReason(harness.agent).error.message).toContain('服务端暂时过载')

      isOverloaded = false
      await submitAndWait(harness.agent, '稍后继续')
      expect(readLastTurnReason(harness.agent).kind).toBe('completed')
      expect(fetchSpy).toHaveBeenCalledTimes(7)
    } finally {
      await harness.dispose()
      adapter.dispose()
    }
  })

  it('连续网络断线与半截工具流后成功恢复，已落地的副作用工具仅执行一次', async () => {
    let fetchAttempt = 0
    let toolExecutions = 0
    const writeCall = {
      type: 'function_call',
      namespace: 'mydsh',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'diagnostic_write',
      arguments: '{}',
    }

    const adapter = createNativeChatGptAdapter(async (_url, init) => {
      const decoded = JSON.parse(zstdDecompressSync(init.body).toString())
      expect(new Headers(init.headers).get('content-encoding')).toBe('zstd')
      fetchAttempt += 1

      if (fetchAttempt === 1) {
        const events = [
          { type: 'response.output_item.added', output_index: 0, item: writeCall },
          { type: 'response.output_item.done', output_index: 0, item: writeCall },
          { type: 'response.completed', response: { status: 'completed', output: [writeCall] } },
        ]
        return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' },
        })
      }

      expect(decoded.input).toContainEqual({
        type: 'function_call_output',
        call_id: 'call_1',
        output: '已完成',
      })
      if (fetchAttempt === 3) {
        const truncated = {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...writeCall, id: 'fc_incomplete' },
        }
        return new Response(`data: ${JSON.stringify(truncated)}\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (fetchAttempt < 5) {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
        })
      }
      return buildNativeSseResponse(false)
    })
    shortenRetryBackoff(adapter)

    const harness = await createCompactionHarness({
      engine: BasicCompaction,
      adapter,
      config: { maxTokens: null },
      provider: PROVIDER,
    })
    try {
      await harness.ctx.plugin(LlmRetry, {}).await()
      harness.ctx.tools.register(
        defineTool({
          name: 'diagnostic_write',
          description: '仅增加隔离内存计数',
          parameters: {},
          output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: '已完成' }] },
          async execute() {
            toolExecutions += 1
            return { done: true }
          },
        }),
      )

      appendBulkyHistory(harness.agent)
      await submitAndWait(harness.agent, '执行一次计数，断线恢复后继续完成')
      expect(readLastTurnReason(harness.agent).kind).toBe('completed')
      expect({ calls: fetchAttempt, writes: toolExecutions }).toEqual({ calls: 5, writes: 1 })
      expect(
        readEvents(harness.agent)
          .filter(event => event.type === 'llm/retry')
          .map(event => event.data.failure.code),
      ).toEqual(['NETWORK', 'STREAM_CLOSED', 'NETWORK'])
    } finally {
      await harness.dispose()
      adapter.dispose()
    }
  })

  it('重试退避期间取消立即终止等待，不再发出第二次请求且记为 aborted', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
      })
    })
    const adapter = createNativeChatGptAdapter(fetchSpy)
    const basePolicy = adapter.providerRetryPolicy()
    adapter.providerRetryPolicy = () => ({
      ...basePolicy,
      initialDelayMs: 30_000,
      maxDelayMs: 30_000,
    })

    const harness = await createCompactionHarness({
      engine: BasicCompaction,
      adapter,
      config: { maxTokens: null },
      provider: PROVIDER,
    })
    try {
      await harness.ctx.plugin(LlmRetry, {}).await()
      harness.ctx.on('session/event', (_session, event) => {
        if (event.type === 'llm/retry') {
          queueMicrotask(() => harness.agent.cancel({ kind: 'user' }, { keepInbox: true }))
        }
      })

      await submitAndWait(harness.agent, '停止恢复')
      expect(readLastTurnReason(harness.agent).kind).toBe('aborted')
      expect(fetchSpy).toHaveBeenCalledOnce()
      expect(readEvents(harness.agent).some(event => event.type === 'llm/retry-started')).toBe(
        false,
      )
    } finally {
      await harness.dispose()
      adapter.dispose()
    }
  })

  it('超限拒绝后返回明确错误码，重开会话时不循环重发也不丢弃已有历史', async () => {
    const fetchSpy = vi.fn(async () =>
      Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 }),
    )
    const adapter = createNativeChatGptAdapter(fetchSpy)
    let harness = await createCompactionHarness({
      engine: NativeCompaction,
      adapter,
      provider: PROVIDER,
    })

    try {
      await submitAndWait(harness.agent, 'x'.repeat(1_580_000))
      expect(readLastTurnReason(harness.agent).error.code).toBe(
        'NATIVE_COMPACTION_CONTEXT_EXCEEDED',
      )

      const seed = JSON.parse(JSON.stringify(readEvents(harness.agent)))
      await harness.dispose()

      harness = await createCompactionHarness({
        engine: NativeCompaction,
        adapter,
        seed,
        provider: PROVIDER,
      })
      await submitAndWait(harness.agent, '不要丢弃结果')
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(readLastTurnReason(harness.agent).error.message).toContain('未重复发送')
      expect(JSON.stringify(readEvents(harness.agent))).toContain('x'.repeat(10_000))
    } finally {
      await harness.dispose()
      adapter.dispose()
    }
  })

  it('会话中途切换提供方后按新目标分流，切回通用提供方继续使用 65536 摘要上限', async () => {
    const summaryAdapter = new StubSummaryAdapter()
    const harness = await createCompactionHarness({
      engine: NativeCompaction,
      adapter: summaryAdapter,
    })
    const nativeChatGpt = createNativeChatGptAdapter(async () => buildNativeSseResponse(true))

    try {
      harness.ctx.llm.registerAdapter([PROVIDER], nativeChatGpt)
      await submitAndWait(harness.agent, '先使用其他提供方')
      appendBulkyHistory(harness.agent)

      const releaseSelection = installModelSelection(harness.agent.ctx)
      try {
        harness.agent.model.select({ provider: PROVIDER, model: 'fixture-model' })
        await submitAndWait(harness.agent, '切换后继续')
        expect(summaryAdapter.calls).toHaveLength(1)
        expect(readLastTurnReason(harness.agent).kind).toBe('completed')

        harness.agent.model.select({ provider: 'fixture', model: 'fixture-model' })
        appendBulkyHistory(harness.agent)
        await submitAndWait(harness.agent, '切回其他提供方继续')
        expect(readLastTurnReason(harness.agent).kind).toBe('completed')

        const compactionCalls = summaryAdapter.calls.filter(call => call.purpose === 'compaction')
        expect(compactionCalls).toHaveLength(1)
        expect(compactionCalls[0].maxTokens).toBe(65_536)
      } finally {
        releaseSelection()
      }
    } finally {
      await harness.dispose()
      nativeChatGpt.dispose()
    }
  })
})
