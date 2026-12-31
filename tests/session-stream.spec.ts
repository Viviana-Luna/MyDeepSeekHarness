/**
 * Session Remote 多路复用事件流单元测试（运行在 Vitest Node 进程）：
 * 使用可控内存 WebSocket 桩驱动 `followDshSessionStream`，验证控制基线与会话快照投影、
 * 临时 Assistant 流合流、会话快速切换防串帧、空会话仅订控制流、失序终止与脱敏、404 降级及中止清理；
 * 不建立真实网络连接。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  SESSION_STREAM_MAX_FRAME_BYTES,
  followDshSessionStream,
  type OpenSessionStreamSocket,
  type SessionStreamSocket,
  type SessionStreamSocketOptions,
} from '../src/main/host/session-stream.ts'
import type { DesktopSessionFrame } from '../src/shared/session-live.ts'

interface SocketOpenRecord {
  readonly url: URL
  readonly options: SessionStreamSocketOptions
}

class MockMuxSocket implements SessionStreamSocket {
  readyState: SessionStreamSocket['readyState'] = 'connecting'
  readonly sentMessages: string[] = []

  private onOpenCb: (() => void) | undefined
  private onMessageCb: Parameters<SessionStreamSocket['onMessage']>[0] | undefined
  private onCloseCb: Parameters<SessionStreamSocket['onClose']>[0] | undefined
  private onErrorCb: Parameters<SessionStreamSocket['onError']>[0] | undefined
  private onUnexpectedResponseCb:
    Parameters<SessionStreamSocket['onUnexpectedResponse']>[0] | undefined

  readonly send = vi.fn((payload: string) => {
    this.sentMessages.push(payload)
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
  onMessage(listener: Parameters<SessionStreamSocket['onMessage']>[0]): void {
    this.onMessageCb = listener
  }
  onClose(listener: Parameters<SessionStreamSocket['onClose']>[0]): void {
    this.onCloseCb = listener
  }
  onError(listener: Parameters<SessionStreamSocket['onError']>[0]): void {
    this.onErrorCb = listener
  }
  onUnexpectedResponse(listener: Parameters<SessionStreamSocket['onUnexpectedResponse']>[0]): void {
    this.onUnexpectedResponseCb = listener
  }

  open(): void {
    this.readyState = 'open'
    this.onOpenCb?.()
  }
  deliverJson(payload: unknown): void {
    this.onMessageCb?.(Buffer.from(JSON.stringify(payload), 'utf8'), false)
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

  listOpenedStreams(): Record<string, unknown>[] {
    return this.sentMessages
      .map(raw => JSON.parse(raw) as Record<string, unknown>)
      .filter(msg => msg.type === 'open')
  }
}

function createMuxHarness() {
  const socket = new MockMuxSocket()
  const openRecords: SocketOpenRecord[] = []
  const openSocket: OpenSessionStreamSocket = (url, options) => {
    openRecords.push({ url, options })
    return socket
  }
  return { socket, openRecords, openSocket }
}

function startStreamFollow(
  harness: ReturnType<typeof createMuxHarness>,
  overrides: Partial<Parameters<typeof followDshSessionStream>[0]> = {},
) {
  return followDshSessionStream({
    targetUrl: new URL('http://127.0.0.1:3080/旧路径?不应保留=1#片段'),
    signal: new AbortController().signal,
    sessionId: '会话-1',
    onFrame: vi.fn(),
    openSocket: harness.openSocket,
    ...overrides,
  })
}

function deliverSampleSessionExchange(socket: MockMuxSocket) {
  socket.deliverJson({
    type: 'item',
    streamId: 'desktop-2',
    value: {
      type: 'baseline',
      value: {
        jobs: {},
        projections: {
          '会话-1': {
            asOfSeq: 2,
            values: {
              inbox: {
                'next-turn': [{ id: '队列-1', content: [{ type: 'text', text: '稍后处理' }] }],
                'next-step': [
                  {
                    id: '权限通知',
                    source: { kind: 'plugin', plugin: 'user-approval' },
                    content: [{ type: 'text', text: '权限策略已改变' }],
                  },
                  {
                    id: '用户插话',
                    source: { kind: 'user' },
                    content: [{ type: 'text', text: '补充要求' }],
                  },
                ],
              },
              自定义插件: { progress: 1 },
              permissions: {
                currentValue: 'workspace-write',
                options: [{ value: 'workspace-write', name: '工作区写入' }],
              },
              modelSelection: { next: { provider: 'deepseek', model: 'deepseek-chat' } },
            },
          },
        },
      },
    },
  })

  socket.deliverJson({
    type: 'item',
    streamId: 'desktop-1',
    value: {
      type: 'snapshot',
      header: { id: '会话-1' },
      cursor: 3,
      records: [
        { type: 'event', event: { type: 'turn/start', seq: 3, time: 1_000, data: { turn: 1 } } },
      ],
      hasMore: false,
      projections: { asOfSeq: 3, values: { title: '真实标题', 自定义插件: { progress: 2 } } },
      assistantStream: {
        revision: 7,
        activeAttempt: {
          attemptId: 'attempt-1',
          startedAfterSeq: 3,
          turn: 1,
          step: 1,
          nextIndex: 2,
          stream: [{ type: 'text-chunks', time0: 1_010, index: 0, dt: [2], texts: ['你', '好'] }],
        },
      },
    },
  })

  socket.deliverJson({
    type: 'item',
    streamId: 'desktop-1',
    value: {
      type: 'assistant-stream',
      frame: {
        type: 'chunk',
        attemptId: 'attempt-1',
        revision: 8,
        index: 2,
        time: 1_014,
        chunk: { type: 'text-delta', index: 0, text: '！' },
      },
    },
  })

  socket.deliverJson({
    type: 'item',
    streamId: 'desktop-1',
    value: {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 4,
        time: 1_020,
        data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '你好！' }] } },
      },
    },
  })

  socket.deliverJson({
    type: 'item',
    streamId: 'desktop-1',
    value: {
      type: 'assistant-stream',
      frame: {
        type: 'end',
        attemptId: 'attempt-1',
        revision: 9,
        index: 3,
        outcome: { kind: 'committed', eventType: 'assistant/message', seq: 4 },
      },
    },
  })
}

describe('Session Remote 多路复用事件流', () => {
  it('在单条 remote.mux 连接上投影控制基线、会话快照与 Assistant 临时流且不泄露 Cookie', async () => {
    const harness = createMuxHarness()
    const receivedFrames: DesktopSessionFrame[] = []
    const cookie = 'dsh-auth=只允许进入握手头'
    const followPromise = startStreamFollow(harness, {
      cookie,
      onFrame: frame => {
        receivedFrames.push(frame)
      },
    })

    expect(harness.openRecords).toEqual([
      {
        url: new URL('ws://127.0.0.1:3080/api/remote.mux'),
        options: {
          cookie,
          handshakeTimeoutMs: 5_000,
          maxPayloadBytes: SESSION_STREAM_MAX_FRAME_BYTES,
        },
      },
    ])

    harness.socket.open()
    expect(harness.socket.listOpenedStreams()).toEqual([
      {
        type: 'open',
        streamId: 'desktop-1',
        endpoint: 'session/follow',
        payload: {
          args: {
            request: {
              address: { kind: 'session', sessionId: '会话-1' },
              assistantStream: true,
              maxMessages: 25,
            },
          },
        },
      },
      { type: 'open', streamId: 'desktop-2', endpoint: 'session/control', payload: { args: {} } },
    ])

    deliverSampleSessionExchange(harness.socket)
    harness.socket.closeWithCode(1000)

    await expect(followPromise).resolves.toEqual({ kind: 'disconnected', reason: 'eof' })
    expect(receivedFrames[0]).toEqual({ type: 'session/stream-reset' })

    expect(receivedFrames).toContainEqual({
      type: 'session/queue',
      sessionId: '会话-1',
      queue: {
        items: [
          {
            id: '用户插话',
            placement: 'steering',
            preview: '补充要求',
            previewTruncated: false,
            edit: { kind: 'editable-text', text: '补充要求' },
          },
          {
            id: '队列-1',
            placement: 'queued',
            preview: '稍后处理',
            previewTruncated: false,
            edit: { kind: 'editable-text', text: '稍后处理' },
          },
        ],
        totalCount: 2,
        omittedCount: 0,
        truncated: false,
      },
    })

    expect(receivedFrames).toContainEqual({
      type: 'session/permissions',
      sessionId: '会话-1',
      seq: 2,
      value: {
        currentValue: 'workspace-write',
        options: [{ value: 'workspace-write', name: '工作区写入' }],
      },
    })
    expect(receivedFrames).toContainEqual({
      type: 'session/model-selection',
      sessionId: '会话-1',
      seq: 2,
      value: { next: { provider: 'deepseek', model: 'deepseek-chat' } },
    })
    expect(receivedFrames).toContainEqual({
      type: 'session/title',
      sessionId: '会话-1',
      seq: 3,
      title: '真实标题',
    })
    expect(receivedFrames.filter(frame => frame.type === 'session/plugin-projections')).toEqual([
      {
        type: 'session/plugin-projections',
        sessionId: '会话-1',
        change: {
          kind: 'snapshot',
          asOfSeq: 2,
          values: { 自定义插件: { progress: 1 } },
          omitted: 0,
        },
      },
      {
        type: 'session/plugin-projections',
        sessionId: '会话-1',
        change: {
          kind: 'snapshot',
          asOfSeq: 3,
          values: { 自定义插件: { progress: 2 } },
          omitted: 0,
        },
      },
    ])

    const snapshots = receivedFrames.filter(frame => frame.type === 'session/snapshot')
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]).toMatchObject({ sessionId: '会话-1', lastSeq: 3, hasMore: false })
    expect(snapshots[0]?.events.map(event => event.type)).toEqual([
      'turn/start',
      'assistant/chunk',
      'assistant/chunk',
    ])
    expect(
      snapshots[0]?.events
        .slice(1)
        .map(event => (event.data as { chunk: { text: string } }).chunk.text),
    ).toEqual(['你', '好'])

    const liveChunks = receivedFrames.filter(
      (frame): frame is Extract<DesktopSessionFrame, { readonly type: 'session/event' }> =>
        frame.type === 'session/event' && frame.event.type === 'assistant/chunk',
    )
    expect(
      liveChunks.map(frame => (frame.event.data as { chunk: { text: string } }).chunk.text),
    ).toEqual(['！'])
    expect(liveChunks.every(frame => !Number.isInteger(frame.event.seq))).toBe(true)

    expect(receivedFrames.at(-1)).toEqual({
      type: 'session/event',
      sessionId: '会话-1',
      event: {
        type: 'assistant/message',
        seq: 4,
        time: 1_020,
        data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '你好！' }] } },
      },
    })
    expect(JSON.stringify(receivedFrames)).not.toContain(cookie)
  })

  it('切换会话时仅重建 session/follow 逻辑流、丢弃旧会话迟到快照并在中止时清理订阅', async () => {
    const harness = createMuxHarness()
    const receivedFrames: DesktopSessionFrame[] = []
    const abortController = new AbortController()
    const unsubscribeSelection = vi.fn()
    let emitSelection: ((sessionId: string | undefined) => void) | undefined

    const followPromise = startStreamFollow(harness, {
      signal: abortController.signal,
      onFrame: frame => {
        receivedFrames.push(frame)
      },
      subscribeSelection: listener => {
        emitSelection = listener
        return unsubscribeSelection
      },
    })

    harness.socket.open()
    expect(emitSelection).toBeDefined()
    emitSelection?.('会话-2')

    const emptySnapshot = {
      type: 'snapshot',
      cursor: -1,
      records: [],
      hasMore: false,
      projections: { asOfSeq: -1, values: {} },
    }
    harness.socket.deliverJson({
      type: 'item',
      streamId: 'desktop-1',
      value: { ...emptySnapshot, header: { id: '会话-1' } },
    })
    harness.socket.deliverJson({ type: 'end', streamId: 'desktop-1' })
    harness.socket.deliverJson({
      type: 'item',
      streamId: 'desktop-3',
      value: { ...emptySnapshot, header: { id: '会话-2' } },
    })

    await vi.waitFor(() => {
      expect(receivedFrames).toHaveLength(2)
    })

    expect(receivedFrames[0]).toMatchObject({ type: 'session/snapshot', sessionId: '会话-2' })
    expect(harness.openRecords).toHaveLength(1)
    expect(
      harness.socket.listOpenedStreams().filter(stream => stream.endpoint === 'session/control'),
    ).toHaveLength(1)
    expect(harness.socket.sentMessages).toContain(
      JSON.stringify({ type: 'cancel', streamId: 'desktop-1' }),
    )

    abortController.abort()
    await expect(followPromise).resolves.toEqual({ kind: 'aborted' })
    expect(unsubscribeSelection).toHaveBeenCalledOnce()
    expect(harness.socket.sentMessages).toContain(
      JSON.stringify({ type: 'cancel', streamId: 'desktop-3' }),
    )
  })

  it('未选中会话时仅订阅 Host 级 session/control 流', async () => {
    const harness = createMuxHarness()
    const receivedFrames: DesktopSessionFrame[] = []

    const followPromise = followDshSessionStream({
      targetUrl: new URL('http://127.0.0.1:3080/'),
      signal: new AbortController().signal,
      onFrame: frame => {
        receivedFrames.push(frame)
      },
      openSocket: harness.openSocket,
    })

    harness.socket.open()
    expect(harness.socket.listOpenedStreams()).toEqual([
      {
        type: 'open',
        streamId: 'desktop-1',
        endpoint: 'session/control',
        payload: { args: {} },
      },
    ])

    harness.socket.deliverJson({
      type: 'item',
      streamId: 'desktop-1',
      value: { type: 'baseline', value: { jobs: {}, projections: {} } },
    })
    harness.socket.closeWithCode(1000)

    await expect(followPromise).resolves.toEqual({ kind: 'disconnected', reason: 'eof' })
    expect(receivedFrames).toEqual([{ type: 'session/stream-reset' }])
  })

  it('Assistant 临时帧 attempt 失配时强制断开连接且错误消息不回显 Cookie', async () => {
    const harness = createMuxHarness()
    const cookie = 'dsh-auth=secret'
    const followPromise = startStreamFollow(harness, { cookie })

    harness.socket.open()
    harness.socket.deliverJson({
      type: 'item',
      streamId: 'desktop-1',
      value: {
        type: 'snapshot',
        header: { id: '会话-1' },
        cursor: 0,
        records: [],
        hasMore: false,
        projections: { asOfSeq: -1, values: {} },
        assistantStream: { revision: 1 },
      },
    })
    harness.socket.deliverJson({
      type: 'item',
      streamId: 'desktop-1',
      value: {
        type: 'assistant-stream',
        frame: {
          type: 'chunk',
          attemptId: 'missing',
          revision: 1,
          index: 2,
          time: 1_000,
          chunk: { type: 'text-delta', index: 0, text: cookie },
        },
      },
    })

    await expect(followPromise).rejects.toThrow('attempt 不匹配')
    await expect(followPromise).rejects.not.toThrow(cookie)
    expect(harness.socket.terminate).toHaveBeenCalledOnce()
  })

  it('握手返回 404 时降级报告能力不可用，调用方中止时优雅关闭套接字', async () => {
    const unavailableHarness = createMuxHarness()
    const unavailableFollow = startStreamFollow(unavailableHarness)
    unavailableHarness.socket.failWithStatus(404)
    await expect(unavailableFollow).resolves.toEqual({ kind: 'capability-unavailable' })

    const abortHarness = createMuxHarness()
    const abortController = new AbortController()
    const abortedFollow = startStreamFollow(abortHarness, { signal: abortController.signal })
    abortHarness.socket.open()
    abortController.abort()
    await expect(abortedFollow).resolves.toEqual({ kind: 'aborted' })
    expect(abortHarness.socket.close).toHaveBeenCalledOnce()
  })
})
