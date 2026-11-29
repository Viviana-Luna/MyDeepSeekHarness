/**
 * Electron `net.request` 适配层单元测试：验证手动重定向截获与 `Redirect was cancelled` 吸收、
 * 空响应体状态码处理、分片流式读取、取消中止清理以及与受控 GitHub 请求助手的逐跳校验联调。
 */
import { EventEmitter } from 'node:events'
import type { ClientRequest, ClientRequestConstructorOptions, IncomingMessage } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { createElectronNetFetch } from '../src/main/updates/electron-net-fetch.ts'
import { fetchTrustedGitHubResource } from '../src/main/updates/github-fetch.ts'

interface FakeClientRequest extends EventEmitter {
  readonly options: ClientRequestConstructorOptions
  readonly headers: Record<string, string>
  setHeader: (name: string, value: string) => void
  followRedirect: ReturnType<typeof vi.fn>
  abort: ReturnType<typeof vi.fn>
  end: ReturnType<typeof vi.fn>
}

interface FakeIncomingMessage extends EventEmitter {
  statusCode: number
  statusMessage: string
  headers: Record<string, string | string[]>
}

function createFakeIncomingMessage(init: {
  statusCode: number
  statusMessage?: string
  headers?: Record<string, string | string[]>
}): IncomingMessage {
  const incoming = Object.assign(new EventEmitter(), {
    statusCode: init.statusCode,
    statusMessage: init.statusMessage ?? '',
    headers: init.headers ?? {},
  }) as FakeIncomingMessage
  return incoming as unknown as IncomingMessage
}

function createFakeRequest(
  options: ClientRequestConstructorOptions,
  onEnd: (request: FakeClientRequest) => void,
): FakeClientRequest {
  const request = Object.assign(new EventEmitter(), {
    options,
    headers: {} as Record<string, string>,
    setHeader: (name: string, value: string) => {
      request.headers[name.toLowerCase()] = value
    },
    followRedirect: vi.fn(),
    abort: vi.fn(() => {
      request.emit('abort')
      request.emit('close')
    }),
    end: vi.fn(() => {
      queueMicrotask(() => onEnd(request))
    }),
  }) as FakeClientRequest
  return request
}

