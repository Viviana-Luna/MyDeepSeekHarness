/**
 * 模型错误诊断投影与脱敏单元测试（运行在 Vitest Node 进程）：
 * 验证 ChatGPT 订阅提供方与通用提供方在 HTTP 故障、网络断连与 TLS 证书错误时，
 * 错误文案、状态码、请求 ID 与底层 cause 能直达会话错误卡片且自动隐藏凭据。
 * 每个用例在 finally 块内释放适配器与 Cordis 上下文。
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { ChatGPTAdapter, PROVIDER } from '../packages/llm/llm-chatgpt/lib/index.js'
import { mapStopReason } from '../packages/llm/llm-pi-ai/lib/stream.js'
import {
  BlockAssembler,
  LlmAdapter,
  LlmError,
  LlmRuntime,
  createUserMessage,
} from '../packages/llm/llm/lib/index.js'
import { projectConversation } from '../src/shared/session-projection.ts'

const ERROR_TEST_MODEL = {
  id: '错误验收',
  name: '错误验收',
  contextWindow: 128_000,
  reasoningEfforts: [],
}

const PROBE_MESSAGES = [
  createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续检查' }] }),
]

class StubOrdinaryAdapter extends LlmAdapter {
  thrownError

  async resolveModel(provider, id) {
    return { provider, id, name: id, context: { contextWindow: 128_000 } }
  }

  async *stream() {
    if (this.thrownError) throw this.thrownError
    yield {
      type: 'finish',
      reason: mapStopReason({
        stopReason: 'error',
        content: [],
        errorMessage: 'HTTP 502：上游模型暂不可用，api_key=ordinary-secret',
        usage: { input: 0, output: 0, totalTokens: 0 },
      }),
    }
  }
}

async function projectErrorCard(ctx, provider) {
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream({
    provider,
    model: ERROR_TEST_MODEL.id,
    messages: PROBE_MESSAGES,
  })) {
    assembler.push(chunk)
  }
  expect(assembler.finish.kind).toBe('error')
  const projected = projectConversation([
    {
      type: 'turn/end',
      seq: 1,
      time: 1,
      data: { turn: 1, reason: { kind: 'error', error: assembler.finish.failure } },
    },
  ])
  return projected[0]
}

describe('模型错误投影与敏感凭据脱敏', () => {
  it('订阅端与普通端错误卡片保留 HTTP 状态与请求标识，同时剔除访问令牌与 API Key', async () => {
    const ctx = new Context()
    const chatGptAdapter = new ChatGPTAdapter({
      models: () => [ERROR_TEST_MODEL],
      credential: async () => ({ accountId: 'fixture', accessToken: 'subscription-secret' }),
      fetch: async () =>
        Response.json(
          {
            error: {
              code: 'server_is_overloaded',
              message: '所选模型暂时满载：subscription-secret',
            },
          },
          { status: 503, headers: { 'x-request-id': 'request-fixture' } },
        ),
    })

    try {
      await ctx.plugin(LlmRuntime).await()
      ctx.llm.registerAdapter([PROVIDER], chatGptAdapter)
      ctx.llm.registerAdapter(['ordinary'], new StubOrdinaryAdapter())

      const subscriptionCard = await projectErrorCard(ctx, PROVIDER)
      expect(subscriptionCard).toMatchObject({ type: 'error', code: 'server_is_overloaded' })
      expect(subscriptionCard.message).toContain('所选模型暂时满载')
      expect(subscriptionCard.message).toContain('HTTP 503')
      expect(subscriptionCard.message).toContain('request-fixture')
      expect(subscriptionCard.message).not.toContain('subscription-secret')

      const ordinaryCard = await projectErrorCard(ctx, 'ordinary')
      expect(ordinaryCard).toMatchObject({ code: 'SERVER' })
      expect(ordinaryCard.message).toContain('HTTP 502：上游模型暂不可用')
      expect(ordinaryCard.message).not.toContain('ordinary-secret')
    } finally {
      chatGptAdapter.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('连接异常保留底层 cause 与错误码，TLS 证书错归类为不可重试，包装错误不丢失原因', async () => {
    const ctx = new Context()
    const ordinaryAdapter = new StubOrdinaryAdapter()
    const resetCause = Object.assign(new Error('连接被对端重置'), { code: 'ECONNRESET' })
    let activeCause = resetCause
    ordinaryAdapter.thrownError = new LlmError('模型请求失败', 'TRANSPORT', { cause: resetCause })

    const chatGptAdapter = new ChatGPTAdapter({
      models: () => [ERROR_TEST_MODEL],
      credential: async () => ({ accountId: 'fixture', accessToken: 'subscription-secret' }),
      fetch: async () => {
        throw new TypeError('fetch failed; Bearer subscription-secret', { cause: activeCause })
      },
    })

    try {
      await ctx.plugin(LlmRuntime).await()
      ctx.llm.registerAdapter([PROVIDER], chatGptAdapter)
      ctx.llm.registerAdapter(['ordinary'], ordinaryAdapter)

      const networkCard = await projectErrorCard(ctx, PROVIDER)
      expect(networkCard.message).toContain('连接被对端重置 (ECONNRESET)')
      expect(networkCard.message).not.toContain('subscription-secret')
      expect(networkCard.message).toContain('发送请求或等待响应失败')
      expect(networkCard.code).toBe('NETWORK')

      activeCause = Object.assign(new Error('证书主机名不匹配'), {
        code: 'ERR_TLS_CERT_ALTNAME_INVALID',
      })
      const certCard = await projectErrorCard(ctx, PROVIDER)
      expect(certCard.code).toBe('REQUEST_FAILED')
      expect(chatGptAdapter.providerRetryPolicy().retryableCodes).not.toContain(certCard.code)

      const ordinaryCard = await projectErrorCard(ctx, 'ordinary')
      expect(ordinaryCard).toMatchObject({
        code: 'TRANSPORT',
        message: '模型请求失败: 连接被对端重置 (ECONNRESET)',
      })
    } finally {
      chatGptAdapter.dispose()
      await ctx.fiber.dispose()
    }
  })
})
