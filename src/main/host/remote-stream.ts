/**
 * 主进程 Remote 多路复用事件流客户端。
 * 运行在 Electron 主进程；通过调用方注入的运行时消息载体承载一组白名单逻辑流，
 * 负责帧大小与 UTF-8/JSON 边界校验、动态流替换、串行投递及取消/关闭时的载体释放。
 */

import { TextDecoder } from 'node:util'
import type { RawData } from 'ws'
import {
  assertBoundedPayload,
  boundedString,
  isRecord,
  type UnknownRecord,
} from '../../shared/validation.ts'

const HANDSHAKE_TIMEOUT_MS = 5_000
const IDENTIFIER_MAX_LENGTH = 512
const ERROR_CODE_MAX_LENGTH = 120
const ERROR_MESSAGE_MAX_LENGTH = 64 * 1024
const CANCELLED_HISTORY_CAP = 128
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true })

/** Remote 多路复用流的终态结果联合类型。 */
export type DshRemoteStreamResult =
  | {
      readonly kind: 'aborted'
    }
  | {
      readonly kind: 'capability-unavailable'
    }
  | {
      readonly kind: 'disconnected'
      readonly reason: 'eof' | 'transport'
    }

/** 创建多路复用载体连接时的握手与帧上限选项。 */
export interface RemoteStreamSocketOptions {
  readonly cookie?: string
  readonly handshakeTimeoutMs: number
  readonly maxPayloadBytes: number
}

/** 抽象多路复用双工连接接口，由进程内运行时消息载体或单测替身实现。 */
export interface RemoteStreamSocket {
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed'
  onOpen(listener: () => void): void
  onMessage(
    listener: (data: RawData | UnknownRecord, isBinary: boolean) => void | Promise<void>,
  ): void
  onClose(listener: (code: number) => void): void
  onError(listener: (error?: Error) => void): void
  onUnexpectedResponse(listener: (statusCode: number) => void): void
  removeAllListeners(): void
  send(text: string): void
  close(): void
  terminate(): void
}

/** 构造多路复用连接实例的工厂函数类型。 */
export type OpenRemoteStreamSocket = (
  url: URL,
  options: RemoteStreamSocketOptions,
) => RemoteStreamSocket

/** 单条挂载在多路复用载体上的白名单逻辑流描述。 */
export interface DshRemoteLogicalStream {
  readonly endpoint: string
  readonly payload: unknown
  readonly onItem: (value: unknown) => void | Promise<void>
}

/** 打开并消费一组 Remote 逻辑流的输入选项。 */
export interface FollowDshRemoteStreamsOptions {
  readonly targetUrl: URL
  readonly cookie?: string
  readonly signal: AbortSignal
  readonly maxFrameBytes: number
  readonly subject: string
  readonly streams: readonly DshRemoteLogicalStream[]
  /** 在同一物理连接中替换指定逻辑流；返回取消选择订阅的函数。 */
  readonly onReady?: (
    replace: (endpoint: string, stream: DshRemoteLogicalStream | null) => void,
  ) => () => void
  readonly openSocket?: OpenRemoteStreamSocket
}

interface RegisteredStream extends DshRemoteLogicalStream {
  readonly streamId: string
}

interface DecodedMuxEnvelope {
  readonly type: 'item' | 'error' | 'end'
  readonly streamId: string
  readonly value?: unknown
  readonly error?: unknown
}

function createProtocolError(subject: string, detail: string): Error {
  return new Error(`运行核心 ${subject}协议错误：${detail}`)
}

function buildMuxUrl(targetUrl: URL): URL {
  const muxUrl = new URL(targetUrl.href)
  muxUrl.protocol = muxUrl.protocol === 'https:' ? 'wss:' : 'ws:'
  muxUrl.username = ''
  muxUrl.password = ''
  muxUrl.pathname = '/api/remote.mux'
  muxUrl.search = ''
  muxUrl.hash = ''
  return muxUrl
}

function toRawBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  return Buffer.concat(data)
}

