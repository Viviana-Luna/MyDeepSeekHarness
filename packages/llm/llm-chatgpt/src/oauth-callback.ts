/**
 * SIWC 单次 OAuth 本地回环回调服务器：仅在授权期间临时绑定 `127.0.0.1` 随机端口与 `/auth/callback`。
 * 运行在后台 Runtime 进程；拥有临时 HTTP Server 与活跃连接，在完成、失败或取消时由 `finally` 彻底关闭。
 */
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { buildChatGPTError } from './protocol.ts'

const CALLBACK_PATH = '/auth/callback'
const LOOPBACK_HOST = '127.0.0.1'
const MAX_HEADER_BYTES = 16_384
const SOCKET_TIMEOUT_MS = 5000
const MAX_CODE_LENGTH = 8192
const MAX_CLIENT_ID_LENGTH = 512
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._:-]+$/u
const SINGLE_VALUE_PARAMS = ['state', 'code', 'client_id', 'error'] as const

/** 等待单次 OAuth 浏览器回调所需的参数。 */
export interface ReceiveAuthorizationOptions {
  signal: AbortSignal
  expectedState: string
  expectedClientId: string | undefined
  onReady: (redirectUri: string) => void
}

/** 校验通过后的 OAuth 回调结果。 */
export interface AuthorizationCallbackResult {
  code: string
  clientId: string
  redirectUri: string
}

function applySecurityHeaders(response: ServerResponse): void {
  response.setHeader('cache-control', 'no-store')
  response.setHeader('content-type', 'text/plain; charset=utf-8')
  response.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'")
  response.setHeader('referrer-policy', 'no-referrer')
}

function isAuthorizedCallbackRequest(
  request: IncomingMessage,
  parsedUrl: URL,
  expectedUrl: URL,
): boolean {
  // 强制复核 Host、来源、路径与远端回环地址，防止跨站或非预期路由触发回调。
  return (
    request.method === 'GET' &&
    request.headers.host === expectedUrl.host &&
    parsedUrl.origin === expectedUrl.origin &&
    parsedUrl.pathname === CALLBACK_PATH &&
    request.socket.remoteAddress === LOOPBACK_HOST
  )
}

function validateCallbackParams(
  params: URLSearchParams,
  expectedState: string,
  expectedClientId: string | undefined,
): { ok: true; code: string; clientId: string } | { ok: false; message: string } {
  const hasDuplicate = SINGLE_VALUE_PARAMS.some(key => params.getAll(key).length > 1)
  if (hasDuplicate || params.get('state') !== expectedState) {
    return { ok: false, message: '无法核对授权回调，请返回 MyDSH 重新连接' }
  }
  if (params.has('error')) {
    return { ok: false, message: '授权未获同意，请返回 MyDSH 重新连接' }
  }

  const code = params.get('code')
  const issuedClientId = params.get('client_id') ?? expectedClientId
  const isInvalidCode = !code || code.length > MAX_CODE_LENGTH
  const isInvalidClient =
    !issuedClientId ||
    issuedClientId.length > MAX_CLIENT_ID_LENGTH ||
    issuedClientId === 'dynamic_agent_client' ||
    !CLIENT_ID_PATTERN.test(issuedClientId) ||
    (expectedClientId !== undefined && issuedClientId !== expectedClientId)

  if (isInvalidCode || isInvalidClient) {
    return { ok: false, message: '授权码或客户端注册信息不匹配，请重新连接' }
  }
  return { ok: true, code, clientId: issuedClientId }
}

function listenLoopback(server: Server): Promise<string> {
  return new Promise<string>((resolveUri, rejectUri) => {
    server.once('error', rejectUri)
    server.listen(0, LOOPBACK_HOST, () => {
      server.removeListener('error', rejectUri)
      const address = server.address()
      if (!address || typeof address === 'string') {
        rejectUri(buildChatGPTError('无法建立本机授权回调', 'AUTH_REQUIRED'))
        return
      }
      resolveUri(`http://${LOOPBACK_HOST}:${address.port}${CALLBACK_PATH}`)
    })
  })
}

function shutdownServer(server: Server): Promise<void> {
  server.closeAllConnections()
  return new Promise<void>(resolveClose => {
    server.close(() => {
      resolveClose()
    })
  })
}

/**
 * 启动单次本地回环 HTTP 监听并等待浏览器回传 SIWC 授权码。
 * 回调只消费一次；无论成功、校验失败、外部取消还是超时，都会在返回前彻底关闭监听端口与连接。
 * @throws 取消/超时抛出 `ABORTED`，回调校验失败或绑定失败抛出 `AUTH_REQUIRED`。
 */
export async function receiveAuthorization(
  options: ReceiveAuthorizationOptions,
): Promise<AuthorizationCallbackResult> {
  const { signal, expectedState, expectedClientId, onReady } = options
  signal.throwIfAborted()

  let expectedUrl: URL | undefined
  let consumed = false
  const deferred = Promise.withResolvers<AuthorizationCallbackResult>()
  // 监听启动与通知阶段若提前取消，先挂接空消费防止产生未处理的 Promise 拒绝。
  void deferred.promise.catch(() => undefined)

  const server = createServer(
    {
      maxHeaderSize: MAX_HEADER_BYTES,
      requestTimeout: SOCKET_TIMEOUT_MS,
      headersTimeout: SOCKET_TIMEOUT_MS,
    },
    (request, response) => {
      applySecurityHeaders(response)
      if (!expectedUrl) {
        response.writeHead(503).end('授权回调尚未就绪')
        return
      }
      let parsedUrl: URL
      try {
        parsedUrl = new URL(request.url ?? '/', expectedUrl)
      } catch {
        response.writeHead(400).end('回调地址无效')
        return
      }
      if (!isAuthorizedCallbackRequest(request, parsedUrl, expectedUrl)) {
        response.writeHead(404).end('未找到授权回调')
        return
      }
      if (consumed) {
        response.writeHead(409).end('此授权回调已处理')
        return
      }
      consumed = true

      const validation = validateCallbackParams(
        parsedUrl.searchParams,
        expectedState,
        expectedClientId,
      )
      if (!validation.ok) {
        response.writeHead(400).end(validation.message)
        deferred.reject(buildChatGPTError(validation.message, 'AUTH_REQUIRED'))
        return
      }
      const redirectUri = expectedUrl.href
      response.end('已收到授权回调，请返回 MyDSH 查看连接结果。', () => {
        deferred.resolve({ code: validation.code, clientId: validation.clientId, redirectUri })
      })
    },
  )

  const onAbort = () => {
    deferred.reject(new LlmError('ChatGPT 授权已取消或超时', 'ABORTED'))
  }
  signal.addEventListener('abort', onAbort, { once: true })

  try {
    const redirectUri = await listenLoopback(server)
    signal.throwIfAborted()
    expectedUrl = new URL(redirectUri)
    onReady(redirectUri)
    return await deferred.promise
  } finally {
    signal.removeEventListener('abort', onAbort)
    await shutdownServer(server)
  }
}
