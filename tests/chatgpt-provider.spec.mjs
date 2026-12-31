/**
 * ChatGPT 订阅提供方与 SIWC OAuth 协议单元测试（运行在 Vitest Node 进程）：
 * 验证分块 SSE 解析、加密推理与工具调用往返、桌面导出密文隔离、流中断释放、
 * 完整 SIWC 回调与 RSA-SHA256 ID Token 验签、令牌并发刷新、撤销/遗忘与 429 限流退避契约。
 * 每个用例在 afterEach/finally 中恢复全局 fetch 并释放 Cordis 容器与临时目录。
 */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as chatgpt from '../packages/llm/llm-chatgpt/lib/index.js'
import {
  LlmRuntime,
  ReasoningEffortId,
  ToolCallId,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '../packages/llm/llm/lib/index.js'
import { parseDesktopSessionFrame, publicSessionHistory } from '../src/shared/session-live.ts'
import {
  CHATGPT_FIXTURE_MODEL,
  assembleAll,
  buildChunkedSseResponse,
  createAccountContext,
  installSiwcServerMock,
  startSiwcLogin,
} from './helpers/chatgpt-siwc-fixture.mjs'

const STATIC_CREDENTIAL = { accountId: 'fixture-account', accessToken: 'fixture-token' }

const USER_PROMPT = createUserMessage({
  content: [{ type: 'text', text: '读取文件后继续检查' }],
  source: { kind: 'user' },
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ChatGPT 适配器流式协议与回放隔离', () => {
  it('完成分块 SSE、加密推理与工具往返，桌面出口脱敏密文，卸载后注销提供方', async () => {
    const ctx = new Context()
    const capturedBodies = []
    const cancelSpy = vi.fn()
    const firstTurnItems = [
      { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'fixture-ciphertext' },
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        phase: 'commentary',
        content: [{ type: 'output_text', text: '检查中文', annotations: [] }],
      },
      {
        type: 'function_call',
        namespace: 'mydsh',
        id: 'fc_1',
        call_id: 'call_1',
        name: 'read',
        arguments: '{"path":"README.md"}',
      },
    ]

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        expect(url).toBe('https://api.openai.com/v1/responses')
        const headers = new Headers(init.headers)
        expect(headers.get('originator')).toBe('mydsh')
        expect(headers.get('content-encoding')).toBe('zstd')
        expect(headers.get('user-agent')).toContain('mydsh-chatgpt/')
        expect(headers.get('authorization')).toBe('Bearer fixture-token')
        expect(headers.has('chatgpt-account-id')).toBe(false)

        capturedBodies.push(JSON.parse(zstdDecompressSync(init.body).toString()))
        const isFirst = capturedBodies.length === 1
        const reply = buildChunkedSseResponse(
          isFirst
            ? firstTurnItems
            : [
                {
                  type: 'message',
                  id: 'msg_2',
                  role: 'assistant',
                  phase: 'final_answer',
                  content: [{ type: 'output_text', text: '检查中文', annotations: [] }],
                },
              ],
          cancelSpy,
          isFirst ? [] : undefined,
        )
        // 真实订阅端偶尔省略 content-type 头，仍须按合法 SSE 完成后续轮次。
        if (!isFirst) reply.headers.delete('content-type')
        return reply
      }),
    )

    try {
      await ctx.plugin(LlmRuntime).await()
      const adapterFork = ctx.plugin({
        name: '独立协议验收',
        inject: ['llm'],
        apply(innerCtx) {
          const adapter = new chatgpt.ChatGPTAdapter({
            models: () => [CHATGPT_FIXTURE_MODEL],
            credential: async () => STATIC_CREDENTIAL,
          })
          innerCtx.llm.registerAdapter([chatgpt.PROVIDER], adapter)
          innerCtx.effect(() => () => adapter.dispose())
        },
      })
      await adapterFork.await()
      expect(ctx.llm.listProviders()).toEqual([{ id: chatgpt.PROVIDER, name: 'ChatGPT 订阅' }])

      const turnOne = await assembleAll(
        ctx.llm.stream({
          provider: chatgpt.PROVIDER,
          model: CHATGPT_FIXTURE_MODEL.id,
          messages: [USER_PROMPT],
          reasoningEffort: ReasoningEffortId('high'),
          tools: [{ name: 'read', description: '读取文件', parameters: { type: 'object' } }],
        }),
      )
      expect(turnOne.finish.kind).toBe('tool-calls')
      expect(turnOne.usage).toEqual({
        inputTokens: 60,
        cacheReadTokens: 30,
        cacheWriteTokens: 10,
        outputTokens: 20,
        reasoningTokens: 5,
        totalTokens: 120,
      })

      const assistantMsg = createAssistantMessage({
        content: turnOne.blocks(),
        source: {
          provider: chatgpt.PROVIDER,
          model: CHATGPT_FIXTURE_MODEL.id,
          replayState: turnOne.replayState,
        },
      })
      const clonedAssistant = JSON.parse(JSON.stringify(assistantMsg))

      const turnTwo = await assembleAll(
        ctx.llm.stream({
          provider: chatgpt.PROVIDER,
          model: CHATGPT_FIXTURE_MODEL.id,
          messages: [
            USER_PROMPT,
            clonedAssistant,
            createToolResultMessage({
              callId: ToolCallId('call_1'),
              isError: false,
              content: [{ type: 'text', text: '文件内容' }],
            }),
          ],
        }),
      )
      expect(turnTwo.finish.kind).toBe('stop')
      expect(capturedBodies[0]).toMatchObject({
        reasoning: { effort: 'high' },
        store: false,
        stream: true,
      })
      expect(capturedBodies[1]).not.toHaveProperty('reasoning')
      expect(capturedBodies[0].tools).toMatchObject([
        { type: 'namespace', name: 'mydsh', tools: [{ type: 'function', name: 'read' }] },
      ])
      expect(capturedBodies[1].input).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'reasoning', encrypted_content: 'fixture-ciphertext' }),
          expect.objectContaining({ type: 'message', phase: 'commentary' }),
          expect.objectContaining({
            type: 'function_call',
            namespace: 'mydsh',
            id: 'fc_1',
            call_id: 'call_1',
          }),
          { type: 'function_call_output', call_id: 'call_1', output: '文件内容' },
        ]),
      )

      const rawEvent = {
        type: 'assistant/message',
        seq: 4,
        time: 1,
        data: { message: clonedAssistant },
      }
      const historyPage = publicSessionHistory({
        records: [{ type: 'event', event: rawEvent }],
        hasMore: true,
      })
      const liveFrame = parseDesktopSessionFrame({
        type: 'session/event',
        sessionId: 'fixture',
        event: rawEvent,
      })
      expect(JSON.stringify([historyPage, liveFrame])).not.toContain('fixture-ciphertext')
      expect(JSON.stringify(rawEvent)).toContain('fixture-ciphertext')
      expect(liveFrame).toMatchObject({
        event: { seq: 4, data: { message: { content: assistantMsg.content } } },
      })
      expect(cancelSpy).toHaveBeenCalledTimes(2)

      await adapterFork.dispose()
      expect(ctx.llm.listProviders()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('截断工具流不提交完成块，dispose 立即中止挂起请求并释放底层 reader', async () => {
    const cancelSpy = vi.fn()
    let keepOpen = false
    let streamStarted = false

    const adapter = new chatgpt.ChatGPTAdapter({
      models: () => [CHATGPT_FIXTURE_MODEL],
      credential: async () => STATIC_CREDENTIAL,
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              streamStarted = true
              if (!keepOpen) {
                const incomplete =
                  'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read"}}\n\n'
                controller.enqueue(new TextEncoder().encode(incomplete))
                controller.close()
              }
            },
            cancel: cancelSpy,
          }),
        ),
    })

    const streamArgs = {
      provider: chatgpt.PROVIDER,
      model: CHATGPT_FIXTURE_MODEL.id,
      messages: [USER_PROMPT],
    }
    try {
      const emitted = []
      await expect(
        (async () => {
          for await (const chunk of adapter.stream(streamArgs)) {
            emitted.push(chunk)
          }
        })(),
      ).rejects.toMatchObject({ code: 'STREAM_CLOSED' })
      expect(emitted.some(c => c.type === 'finish' || c.type === 'block-end')).toBe(false)

      keepOpen = true
      streamStarted = false
      const pendingStream = assembleAll(adapter.stream(streamArgs))
      await vi.waitFor(() => expect(streamStarted).toBe(true))
      await new Promise(resolve => setTimeout(resolve, 0))

      adapter.dispose()
      await expect(pendingStream).rejects.toMatchObject({ code: 'ABORTED' })
      expect(cancelSpy).toHaveBeenCalledOnce()
    } finally {
      adapter.dispose()
    }
  })

  it('429 订阅限流关闭自动重试并透传服务端 retry-after 等待时长', async () => {
    const fetchSpy = vi.fn(async () =>
      Response.json({ detail: 'fixture-only' }, { status: 429, headers: { 'retry-after': '65' } }),
    )
    const adapter = new chatgpt.ChatGPTAdapter({
      models: () => [CHATGPT_FIXTURE_MODEL],
      credential: async () => STATIC_CREDENTIAL,
      fetch: fetchSpy,
    })

    try {
      const caught = await assembleAll(
        adapter.stream({
          provider: chatgpt.PROVIDER,
          model: CHATGPT_FIXTURE_MODEL.id,
          messages: [USER_PROMPT],
        }),
      ).catch(error => error)

      expect(caught).toMatchObject({
        code: 'RATE_LIMIT',
        failure: { status: 429, providerRetryAfterMs: 65_000 },
      })
      expect(caught.message).toContain('65 秒')
      expect(adapter.providerRetryPolicy().retryableCodes).not.toContain(caught.code)
      expect(adapter.providerRetryPolicy().maxRetries).toBe(5)
      expect(fetchSpy).toHaveBeenCalledOnce()
    } finally {
      adapter.dispose()
    }
  })
})

