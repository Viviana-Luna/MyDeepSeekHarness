/**
 * ChatGPT 订阅提供方与 SIWC OAuth 测试辅助夹具（运行在 Vitest Node 进程）：
 * 提供分块 SSE 响应构造、流组装、临时凭据容器装配，以及带 RSA-SHA256 签发/验签与
 * 故障模式切换的 SIWC 远端接口模拟桩。
 * 由调用测试在 afterEach 中调用 vi.unstubAllGlobals() 恢复全局 fetch。
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, vi } from 'vitest'
import { AuthorizationService } from '../../packages/credentials/authorization/lib/index.js'
import { LocalCredentialProvider } from '../../packages/credentials/credentials-local/lib/index.js'
import * as chatgpt from '../../packages/llm/llm-chatgpt/lib/index.js'
import { BlockAssembler, LlmRuntime } from '../../packages/llm/llm/lib/index.js'

/** ChatGPT 协议与 SIWC 测试共用的隔离模型规格。 */
export const CHATGPT_FIXTURE_MODEL = {
  id: 'fixture-gpt',
  name: '隔离 GPT',
  contextWindow: 128_000,
  reasoningEfforts: ['none', 'medium', 'high'],
}

const SAMPLE_USAGE = {
  input_tokens: 100,
  input_tokens_details: { cached_tokens: 30, cache_write_tokens: 10 },
  output_tokens: 20,
  output_tokens_details: { reasoning_tokens: 5 },
  total_tokens: 120,
}

const MODEL_CATALOG_PAYLOAD = {
  models: [
    {
      slug: CHATGPT_FIXTURE_MODEL.id,
      display_name: CHATGPT_FIXTURE_MODEL.name,
      context_window: CHATGPT_FIXTURE_MODEL.contextWindow,
      visibility: 'list',
      supported_reasoning_levels: CHATGPT_FIXTURE_MODEL.reasoningEfforts.map(effort => ({
        effort,
      })),
    },
  ],
}

const toBase64UrlJson = value => Buffer.from(JSON.stringify(value)).toString('base64url')

/**
 * 构造按 7 字节分片输出且在完成事件后保持连接开启的 SSE 响应，用于检验分块解码与流主动关闭。
 */
export function buildChunkedSseResponse(items, onCancel, completedOutput = items) {
  const events = items.flatMap((item, output_index) => [
    { type: 'response.output_item.added', output_index, item },
    ...(item.type === 'message'
      ? [{ type: 'response.output_text.delta', output_index, item_id: item.id, delta: '检查中文' }]
      : []),
    { type: 'response.output_item.done', output_index, item },
  ])
  events.push({
    type: 'response.completed',
    response: { status: 'completed', output: completedOutput, usage: SAMPLE_USAGE },
  })

  const rawBytes = new TextEncoder().encode(
    events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''),
  )
  let cursor = 0
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (cursor < rawBytes.length) {
          controller.enqueue(rawBytes.slice(cursor, cursor + 7))
          cursor += 7
        }
        // 完成事件之后有意保持流开启，以验证消费者主动取消并回收连接。
      },
      cancel: onCancel,
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

/** 消费完整 LLM 增量流并返回聚合后的 BlockAssembler 实例。 */
export async function assembleAll(stream) {
  const assembler = new BlockAssembler()
  for await (const chunk of stream) {
    assembler.push(chunk)
  }
  return assembler
}

/** 创建挂载 LlmRuntime、本地凭据存储、授权服务与 ChatGPT 插件的隔离 Cordis 上下文。 */
export async function createAccountContext(directory) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime).await()
  await ctx.plugin(LocalCredentialProvider, { path: join(directory, 'credentials.yaml') }).await()
  await ctx.plugin(AuthorizationService).await()
  await ctx.plugin(chatgpt).await()
  return ctx
}

/** 发起一次 SIWC 登录并等待本地回调地址与授权 URL 就绪。 */
export async function startSiwcLogin(ctx, mock) {
  const completion = ctx.chatgpt.connect(new AbortController().signal)
  await vi.waitFor(async () => expect((await ctx.chatgpt.status()).authorizationUrl).toBeTruthy())
  const authUrl = new URL((await ctx.chatgpt.status()).authorizationUrl)
  mock.state.authUrl = authUrl
  return { completion, authUrl }
}

function createIdTokenIssuer(state, privateKey) {
  return () => {
    const nonce =
      state.mode === 'bad-nonce' ? 'wrong-nonce' : state.authUrl.searchParams.get('nonce')
    const signingInput = `${toBase64UrlJson({ alg: 'RS256', kid: 'fixture-key' })}.${toBase64UrlJson(
      {
        iss: 'https://auth.openai.com',
        aud: 'oaiapp_fixture',
        sub: 'fixture-subject',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
        nonce,
      },
    )}`
    const signature = sign('RSA-SHA256', Buffer.from(signingInput), privateKey).toString(
      'base64url',
    )
    return `${signingInput}.${signature}`
  }
}

