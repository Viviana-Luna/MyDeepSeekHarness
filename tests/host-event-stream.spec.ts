/**
 * Host Remote 多路复用事件流单元测试（运行在 Vitest Node 进程）：
 * 使用可控内存 WebSocket 桩驱动 `followDshHostEventStream` 与 `readDshWorkspaceBaseline`，
 * 校验 `$events` / `workspace/follow` 订阅、会话与工作区帧投影、交互请求/取消映射、
 * 404 降级、预取消不建连、畸形与超限帧拒绝，以及等待异步投影完成后再响应正常关闭；
 * 纯内存测试，无真实网络副作用。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  HOST_EVENT_STREAM_MAX_FRAME_BYTES,
  followDshHostEventStream,
  readDshWorkspaceBaseline,
  type HostEventStreamSocket,
  type HostEventStreamSocketOptions,
  type OpenHostEventStreamSocket,
} from '../src/main/host/host-event-stream.ts'
import type { DesktopHostFrame } from '../src/shared/host-live.ts'
import type { DesktopSessionFrame } from '../src/shared/session-live.ts'

interface SocketOpenAttempt {
  readonly url: URL
  readonly options: HostEventStreamSocketOptions
}

const SAMPLE_WORKSPACE = {
  workspaceId: '工作区-1',
  path: '/Users/test-user/项目',
  title: '项目',
  sessionIds: ['会话-1'],
  createdAt: '2026-08-29T16:00:00.000Z',
  updatedAt: '2026-08-30T01:00:00.000Z',
}

function encodeJsonBuffer(payload: unknown): Buffer {
  return Buffer.from(JSON.stringify(payload), 'utf8')
}

class MockHostMuxSocket implements HostEventStreamSocket {
  readyState: HostEventStreamSocket['readyState'] = 'connecting'
  readonly sentFrames: string[] = []

  private onOpenCb: (() => void) | undefined
  private onMessageCb: Parameters<HostEventStreamSocket['onMessage']>[0] | undefined
  private onCloseCb: Parameters<HostEventStreamSocket['onClose']>[0] | undefined
  private onErrorCb: Parameters<HostEventStreamSocket['onError']>[0] | undefined
  private onUnexpectedResponseCb:
    Parameters<HostEventStreamSocket['onUnexpectedResponse']>[0] | undefined

  readonly send = vi.fn((text: string) => {
    this.sentFrames.push(text)
  })
  readonly close = vi.fn(() => {
    this.readyState = 'closing'
  })
  readonly terminate = vi.fn(() => {
    this.readyState = 'closed'
  })
  readonly removeAllListeners = vi.fn(() => {
    this.onOpenCb = undefined
    this.onMessageCb = undefined
    this.onCloseCb = undefined
    this.onErrorCb = undefined
    this.onUnexpectedResponseCb = undefined
  })

  onOpen(listener: () => void): void {
    this.onOpenCb = listener
  }
  onMessage(listener: Parameters<HostEventStreamSocket['onMessage']>[0]): void {
    this.onMessageCb = listener
  }
  onClose(listener: Parameters<HostEventStreamSocket['onClose']>[0]): void {
    this.onCloseCb = listener
  }
  onError(listener: Parameters<HostEventStreamSocket['onError']>[0]): void {
    this.onErrorCb = listener
  }
  onUnexpectedResponse(
    listener: Parameters<HostEventStreamSocket['onUnexpectedResponse']>[0],
  ): void {
    this.onUnexpectedResponseCb = listener
  }

  open(): void {
    this.readyState = 'open'
    this.onOpenCb?.()
  }
  deliver(payload: unknown, isBinary = false): void {
    const buffer = Buffer.isBuffer(payload) ? payload : encodeJsonBuffer(payload)
    this.onMessageCb?.(buffer, isBinary)
  }
  closeWithCode(code: number): void {
    this.readyState = 'closed'
    this.onCloseCb?.(code)
  }
  failWithStatus(statusCode: number): void {
    this.onUnexpectedResponseCb?.(statusCode)
  }
  failWithError(error?: Error): void {
    this.onErrorCb?.(error)
  }

  listOpenCommands(): Record<string, unknown>[] {
    return this.sentFrames
      .map(raw => JSON.parse(raw) as Record<string, unknown>)
      .filter(frame => frame.type === 'open')
  }
}

function createHostMuxHarness() {
  const socket = new MockHostMuxSocket()
  const openAttempts: SocketOpenAttempt[] = []
  const openSocket: OpenHostEventStreamSocket = (url, options) => {
    openAttempts.push({ url, options })
    return socket
  }
  return { socket, openAttempts, openSocket }
}

function startHostStream(
  harness: ReturnType<typeof createHostMuxHarness>,
  overrides: Partial<Parameters<typeof followDshHostEventStream>[0]> = {},
) {
  return followDshHostEventStream({
    targetUrl: new URL('http://127.0.0.1:3080/旧路径?不应保留=1#片段'),
    signal: new AbortController().signal,
    onFrame: vi.fn(),
    openSocket: harness.openSocket,
    ...overrides,
  })
}

describe('Host Remote 多路复用事件流', () => {
  it('在 remote.mux 上并行打开 $events 与 workspace/follow，投影生命周期与交互且不泄露 Cookie', async () => {
    const harness = createHostMuxHarness()
    const hostFrames: DesktopHostFrame[] = []
    const sessionFrames: DesktopSessionFrame[] = []
    const interactionTargets: unknown[] = []
    const cookie = 'dsh-auth=只允许进入握手头'

    const followTask = startHostStream(harness, {
      cookie,
      onFrame: frame => {
        hostFrames.push(frame)
      },
      onSessionFrame: (frame, target) => {
        sessionFrames.push(frame)
        interactionTargets.push(target)
      },
    })

    expect(harness.openAttempts).toEqual([
      {
        url: new URL('ws://127.0.0.1:3080/api/remote.mux'),
        options: {
          cookie,
          handshakeTimeoutMs: 5_000,
          maxPayloadBytes: HOST_EVENT_STREAM_MAX_FRAME_BYTES,
        },
      },
    ])

    harness.socket.open()
    expect(harness.socket.listOpenCommands()).toEqual([
      { type: 'open', streamId: 'desktop-1', endpoint: '$events', payload: { args: {} } },
      { type: 'open', streamId: 'desktop-2', endpoint: 'workspace/follow', payload: { args: {} } },
    ])

    harness.socket.deliver({
      type: 'item',
      streamId: 'desktop-1',
      value: { type: 'ready', clientId: 'client-1', host: { home: '/Users/test-user' } },
    })
    harness.socket.deliver({
      type: 'item',
      streamId: 'desktop-1',
      value: {
        type: 'emit',
        event: 'api-session/added',
        args: [{ sessionId: '会话-1', updatedAt: 1, running: false, blank: true }],
      },
    })
    harness.socket.deliver({
      type: 'item',
      streamId: 'desktop-1',
      value: { type: 'emit', event: 'api-session/status', args: ['会话-1', true] },
    })
    harness.socket.deliver({
      type: 'item',
      streamId: 'desktop-2',
      value: {
        type: 'baseline',
        value: { items: [SAMPLE_WORKSPACE], archivedSessionIds: ['旧会话'] },
      },
    })
    harness.socket.deliver({
      type: 'item',
      streamId: 'desktop-1',
      value: {
        type: 'waterfall',
        event: 'approval/request',
        eventId: 'event-approval',
        agentId: '会话-1',
        request: { toolName: 'Bash', callId: 'call-1', reason: '运行检查' },
      },
    })
    harness.socket.deliver({
      type: 'item',
      streamId: 'desktop-1',
      value: {
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'event-question',
        agentId: '会话-1',
        request: { questions: [{ id: 'choice', question: '继续吗？' }] },
      },
    })
    harness.socket.deliver({
      type: 'item',
      streamId: 'desktop-1',
      value: { type: 'cancel', eventId: 'event-question' },
    })
    harness.socket.closeWithCode(1000)

    await expect(followTask).resolves.toEqual({ kind: 'disconnected', reason: 'eof' })

    expect(hostFrames).toEqual([
      { type: 'host/session-added', sessionId: '会话-1', blank: true },
      { type: 'host/session-status', sessionId: '会话-1', running: true },
      { type: 'host/workspace-changed', workspace: SAMPLE_WORKSPACE },
      { type: 'host/workspace-order-changed', workspaceIds: ['工作区-1'] },
      { type: 'host/archived-sessions-changed', archivedSessionIds: ['旧会话'] },
    ])
    expect(sessionFrames).toEqual([
      {
        type: 'session/interaction-requested',
        sessionId: '会话-1',
        interaction: {
          kind: 'approval',
          key: 'approval:event-approval',
          approvalId: 'event-approval',
          toolName: 'Bash',
          callId: 'call-1',
          reason: '运行检查',
        },
      },
      {
        type: 'session/interaction-requested',
        sessionId: '会话-1',
        interaction: {
          kind: 'question',
          key: 'question:event-question',
          questions: [{ id: 'choice', question: '继续吗？' }],
        },
      },
      {
        type: 'session/interaction-resolved',
        sessionId: '会话-1',
        resolution: { kind: 'question', key: 'question:event-question', outcome: 'cancelled' },
      },
    ])
    expect(interactionTargets[0]).toEqual({
      clientId: 'client-1',
      eventId: 'event-approval',
      event: 'approval/request',
    })
    expect(JSON.stringify([...hostFrames, ...sessionFrames])).not.toContain(cookie)
  })

  it('从 workspace/follow 首条 baseline 读取一次性工作区快照并随即关闭连接', async () => {
    const harness = createHostMuxHarness()
    const baselinePromise = readDshWorkspaceBaseline({
      targetUrl: new URL('http://127.0.0.1:3080/'),
      openSocket: harness.openSocket,
    })

    harness.socket.open()
    expect(harness.socket.listOpenCommands()).toEqual([
      { type: 'open', streamId: 'desktop-1', endpoint: 'workspace/follow', payload: { args: {} } },
    ])

    harness.socket.deliver({
      type: 'item',
      streamId: 'desktop-1',
      value: { type: 'baseline', value: { items: [SAMPLE_WORKSPACE], archivedSessionIds: [] } },
    })

    await expect(baselinePromise).resolves.toEqual({
      items: [SAMPLE_WORKSPACE],
      archivedSessionIds: [],
    })
    expect(harness.socket.close).toHaveBeenCalledOnce()
  })

  it('握手 404 返回能力不可用，传入已中止信号时不建立底层套接字', async () => {
    const harness = createHostMuxHarness()
    const followTask = startHostStream(harness)
    harness.socket.failWithStatus(404)
    await expect(followTask).resolves.toEqual({ kind: 'capability-unavailable' })

    const openSocket = vi.fn<OpenHostEventStreamSocket>()
    await expect(
      followDshHostEventStream({
        targetUrl: new URL('http://127.0.0.1:3080/'),
        signal: AbortSignal.abort(),
        onFrame: vi.fn(),
        openSocket,
      }),
    ).resolves.toEqual({ kind: 'aborted' })
    expect(openSocket).not.toHaveBeenCalled()
  })

  it('拦截未知逻辑流标识、损坏 JSON、二进制帧及超字节上限帧并立即强制终止连接', async () => {
    const invalidCases = [
      {
        payload: { type: 'item', streamId: 'unknown', value: {} },
        isBinary: false,
        expectedError: '未知逻辑流标识',
      },
      {
        payload: Buffer.from('{坏掉}', 'utf8'),
        isBinary: false,
        expectedError: '不是有效 JSON',
      },
      {
        payload: encodeJsonBuffer({ type: 'item', streamId: 'desktop-1', value: {} }),
        isBinary: true,
        expectedError: '二进制',
      },
      {
        payload: Buffer.alloc(HOST_EVENT_STREAM_MAX_FRAME_BYTES + 1, 0x61),
        isBinary: false,
        expectedError: '超过大小上限',
      },
    ]

    await Promise.all(
      invalidCases.map(async testCase => {
        const harness = createHostMuxHarness()
        const followTask = startHostStream(harness)
        harness.socket.open()
        harness.socket.deliver(testCase.payload, testCase.isBinary)

        await expect(followTask).rejects.toThrow(testCase.expectedError)
        expect(harness.socket.terminate).toHaveBeenCalledOnce()
      }),
    )
  })

  it('正常 EOF 关闭前等待所有在途异步帧投影执行完毕', async () => {
    const harness = createHostMuxHarness()
    const projectionGate = Promise.withResolvers<void>()
    const deliveredFrames: DesktopHostFrame[] = []

    const followTask = startHostStream(harness, {
      onFrame: async frame => {
        await projectionGate.promise
        deliveredFrames.push(frame)
      },
    })

    harness.socket.open()
    harness.socket.deliver({
      type: 'item',
      streamId: 'desktop-1',
      value: { type: 'ready', clientId: 'client-1', host: { home: '/Users/test-user' } },
    })
    harness.socket.deliver({
      type: 'item',
      streamId: 'desktop-1',
      value: { type: 'emit', event: 'api-session/removed', args: ['会话-1'] },
    })
    harness.socket.closeWithCode(1000)

    let resolvedBeforeRelease = false
    void followTask.then(() => {
      resolvedBeforeRelease = true
    })
    await Promise.resolve()
    expect(resolvedBeforeRelease).toBe(false)

    projectionGate.resolve()
    await expect(followTask).resolves.toEqual({ kind: 'disconnected', reason: 'eof' })
    expect(deliveredFrames).toEqual([{ type: 'host/session-removed', sessionId: '会话-1' }])
  })
})