function decodeStructuredOrRawFrame(
  data: RawData | UnknownRecord,
  maxBytes: number,
  subject: string,
): unknown {
  const isPlainRecord = isRecord(data) && !Buffer.isBuffer(data) && !(data instanceof ArrayBuffer)
  if (isPlainRecord) {
    try {
      assertBoundedPayload(data, maxBytes)
      return data
    } catch {
      throw createProtocolError(subject, '单帧超过大小上限')
    }
  }
  const bytes = toRawBuffer(data as RawData)
  if (bytes.byteLength > maxBytes) {
    throw createProtocolError(subject, '单帧超过大小上限')
  }
  let text: string
  try {
    text = STRICT_UTF8.decode(bytes)
  } catch {
    throw createProtocolError(subject, 'WebSocket 帧不是有效 UTF-8')
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw createProtocolError(subject, 'WebSocket 帧不是有效 JSON')
  }
}

function parseMuxEnvelope(
  data: RawData | UnknownRecord,
  isBinary: boolean,
  maxBytes: number,
  subject: string,
): DecodedMuxEnvelope {
  if (isBinary) throw createProtocolError(subject, '收到二进制 WebSocket 帧')
  const parsed = decodeStructuredOrRawFrame(data, maxBytes, subject)
  if (!isRecord(parsed)) {
    throw createProtocolError(subject, '收到无效的 Remote stream envelope')
  }
  const kind = parsed.type
  const streamId = boundedString(parsed.streamId, IDENTIFIER_MAX_LENGTH)
  if ((kind !== 'item' && kind !== 'error' && kind !== 'end') || streamId === null) {
    throw createProtocolError(subject, '收到无效的 Remote stream envelope')
  }
  return {
    type: kind,
    streamId,
    ...(Object.hasOwn(parsed, 'value') ? { value: parsed.value } : {}),
    ...(Object.hasOwn(parsed, 'error') ? { error: parsed.error } : {}),
  }
}

function formatRemoteStreamFailure(endpoint: string, rawError: unknown, subject: string): Error {
  if (!isRecord(rawError)) {
    return createProtocolError(subject, '收到无效的 Remote stream error')
  }
  const code = boundedString(rawError.code, ERROR_CODE_MAX_LENGTH)
  const message = boundedString(rawError.message, ERROR_MESSAGE_MAX_LENGTH)
  if (code === null || message === null || !isRecord(rawError.details)) {
    return createProtocolError(subject, '收到无效的 Remote stream error')
  }
  return new Error(`运行核心 ${endpoint} 流失败：${code}: ${message}`)
}

function isOversizedSocketError(error: Error | undefined): boolean {
  if (error === undefined) return false
  const code = (error as Error & { readonly code?: unknown }).code
  return (
    code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' ||
    error.message.toLowerCase().includes('max payload size exceeded')
  )
}

function assertValidStreamDescriptor(
  stream: DshRemoteLogicalStream,
  subject: string,
): DshRemoteLogicalStream {
  const endpoint = boundedString(stream.endpoint, IDENTIFIER_MAX_LENGTH)
  if (endpoint === null) throw createProtocolError(subject, '逻辑流 endpoint 无效')
  return { ...stream, endpoint }
}

class LogicalStreamRegistry {
  private readonly active = new Map<string, RegisteredStream>()
  private readonly cancelled = new Set<string>()
  private sequence = 0

  constructor(initialStreams: readonly DshRemoteLogicalStream[], subject: string) {
    if (initialStreams.length === 0) {
      throw createProtocolError(subject, '没有声明逻辑流')
    }
    const seenEndpoints = new Set<string>()
    for (const candidate of initialStreams) {
      const valid = assertValidStreamDescriptor(candidate, subject)
      if (seenEndpoints.has(valid.endpoint)) {
        throw createProtocolError(subject, `逻辑流 ${valid.endpoint} 重复`)
      }
      seenEndpoints.add(valid.endpoint)
      this.register(valid)
    }
  }

  register(stream: DshRemoteLogicalStream): RegisteredStream {
    this.sequence += 1
    const entry: RegisteredStream = { ...stream, streamId: `desktop-${String(this.sequence)}` }
    this.active.set(entry.streamId, entry)
    return entry
  }

  listActive(): readonly RegisteredStream[] {
    return [...this.active.values()]
  }

