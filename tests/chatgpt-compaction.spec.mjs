/**
 * ChatGPT 原生压缩集成单元测试（运行在 Vitest Node 进程）：
 * 验证独立原生压缩插件装配、工具调用往返后的压缩检查点回放、桌面历史接口密文剥离、
 * 卸载与会话销毁后撤销策略，以及压缩流失败/账号切换时的检查点安全回退。
 * 每个用例在 finally 中释放 Cordis 上下文、全局变量桩与临时目录。
 */
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import NativeCompaction from '../packages/compaction/compaction-chatgpt/lib/index.js'
import SessionStore from '../packages/core/session-store/lib/index.js'
import { AuthorizationService } from '../packages/credentials/authorization/lib/index.js'
import { LocalCredentialProvider } from '../packages/credentials/credentials-local/lib/index.js'
import {
  ACCOUNT_KEY,
  ChatGPTAccount,
  ChatGPTAdapter,
  PROVIDER,
} from '../packages/llm/llm-chatgpt/lib/index.js'
import {
  BlockAssembler,
  LlmRuntime,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '../packages/llm/llm/lib/index.js'
import TokenMeter from '../packages/llm/token-meter/lib/index.js'
import SessionData from '../packages/session/session-data-persisted/lib/index.js'
import Projections from '../packages/session/session-projection/lib/index.js'
import { publicSessionHistory } from '../src/shared/session-live.ts'

const FIXTURE_MODEL = {
  id: 'fixture-gpt',
  name: '隔离 GPT',
  contextWindow: 128_000,
  reasoningEfforts: [],
}

const ANSWER_ITEM = {
  type: 'message',
  id: 'msg_answer',
  role: 'assistant',
  content: [{ type: 'output_text', text: '继续检查' }],
}

const makeCompactionItem = id => ({
  type: 'compaction',
  id,
  encrypted_content: `私有压缩-${id}`,
})

const makeUserMessage = text =>
  createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

function buildSseResponse(items, { failed = false } = {}) {
  const itemEvents = items.flatMap((item, output_index) => [
    { type: 'response.output_item.added', output_index, item },
    { type: 'response.output_item.done', output_index, item },
  ])
  const terminalEvent = failed
    ? {
        type: 'response.failed',
        response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } },
      }
    : { type: 'response.completed', response: { status: 'completed', output: items } }

  const body = [...itemEvents, terminalEvent]
    .map(event => `data: ${JSON.stringify(event)}\n\n`)
    .join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

async function collectAssembledStream(stream) {
  const assembler = new BlockAssembler()
  for await (const chunk of stream) {
    assembler.push(chunk)
  }
  return assembler
}

function registerPluginsInOrder(ctx, plugins) {
  return plugins.reduce(
    (chain, entry) =>
      chain.then(() =>
        Array.isArray(entry) ? ctx.plugin(entry[0], entry[1]).await() : ctx.plugin(entry).await(),
      ),
    Promise.resolve(),
  )
}

async function seedChatGptCredential(ctx) {
  const clientId = 'fixture-client'
  const subject = 'fixture-subject'
  const accountId = createHash('sha256')
    .update(JSON.stringify(['https://auth.openai.com', clientId, subject]))
    .digest('hex')

  await ctx.credentials.modifyRecord(ACCOUNT_KEY, async () => ({
    kind: 'grant',
    payload: {
      kind: 'mydsh-siwc',
      clientId,
      subject,
      accountId,
      scopes: ['chatgpt.tokens.use.direct', 'resource.invoke'],
      tokens: {
        accessToken: 'fixture-token',
        refreshToken: 'fixture-refresh',
        idToken: 'fixture-id',
        expiresAt: Date.now() + 3_600_000,
      },
    },
  }))
}