describe('Electron net.request 适配层', () => {
  it('在 redirect: manual 下截获 302 响应，不调用 followRedirect 且吸收 Redirect was cancelled', async () => {
    const capturedRequests: FakeClientRequest[] = []
    const fetchImpl = createElectronNetFetch(options => {
      const request = createFakeRequest(options, current => {
        current.emit(
          'redirect',
          302,
          'HEAD',
          'https://release-assets.githubusercontent.com/pkg.exe',
          {
            location: ['https://release-assets.githubusercontent.com/pkg.exe'],
          },
        )
        current.emit('error', new Error('Redirect was cancelled'))
        current.emit('close')
      })
      capturedRequests.push(request)
      return request as unknown as ClientRequest
    })

    const response = await fetchImpl(
      'https://github.com/Viviana-Luna/MyDeepSeekHarness/releases/download/v1.0.0/app.exe',
      {
        method: 'HEAD',
        redirect: 'manual',
      },
    )

    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(
      'https://release-assets.githubusercontent.com/pkg.exe',
    )
    expect(capturedRequests).toHaveLength(1)
    expect(capturedRequests[0]?.followRedirect).not.toHaveBeenCalled()
  })

  it('HEAD 200 与 204 响应均返回空响应体并保留响应头', async () => {
    let index = 0
    const fetchImpl = createElectronNetFetch(
      options =>
        createFakeRequest(options, current => {
          index += 1
          if (index === 1) {
            current.emit(
              'response',
              createFakeIncomingMessage({
                statusCode: 200,
                statusMessage: 'OK',
                headers: { 'content-length': '2048' },
              }),
            )
            return
          }
          current.emit(
            'response',
            createFakeIncomingMessage({
              statusCode: 204,
              statusMessage: 'No Content',
            }),
          )
        }) as unknown as ClientRequest,
    )

    const headResponse = await fetchImpl('https://github.com/test/head', { method: 'HEAD' })
    expect(headResponse.status).toBe(200)
    expect(headResponse.body).toBeNull()
    expect(headResponse.headers.get('content-length')).toBe('2048')

    const noContentResponse = await fetchImpl('https://github.com/test/empty')
    expect(noContentResponse.status).toBe(204)
    expect(noContentResponse.body).toBeNull()
  })

  it('GET 200 正确流式读取多个分片直至 end', async () => {
    const fetchImpl = createElectronNetFetch(
      options =>
        createFakeRequest(options, current => {
          const incoming = createFakeIncomingMessage({
            statusCode: 200,
            statusMessage: 'OK',
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          })
          current.emit('response', incoming)
          queueMicrotask(() => {
            incoming.emit('data', Buffer.from('hello '))
            incoming.emit('data', Buffer.from('electron'))
            incoming.emit('end')
            current.emit('close')
          })
        }) as unknown as ClientRequest,
    )

    const response = await fetchImpl('https://github.com/test/stream')
    expect(response.status).toBe(200)
    await expect(response.text()).resolves.toBe('hello electron')
  })

  it('响应前中止、流读取中中止与主动 cancel 流均会中止底层请求', async () => {
    const created: FakeClientRequest[] = []
    let currentIncoming: FakeIncomingMessage | undefined
    let mode: 'pending' | 'streaming' = 'pending'

    const fetchImpl = createElectronNetFetch(options => {
      const request = createFakeRequest(options, current => {
        if (mode === 'pending') return
        const incoming = createFakeIncomingMessage({ statusCode: 200, statusMessage: 'OK' })
        currentIncoming = incoming as unknown as FakeIncomingMessage
        current.emit('response', incoming)
        queueMicrotask(() => {
          incoming.emit('data', Buffer.from('chunk-1'))
        })
      })
      created.push(request)
      return request as unknown as ClientRequest
    })

    const beforeResponseController = new AbortController()
    const pendingPromise = fetchImpl('https://github.com/test/pending', {
      signal: beforeResponseController.signal,
    })
    beforeResponseController.abort()
    await expect(pendingPromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(created[0]?.abort).toHaveBeenCalledTimes(1)

    mode = 'streaming'
    const streamingController = new AbortController()
    const streamingResponse = await fetchImpl('https://github.com/test/streaming', {
      signal: streamingController.signal,
    })
    const reader = streamingResponse.body?.getReader()
    expect(reader).toBeDefined()
    const firstChunk = await reader?.read()
    expect(Buffer.from(firstChunk?.value ?? []).toString('utf8')).toBe('chunk-1')
    streamingController.abort()
    await expect(reader?.read()).rejects.toMatchObject({ name: 'AbortError' })
    expect(created[1]?.abort).toHaveBeenCalledTimes(1)
    expect(currentIncoming?.listenerCount('data')).toBeGreaterThanOrEqual(1)

    const cancelResponse = await fetchImpl('https://github.com/test/cancel')
    await cancelResponse.body?.cancel()
    expect(created[2]?.abort).toHaveBeenCalledTimes(1)
  })

  it('与 fetchTrustedGitHubResource 联调时完整跟踪受信任 302 并拦截非白名单跳转', async () => {
    const seenUrls: string[] = []
    let shouldRedirectEvil = false

    const fetchImpl = createElectronNetFetch(
      options =>
        createFakeRequest(options, current => {
          const url = options.url ?? ''
          seenUrls.push(url)
          if (url.startsWith('https://github.com/')) {
            const target = shouldRedirectEvil
              ? 'https://evil.example.com/payload.exe'
              : 'https://release-assets.githubusercontent.com/assets/app.exe'
            current.emit('redirect', 302, options.method ?? 'HEAD', target, { location: [target] })
            current.emit('error', new Error('Redirect was cancelled'))
            return
          }
          if (url === 'https://release-assets.githubusercontent.com/assets/app.exe') {
            current.emit(
              'response',
              createFakeIncomingMessage({
                statusCode: 200,
                headers: { 'content-length': '4096' },
              }),
            )
          }
        }) as unknown as ClientRequest,
    )

    const okResponse = await fetchTrustedGitHubResource({
      url: 'https://github.com/Viviana-Luna/MyDeepSeekHarness/releases/download/v1.0.0/app.exe',
      method: 'HEAD',
      fetchImpl,
    })
    expect(okResponse?.status).toBe(200)
    expect(okResponse?.headers.get('content-length')).toBe('4096')
    expect(seenUrls).toEqual([
      'https://github.com/Viviana-Luna/MyDeepSeekHarness/releases/download/v1.0.0/app.exe',
      'https://release-assets.githubusercontent.com/assets/app.exe',
    ])

    seenUrls.length = 0
    shouldRedirectEvil = true
    await expect(
      fetchTrustedGitHubResource({
        url: 'https://github.com/Viviana-Luna/MyDeepSeekHarness/releases/download/v1.0.0/app.exe',
        method: 'HEAD',
        fetchImpl,
      }),
    ).rejects.toThrow('拒绝访问不受信任的更新源：evil.example.com')
    expect(seenUrls).toEqual([
      'https://github.com/Viviana-Luna/MyDeepSeekHarness/releases/download/v1.0.0/app.exe',
    ])
  })
})