async function handleSiwcTokenRequest(init, state, issueIdToken) {
  const form = new URLSearchParams(init.body)
  const isRefresh = form.get('grant_type') === 'refresh_token'
  expect(form.get('client_id')).toBe('oaiapp_fixture')
  expect(form.get('resource')).toBe('https://api.openai.com/v1')

  if (isRefresh) {
    state.refreshes += 1
    if (state.mode === 'transient') {
      return Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
    }
    if (state.mode === 'permanent') {
      return Response.json({ error: 'invalid_grant' }, { status: 400 })
    }
    if (state.mode === 'held') {
      state.heldSignal = init.signal
      await new Promise(resolve => {
        state.releaseRefresh = resolve
      })
    }
  } else {
    const challenge = createHash('sha256').update(form.get('code_verifier')).digest('base64url')
    expect(challenge).toBe(state.authUrl.searchParams.get('code_challenge'))
    expect(form.get('redirect_uri')).toBe(state.authUrl.searchParams.get('redirect_uri'))
    if (state.mode === 'exchange-failed') {
      return Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
    }
  }

  const grantedScope =
    state.mode === 'identity-only'
      ? 'openid profile email'
      : 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'
  return Response.json({
    access_token: `fixture-private-access-${state.refreshes}`,
    refresh_token: `fixture-private-refresh-${state.refreshes}`,
    token_type: 'Bearer',
    expires_in: 3600,
    ...(isRefresh ? {} : { id_token: issueIdToken(), scope: grantedScope }),
  })
}

/**
 * 替换全局 fetch 以模拟 OpenAI OIDC/JWKS/Token/Revoke/Models/Responses 接口。
 * 调用方须在用例结束时通过 vi.unstubAllGlobals() 复原全局 fetch。
 */
export function installSiwcServerMock() {
  const nativeFetch = globalThis.fetch
  const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const state = {
    mode: 'valid',
    authUrl: null,
    refreshes: 0,
    responses: 0,
    revokes: 0,
    catalogReads: 0,
    heldSignal: null,
    releaseRefresh: null,
  }
  const issueIdToken = createIdTokenIssuer(state, keyPair.privateKey)

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init) => {
      const endpoint = String(url)
      expect(new Headers(init.headers).get('originator')).toBe('mydsh')
      expect(endpoint).not.toContain('backend-api')

      if (endpoint.endsWith('/.well-known/openid-configuration')) {
        return Response.json({
          issuer: 'https://auth.openai.com',
          jwks_uri: 'https://auth.openai.com/.well-known/jwks.json',
          revocation_endpoint: 'https://auth.openai.com/api/accounts/oauth/revoke',
        })
      }
      if (endpoint.endsWith('/.well-known/jwks.json')) {
        return Response.json({
          keys: [
            {
              ...keyPair.publicKey.export({ format: 'jwk' }),
              kid: 'fixture-key',
              alg: 'RS256',
              use: 'sig',
            },
          ],
        })
      }
      if (endpoint.endsWith('/oauth/revoke')) {
        state.revokes += 1
        expect(new URLSearchParams(init.body).get('client_id')).toBe('oaiapp_fixture')
        return new Response(null, { status: 200 })
      }
      if (endpoint.endsWith('/oauth/token')) {
        return handleSiwcTokenRequest(init, state, issueIdToken)
      }
      if (endpoint.endsWith('/responses')) {
        state.responses += 1
        if (state.responses === 1) return new Response(null, { status: 401 })
        return buildChunkedSseResponse(
          [
            {
              type: 'message',
              id: 'msg_recovered',
              role: 'assistant',
              phase: 'final_answer',
              content: [{ type: 'output_text', text: '检查中文', annotations: [] }],
            },
          ],
          () => {},
        )
      }
      expect(endpoint).toBe('https://api.openai.com/v1/models')
      state.catalogReads += 1
      return Response.json(MODEL_CATALOG_PAYLOAD)
    }),
  )

  return {
    state,
    deliverCallback: async (authUrl, overrideState = authUrl.searchParams.get('state')) => {
      const callbackUrl = new URL(authUrl.searchParams.get('redirect_uri'))
      callbackUrl.search = new URLSearchParams({
        code: 'fixture-code',
        state: overrideState,
        client_id: 'oaiapp_fixture',
      }).toString()
      return nativeFetch(callbackUrl)
    },
  }
}
