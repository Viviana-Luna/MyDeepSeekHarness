/**
 * Electron 主进程网络请求适配层：基于 `net.request` 实现标准 `fetch` 契约，
 * 在继承系统代理配置的同时支持 `redirect: 'manual'` 逐跳截获重定向，并负责在取消、
 * 异常或流结束时中止底层请求与移除 `AbortSignal` 监听。
 */

import {
  net,
  type ClientRequest,
  type ClientRequestConstructorOptions,
  type IncomingMessage,
} from 'electron'

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

/** 创建底层 Electron `ClientRequest` 的工厂函数类型。 */
export type ElectronRequestFactory = (options: ClientRequestConstructorOptions) => ClientRequest

interface ParsedFetchRequest {
  readonly url: string
  readonly method: string
  readonly redirect: 'follow' | 'error' | 'manual'
  readonly headers: Headers
  readonly signal: AbortSignal | undefined
}

interface ResponseBodyStreamOptions {
  readonly incoming: IncomingMessage
  readonly request: ClientRequest
  readonly onCleanup: () => void
  readonly bindStreamError: (fail: (error: unknown) => void) => void
}

interface RequestLifecycleState {
  isSettled: boolean
  failActiveStream: ((error: unknown) => void) | undefined
}

interface IncomingResponseResolution {
  readonly incoming: IncomingMessage
  readonly method: string
  readonly request: ClientRequest
  readonly state: RequestLifecycleState
  readonly cleanupSignal: () => void
  readonly resolve: (response: Response) => void
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  return new DOMException('请求已取消', 'AbortError')
}

function normalizeHeaders(rawHeaders: Record<string, string | string[]>): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(rawHeaders)) {
    const entries = Array.isArray(value) ? value : [value]
    for (const entry of entries) {
      try {
        headers.append(name, entry)
      } catch {
        // 忽略底层透传的非标准响应头，避免阻断正常更新流程。
      }
    }
  }
  return headers
}

function applyRequestHeaders(request: ClientRequest, headers: Headers): void {
  headers.forEach((value, name) => {
    request.setHeader(name, value)
  })
}

function parseFetchRequest(input: string | URL | Request, init?: RequestInit): ParsedFetchRequest {
  if (typeof input === 'string' || input instanceof URL) {
    return {
      url: typeof input === 'string' ? input : input.href,
      method: (init?.method ?? 'GET').toUpperCase(),
      redirect: init?.redirect ?? 'follow',
      headers: new Headers(init?.headers),
      signal: init?.signal ?? undefined,
    }
  }
  const mergedHeaders = new Headers(input.headers)
  if (init?.headers !== undefined) {
    new Headers(init.headers).forEach((value, name) => {
      mergedHeaders.set(name, value)
    })
  }
  return {
    url: input.url,
    method: (init?.method ?? input.method).toUpperCase(),
    redirect: init?.redirect ?? input.redirect,
    headers: mergedHeaders,
    signal: init?.signal ?? input.signal,
  }
}

function createResponseBodyStream(options: ResponseBodyStreamOptions): ReadableStream<Uint8Array> {
  const { incoming, request, onCleanup, bindStreamError } = options
  let isClosed = false

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const fail = (error: unknown) => {
        if (isClosed) return
        isClosed = true
        onCleanup()
        controller.error(error instanceof Error ? error : new Error(String(error)))
      }
      const close = () => {
        if (isClosed) return
        isClosed = true
        onCleanup()
        controller.close()
      }
      bindStreamError(fail)
      incoming.on('data', chunk => {
        if (!isClosed) controller.enqueue(new Uint8Array(chunk))
      })
      incoming.once('end', close)
      incoming.once('aborted', () => fail(new DOMException('响应流已中止', 'AbortError')))
      incoming.once('error', fail)
    },
    cancel() {
      if (isClosed) return
      isClosed = true
      onCleanup()
      request.abort()
    },
  })
}

function resolveIncomingResponse(options: IncomingResponseResolution): void {
  const { incoming, method, request, state, cleanupSignal, resolve } = options
  if (state.isSettled) return
  state.isSettled = true
  const headers = normalizeHeaders(incoming.headers)
  const status = incoming.statusCode
  const statusText = incoming.statusMessage
  if (method === 'HEAD' || NULL_BODY_STATUSES.has(status)) {
    cleanupSignal()
    resolve(new Response(null, { status, statusText, headers }))
    return
  }
  const body = createResponseBodyStream({
    incoming,
    request,
    onCleanup: cleanupSignal,
    bindStreamError: fail => {
      state.failActiveStream = fail
    },
  })
  resolve(new Response(body, { status, statusText, headers }))
}

async function executeElectronNetRequest(
  requestFactory: ElectronRequestFactory,
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const parsed = parseFetchRequest(input, init)
  if (parsed.signal?.aborted === true) {
    throw toAbortError(parsed.signal.reason)
  }

  return new Promise<Response>((resolve, reject) => {
    const state: RequestLifecycleState = { isSettled: false, failActiveStream: undefined }
    const request = requestFactory({
      url: parsed.url,
      method: parsed.method,
      redirect: parsed.redirect,
      bypassCustomProtocolHandlers: true,
      credentials: 'omit',
    })
    applyRequestHeaders(request, parsed.headers)

    const onAbort = () => {
      const abortError = toAbortError(parsed.signal?.reason)
      cleanupSignal()
      if (!state.isSettled) {
        state.isSettled = true
        request.abort()
        reject(abortError)
        return
      }
      state.failActiveStream?.(abortError)
      request.abort()
    }
    const cleanupSignal = () => {
      parsed.signal?.removeEventListener('abort', onAbort)
    }

    if (parsed.redirect === 'manual') {
      request.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
        if (state.isSettled) return
        state.isSettled = true
        cleanupSignal()
        const headers = normalizeHeaders(responseHeaders)
        if (redirectUrl !== '') headers.set('location', redirectUrl)
        const status = statusCode >= 200 && statusCode <= 599 ? statusCode : 302
        resolve(new Response(null, { status, headers }))
      })
    }

    request.on('response', incoming => {
      resolveIncomingResponse({
        incoming,
        method: parsed.method,
        request,
        state,
        cleanupSignal,
        resolve,
      })
    })

    request.on('error', error => {
      if (!state.isSettled) {
        state.isSettled = true
        cleanupSignal()
        reject(error)
        return
      }
      // redirect: 'manual' 不调用 followRedirect 时 Chromium 会触发 Redirect was cancelled，已结算且无活跃流时忽略。
      state.failActiveStream?.(error)
    })

    request.on('close', cleanupSignal)
    parsed.signal?.addEventListener('abort', onAbort, { once: true })
    request.end()
  })
}

/**
 * 创建基于 Electron `net.request` 的受控 `fetch` 实现。
 * 相比 `net.fetch`，该实现允许在 `redirect: 'manual'` 模式下截获 3xx 跳转头而不自动跟随。
 */
export function createElectronNetFetch(
  requestFactory: ElectronRequestFactory = options => net.request(options),
): typeof fetch {
  return (input, init) => executeElectronNetRequest(requestFactory, input, init)
}