  find(streamId: string): RegisteredStream | undefined {
    return this.active.get(streamId)
  }

  cancelByEndpoint(endpoint: string): readonly string[] {
    const removedIds: string[] = []
    for (const [id, stream] of this.active) {
      if (stream.endpoint !== endpoint) continue
      this.active.delete(id)
      this.markCancelled(id)
      removedIds.push(id)
    }
    return removedIds
  }

  isCancelled(streamId: string): boolean {
    return this.cancelled.has(streamId)
  }

  retireCancelled(streamId: string): void {
    this.cancelled.delete(streamId)
  }

  private markCancelled(streamId: string): void {
    this.cancelled.add(streamId)
    if (this.cancelled.size > CANCELLED_HISTORY_CAP) {
      const oldest = this.cancelled.values().next().value
      if (oldest !== undefined) this.cancelled.delete(oldest)
    }
  }
}

class RemoteMuxSession {
  private settled = false
  private opened = false
  private deliveryHalted = false
  private deliveryQueue: Promise<void> = Promise.resolve()
  private stopSelection: (() => void) | undefined
  private resolveSession!: (result: DshRemoteStreamResult) => void
  private rejectSession!: (error: unknown) => void

  constructor(
    private readonly options: FollowDshRemoteStreamsOptions,
    private readonly registry: LogicalStreamRegistry,
    private readonly socket: RemoteStreamSocket,
  ) {}

  run(): Promise<DshRemoteStreamResult> {
    return new Promise<DshRemoteStreamResult>((resolve, reject) => {
      this.resolveSession = resolve
      this.rejectSession = reject
      this.bindSocketListeners()
      this.options.signal.addEventListener('abort', this.onAbort, { once: true })
      if (this.options.signal.aborted) this.onAbort()
    })
  }

  private readonly onAbort = (): void => {
    this.settle({ kind: 'aborted' })
  }

  private bindSocketListeners(): void {
    this.socket.onOpen(() => this.handleOpen())
    this.socket.onMessage((data, isBinary) => this.enqueueIncomingFrame(data, isBinary))
    this.socket.onClose(code => this.handleClose(code))
    this.socket.onError(error => this.handleError(error))
    this.socket.onUnexpectedResponse(status => this.handleUnexpectedResponse(status))
  }

  private handleOpen(): void {
    this.opened = true
    try {
      for (const stream of this.registry.listActive()) {
        this.sendOpenCommand(stream)
      }
      this.stopSelection = this.options.onReady?.((endpoint, replacement) => {
        this.replaceLogicalStream(endpoint, replacement)
      })
    } catch (error) {
      this.fail(error)
    }
  }

  private replaceLogicalStream(endpoint: string, replacement: DshRemoteLogicalStream | null): void {
    if (this.settled) return
    try {
      if (replacement !== null && replacement.endpoint !== endpoint) {
        throw createProtocolError(this.options.subject, '替换逻辑流的 endpoint 不一致')
      }
      for (const cancelledId of this.registry.cancelByEndpoint(endpoint)) {
        this.socket.send(JSON.stringify({ type: 'cancel', streamId: cancelledId }))
      }
      if (replacement === null) return
      const valid = assertValidStreamDescriptor(replacement, this.options.subject)
      const next = this.registry.register(valid)
      this.sendOpenCommand(next)
    } catch (error) {
      this.fail(error)
    }
  }

  private sendOpenCommand(stream: RegisteredStream): void {
    this.socket.send(
      JSON.stringify({
        type: 'open',
        streamId: stream.streamId,
        endpoint: stream.endpoint,
        payload: stream.payload,
      }),
    )
  }

  private enqueueIncomingFrame(data: RawData | UnknownRecord, isBinary: boolean): Promise<void> {
    // 严格按到达顺序串行消费，防止异步 onItem 重排或早于关闭前丢帧。
    this.deliveryQueue = this.deliveryQueue.then(async () => {
      if (this.settled || this.deliveryHalted) return
      try {
        const envelope = parseMuxEnvelope(
          data,
          isBinary,
          this.options.maxFrameBytes,
          this.options.subject,
        )
        await this.dispatchEnvelope(envelope)
      } catch (error) {
        this.deliveryHalted = true
        this.fail(error)
      }
    })
    return this.deliveryQueue
  }