describe('ChatGPT SIWC 登录、刷新、断开与错误防护', () => {
  it('完成动态注册、RS256 验签、去重刷新、401 恢复，断开后保留注册并支持 forget 清除', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'mydsh-siwc-test-'))
    const mock = installSiwcServerMock()
    let ctx

    try {
      ctx = await createAccountContext(tempDir)
      mock.state.mode = 'exchange-failed'
      const initialLogin = await startSiwcLogin(ctx, mock)
      expect(initialLogin.authUrl.searchParams.get('client_id')).toBe('dynamic_agent_client')
      expect(initialLogin.authUrl.searchParams.get('agent_name_hint')).toBe('MyDSH')
      expect(initialLogin.authUrl.searchParams.get('ext_agent_host_id')).toMatch(/^urn:uuid:/)
      expect(initialLogin.authUrl.searchParams.get('redirect_uri')).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/,
      )

      await expect(ctx.chatgpt.connect(new AbortController().signal)).rejects.toMatchObject({
        code: 'ALREADY_IN_FLIGHT',
      })
      expect((await mock.deliverCallback(initialLogin.authUrl)).status).toBe(200)
      expect(await initialLogin.completion).toMatchObject({ connected: false, registered: true })
      expect((await ctx.credentials.readRecord(chatgpt.ACCOUNT_KEY)).payload).toEqual({
        kind: 'mydsh-siwc-pending',
        clientId: 'oaiapp_fixture',
      })

      mock.state.mode = 'valid'
      const secondLogin = await startSiwcLogin(ctx, mock)
      expect(secondLogin.authUrl.searchParams.get('client_id')).toBe('oaiapp_fixture')
      expect(secondLogin.authUrl.searchParams.has('agent_name_hint')).toBe(false)
      await mock.deliverCallback(secondLogin.authUrl)

      const connectedStatus = await secondLogin.completion
      expect(connectedStatus).toMatchObject({
        connected: true,
        registered: true,
        planEnabled: true,
        models: [{ id: CHATGPT_FIXTURE_MODEL.id }],
      })
      expect(JSON.stringify(connectedStatus)).not.toContain('fixture-private')
      expect(connectedStatus.needsPlanNotice).toBe(true)
      expect((await ctx.chatgpt.acknowledgePlanUse()).needsPlanNotice).toBe(false)
      if (process.platform !== 'win32') {
        expect((await stat(join(tempDir, 'credentials.yaml'))).mode & 0o777).toBe(0o600)
      }

      await ctx.credentials.modifyRecord(chatgpt.ACCOUNT_KEY, async current => ({
        ...current,
        payload: { ...current.payload, tokens: { ...current.payload.tokens, expiresAt: 1 } },
      }))
      await Promise.all([
        ctx.chatgpt.credential(new AbortController().signal),
        ctx.chatgpt.credential(new AbortController().signal),
      ])
      expect(mock.state.refreshes).toBe(1)

      const recovered = await assembleAll(
        ctx.llm.stream({
          provider: chatgpt.PROVIDER,
          model: CHATGPT_FIXTURE_MODEL.id,
          messages: [USER_PROMPT],
        }),
      )
      expect(recovered.finish.kind).toBe('stop')
      expect(mock.state.responses).toBe(2)
      expect(mock.state.refreshes).toBe(2)
      expect((await ctx.chatgpt.status()).needsPlanNotice).toBe(false)

      await ctx.chatgpt.disconnect()
      expect(mock.state.revokes).toBe(1)
      expect((await ctx.credentials.readRecord(chatgpt.ACCOUNT_KEY)).payload).not.toHaveProperty(
        'tokens',
      )
      expect(await ctx.llm.listModels(chatgpt.PROVIDER)).toEqual([])

      await ctx.fiber.dispose()
      ctx = await createAccountContext(tempDir)
      const relogin = await startSiwcLogin(ctx, mock)
      expect(relogin.authUrl.searchParams.get('client_id')).toBe('oaiapp_fixture')
      expect(relogin.authUrl.searchParams.get('ext_agent_host_id')).toBe(
        initialLogin.authUrl.searchParams.get('ext_agent_host_id'),
      )
      expect(relogin.authUrl.searchParams.has('agent_name_hint')).toBe(false)
      await mock.deliverCallback(relogin.authUrl)
      await relogin.completion

      await ctx.chatgpt.disconnect()
      await ctx.chatgpt.forget()
      expect(await ctx.credentials.readRecord(chatgpt.ACCOUNT_KEY)).toBeUndefined()
    } finally {
      await ctx?.fiber.dispose()
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('取消、伪造 state、错误 nonce、缺少订阅 scope 与刷新期断开均按安全边界处理', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'mydsh-siwc-test-'))
    const mock = installSiwcServerMock()
    let ctx

    try {
      ctx = await createAccountContext(tempDir)
      const canceled = await startSiwcLogin(ctx, mock)
      ctx.chatgpt.cancel()
      await canceled.completion
      await expect(mock.deliverCallback(canceled.authUrl)).rejects.toThrow()

      const badState = await startSiwcLogin(ctx, mock)
      expect((await mock.deliverCallback(badState.authUrl, 'wrong-state')).status).toBe(400)
      await badState.completion
      expect(await ctx.credentials.readRecord(chatgpt.ACCOUNT_KEY)).toBeUndefined()

      mock.state.mode = 'bad-nonce'
      const badNonce = await startSiwcLogin(ctx, mock)
      await mock.deliverCallback(badNonce.authUrl)
      await badNonce.completion
      expect((await ctx.credentials.readRecord(chatgpt.ACCOUNT_KEY)).payload).toEqual({
        kind: 'mydsh-siwc-pending',
        clientId: 'oaiapp_fixture',
      })

      mock.state.mode = 'identity-only'
      const noPlan = await startSiwcLogin(ctx, mock)
      await mock.deliverCallback(noPlan.authUrl)
      await noPlan.completion
      expect(await ctx.chatgpt.status()).toMatchObject({
        registered: true,
        planEnabled: false,
        connected: false,
        models: [],
      })
      expect(mock.state.catalogReads).toBe(0)
      expect(await ctx.chatgpt.credential(new AbortController().signal)).toBeUndefined()

      mock.state.mode = 'valid'
      const reconsent = await startSiwcLogin(ctx, mock)
      expect(reconsent.authUrl.searchParams.get('prompt')).toBe('consent')
      await mock.deliverCallback(reconsent.authUrl)
      await reconsent.completion

      const expiredRecord = await ctx.credentials.modifyRecord(chatgpt.ACCOUNT_KEY, async cur => ({
        ...cur,
        payload: { ...cur.payload, tokens: { ...cur.payload.tokens, expiresAt: 1 } },
      }))

      mock.state.mode = 'transient'
      await expect(ctx.chatgpt.credential(new AbortController().signal)).rejects.toMatchObject({
        code: 'NETWORK',
      })
      expect(await ctx.credentials.readRecord(chatgpt.ACCOUNT_KEY)).toEqual(expiredRecord)

      mock.state.mode = 'permanent'
      await expect(ctx.chatgpt.credential(new AbortController().signal)).rejects.toMatchObject({
        code: 'AUTH_REQUIRED',
      })
      expect((await ctx.credentials.readRecord(chatgpt.ACCOUNT_KEY)).payload).not.toHaveProperty(
        'tokens',
      )

      await ctx.credentials.modifyRecord(chatgpt.ACCOUNT_KEY, async () => expiredRecord)
      mock.state.mode = 'held'
      const pendingRefresh = ctx.chatgpt
        .credential(new AbortController().signal)
        .catch(error => error)
      await vi.waitFor(() => expect(mock.state.heldSignal).toBeTruthy())

      const disconnectPromise = ctx.chatgpt.disconnect()
      expect(mock.state.heldSignal.aborted).toBe(true)
      mock.state.releaseRefresh()
      await pendingRefresh
      await disconnectPromise
      expect((await ctx.credentials.readRecord(chatgpt.ACCOUNT_KEY)).payload).not.toHaveProperty(
        'tokens',
      )

      const disposedLogin = await startSiwcLogin(ctx, mock)
      await ctx.fiber.dispose()
      await disposedLogin.completion
      await expect(mock.deliverCallback(disposedLogin.authUrl)).rejects.toThrow()
    } finally {
      await ctx?.fiber.dispose()
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})