describe('ChatGPT 原生压缩检查点与隔离边界', () => {
  it('启用原生压缩、跨磁盘恢复工具往返、隐藏桌面密文并在释放后关闭压缩管理', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'mydsh-native-compact-'))
    const ctx = new Context()
    const capturedRequests = []
    const toolCallItem = {
      type: 'function_call',
      id: 'fc_read',
      call_id: 'call_read',
      namespace: 'mydsh',
      name: 'read',
      arguments: '{}',
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        if (String(url).endsWith('/models')) {
          return Response.json({
            models: [
              {
                slug: FIXTURE_MODEL.id,
                display_name: FIXTURE_MODEL.name,
                context_window: FIXTURE_MODEL.contextWindow,
                supported_reasoning_levels: [],
                visibility: 'list',
              },
            ],
          })
        }
        expect(url).toBe('https://api.openai.com/v1/responses')
        capturedRequests.push(JSON.parse(zstdDecompressSync(init.body).toString()))
        const outputItems =
          capturedRequests.length === 1
            ? [makeCompactionItem('old'), ANSWER_ITEM, makeCompactionItem('latest'), toolCallItem]
            : [ANSWER_ITEM]
        return buildSseResponse(outputItems)
      }),
    )

    try {
      await registerPluginsInOrder(ctx, [
        LlmRuntime,
        SessionData,
        SessionStore,
        Projections,
        TokenMeter,
        AuthorizationService,
        [LocalCredentialProvider, { path: join(tempDir, 'credentials.yaml'), watch: false }],
      ])
      await seedChatGptCredential(ctx)
      await ctx.plugin(ChatGPTAccount).await()
      await ctx.chatgpt.refresh(new AbortController().signal)

      const compactionFork = ctx.plugin(NativeCompaction, { maxTokens: null })
      await compactionFork.await()

      const requestOptions = {
        provider: PROVIDER,
        model: FIXTURE_MODEL.id,
        sessionId: 'fixture-session',
        messages: [
          createSystemMessage('保持公共接口', 'fixture'),
          makeUserMessage('需要保留的历史'),
        ],
      }
      const fakeAgent = {
        id: requestOptions.sessionId,
        options: requestOptions,
        model: { current: () => undefined },
        session: { requestHeader: () => undefined },
      }

      const runPreStep = () =>
        ctx.waterfall(
          'agent/pre-step',
          { agent: fakeAgent, signal: new AbortController().signal },
          async () => undefined,
        )

      await runPreStep()
      const firstTurn = await collectAssembledStream(ctx.llm.stream(requestOptions))
      expect(firstTurn.finish.kind).toBe('tool-calls')
      expect(capturedRequests[0].context_management).toEqual([
        { type: 'compaction', compact_threshold: 102_400 },
      ])

      const assistantMsg = createAssistantMessage({
        content: firstTurn.blocks(),
        source: { provider: PROVIDER, model: FIXTURE_MODEL.id, replayState: firstTurn.replayState },
      })
      const persistedEvent = {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: {
          message: assistantMsg,
          stream: [
            {
              type: 'chunk',
              time: 1,
              chunk: {
                type: 'finish',
                reason: firstTurn.finish,
                replayState: firstTurn.replayState,
              },
            },
          ],
        },
      }
      const historyFile = join(tempDir, 'history.json')
      await writeFile(historyFile, JSON.stringify(persistedEvent))
      const rehydrated = JSON.parse(await readFile(historyFile, 'utf8'))
      expect(JSON.stringify(publicSessionHistory({ records: [rehydrated] }))).not.toContain(
        '私有压缩',
      )

      const toolResult = createToolResultMessage({
        callId: 'call_read',
        content: [{ type: 'text', text: '文件已读取' }],
      })
      await collectAssembledStream(
        ctx.llm.stream({
          ...requestOptions,
          messages: [
            ...requestOptions.messages,
            rehydrated.data.message,
            toolResult,
            makeUserMessage('继续'),
          ],
        }),
      )
      expect(capturedRequests[1].instructions).toBe('保持公共接口')
      expect(capturedRequests[1].input).toEqual([
        makeCompactionItem('latest'),
        toolCallItem,
        { type: 'function_call_output', call_id: 'call_read', output: '文件已读取' },
        { role: 'user', content: [{ type: 'input_text', text: '继续' }] },
      ])
      expect(JSON.stringify(requestOptions.messages)).toContain('需要保留的历史')
      expect(() => ctx.compaction.compactNow(fakeAgent, new AbortController().signal)).toThrow(
        '尚未开放独立的手动压缩接口',
      )

      ctx.emit('agent/disposed', { agent: fakeAgent })
      await collectAssembledStream(ctx.llm.stream(requestOptions))
      expect(capturedRequests[2]).not.toHaveProperty('context_management')

      await runPreStep()
      await compactionFork.dispose()
      await collectAssembledStream(ctx.llm.stream(requestOptions))
      expect(capturedRequests[3]).not.toHaveProperty('context_management')
    } finally {
      await ctx.fiber.dispose()
      vi.unstubAllGlobals()
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('压缩流失败时不提交私有检查点，切换账号后回退发送原始历史而不携带旧密文', async () => {
    let activeCredential = { accountId: 'first', accessToken: 'fixture-token' }
    let shouldFail = true
    const sentPayloads = []

    const adapter = new ChatGPTAdapter({
      models: () => [FIXTURE_MODEL],
      credential: async () => activeCredential,
      fetch: async (_url, init) => {
        sentPayloads.push(JSON.parse(zstdDecompressSync(init.body).toString()))
        return buildSseResponse([makeCompactionItem('checkpoint'), ANSWER_ITEM], {
          failed: shouldFail,
        })
      },
    })

    const baseOptions = {
      provider: PROVIDER,
      model: FIXTURE_MODEL.id,
      messages: [makeUserMessage('原始约束')],
    }

    try {
      const failedAssembler = new BlockAssembler()
      await expect(
        (async () => {
          for await (const chunk of adapter.stream(baseOptions)) {
            failedAssembler.push(chunk)
          }
        })(),
      ).rejects.toMatchObject({ code: 'subscription_sharing_usage_limit_exceeded' })
      expect(failedAssembler.replayState).toBeUndefined()

      shouldFail = false
      const succeeded = await collectAssembledStream(adapter.stream(baseOptions))
      const assistantWithCheckpoint = createAssistantMessage({
        content: succeeded.blocks(),
        source: {
          provider: PROVIDER,
          model: FIXTURE_MODEL.id,
          replayState: succeeded.replayState,
        },
      })

      activeCredential = { accountId: 'second', accessToken: 'fixture-other-token' }
      await collectAssembledStream(
        adapter.stream({
          ...baseOptions,
          messages: [
            ...baseOptions.messages,
            assistantWithCheckpoint,
            makeUserMessage('换账号后继续'),
          ],
        }),
      )

      const lastInputJson = JSON.stringify(sentPayloads.at(-1).input)
      expect(lastInputJson).toContain('原始约束')
      expect(lastInputJson).not.toContain('私有压缩')
    } finally {
      adapter.dispose()
    }
  })
})