  private async dispatchEnvelope(envelope: DecodedMuxEnvelope): Promise<void> {
    if (this.registry.isCancelled(envelope.streamId)) {
      if (envelope.type === 'end' || envelope.type === 'error') {
        this.registry.retireCancelled(envelope.streamId)
      }
      return
    }
    const stream = this.registry.find(envelope.streamId)
    if (stream === undefined) {
      throw createProtocolError(this.options.subject, '收到未知逻辑流标识')
    }
    if (envelope.type === 'item') {
      await stream.onItem(envelope.value)
      return
    }
    if (envelope.type === 'end') {
      this.deliveryHalted = true
      this.settle({ kind: 'disconnected', reason: 'eof' })
      return
    }
    throw formatRemoteStreamFailure(stream.endpoint, envelope.error, this.options.subject)
  }

  private handleClose(code: number): void {
    // 等待已排队的异步投递全部落定后再决定终态，避免截断最后一帧投影。
    void this.deliveryQueue
      .then(() => {
        if (this.options.signal.aborted) {
          this.settle({ kind: 'aborted' })
          return
        }
        if (code === 1009) {
          this.fail(createProtocolError(this.options.subject, '单帧超过大小上限'))
          return
        }
        const gracefulEof = this.opened && (code === 1000 || code === 1005)
        this.settle({ kind: 'disconnected', reason: gracefulEof ? 'eof' : 'transport' })
      })
      .catch(error => this.fail(error))
  }

  private handleError(error: Error | undefined): void {
    if (this.options.signal.aborted) {
      this.settle({ kind: 'aborted' })
      return
    }
    if (isOversizedSocketError(error)) {
      this.fail(createProtocolError(this.options.subject, '单帧超过大小上限'))
      return
    }
    this.settle({ kind: 'disconnected', reason: 'transport' })
  }

  private handleUnexpectedResponse(statusCode: number): void {
    if (statusCode === 404) {
      this.settle({ kind: 'capability-unavailable' })
      return
    }
    this.fail(new Error(`运行核心 ${this.options.subject}连接失败：HTTP ${String(statusCode)}`))
  }

  private detachListeners(): void {
    this.stopSelection?.()
    this.stopSelection = undefined
    this.options.signal.removeEventListener('abort', this.onAbort)
    this.socket.removeAllListeners()
  }

  private closeGracefully(): void {
    if (this.socket.readyState === 'open') {
      for (const stream of this.registry.listActive()) {
        try {
          this.socket.send(JSON.stringify({ type: 'cancel', streamId: stream.streamId }))
        } catch {
          break
        }
      }
      this.socket.close()
      return
    }
    if (this.socket.readyState === 'connecting') {
      this.socket.terminate()
    }
  }

  private settle(result: DshRemoteStreamResult): void {
    if (this.settled) return
    this.settled = true
    this.detachListeners()
    this.closeGracefully()
    this.resolveSession(result)
  }

  private fail(error: unknown): void {
    if (this.settled) return
    this.settled = true
    this.detachListeners()
    this.socket.terminate()
    this.rejectSession(error)
  }
}

/**
 * 通过调用方注入的运行时载体承载一组白名单 Remote 逻辑流。
 * 逻辑流 endpoint 和 payload 均由主进程调用方固定，实际传输不建立网络连接。
 * @throws 未注入载体、逻辑流声明非法或收到协议错误帧时抛出中文错误。
 */
export async function followDshRemoteStreams(
  options: FollowDshRemoteStreamsOptions,
): Promise<DshRemoteStreamResult> {
  if (options.signal.aborted) return { kind: 'aborted' }
  const registry = new LogicalStreamRegistry(options.streams, options.subject)
  if (options.openSocket === undefined) {
    throw new Error('运行事件流必须由 MyDSH 消息载体提供')
  }
  const socket = options.openSocket(buildMuxUrl(options.targetUrl), {
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
    maxPayloadBytes: options.maxFrameBytes,
  })
  return new RemoteMuxSession(options, registry, socket).run()
}
