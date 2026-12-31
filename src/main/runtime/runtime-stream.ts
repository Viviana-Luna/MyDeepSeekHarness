/**
 * 主进程进程内 Remote 事件流载体适配器。
 * 运行在 Electron 主进程；将 `MydshRuntimeSupervisor.follow` 包装为 `RemoteStreamSocket` 接口，
 * 使已验证的 DSH 多路复用逻辑流解析器完全通过 Electron 内部消息通道工作，不建立网络连接；
 * 载体关闭时中止并清理所有在途逻辑流的 `AbortController`。
 */

import type { UnknownRecord } from '../../shared/validation.ts'
import type { OpenRemoteStreamSocket, RemoteStreamSocket } from '../host/remote-stream.ts'
import type { MydshRuntimeSupervisor } from './runtime-supervisor.ts'

const MAX_CONCURRENT_STREAMS = 64

type SocketEventName = 'open' | 'message' | 'close' | 'error' | 'unexpected'
type AnyListener = (...args: never[]) => void | Promise<void>

interface ControlCommandFrame {
  readonly type: string
  readonly streamId: string
  readonly endpoint: string
  readonly payload: unknown
}

function buildServerEnvelope(
  type: 'item' | 'end' | 'error',
  streamId: string,
  payload?: unknown,
): UnknownRecord {
  if (type === 'item') return { type, streamId, value: payload }
  if (type === 'error') {
    return {
      type,
      streamId,
      error: { code: 'mydsh/runtime', message: String(payload), details: {} },
    }
  }
  return { type, streamId }
}

class InProcessRuntimeSocket implements RemoteStreamSocket {
  private currentState: RemoteStreamSocket['readyState'] = 'connecting'
  private readonly listeners = new Map<SocketEventName, Set<AnyListener>>()
  private readonly activeStreams = new Map<string, AbortController>()

  constructor(private readonly runtime: MydshRuntimeSupervisor) {
    queueMicrotask(() => {
      if (this.currentState !== 'connecting') return
      this.currentState = 'open'
      void this.emit('open').catch(() => this.close())
    })
  }

  get readyState(): RemoteStreamSocket['readyState'] {
    return this.currentState
  }

  onOpen(listener: () => void): void {
    this.addListener('open', listener)
  }

  onMessage(listener: Parameters<RemoteStreamSocket['onMessage']>[0]): void {
    this.addListener('message', listener as AnyListener)
  }

  onClose(listener: (code: number) => void): void {
    this.addListener('close', listener)
  }

  onError(listener: (error?: Error) => void): void {
    this.addListener('error', listener)
  }

  onUnexpectedResponse(listener: (statusCode: number) => void): void {
    this.addListener('unexpected', listener)
  }

  removeAllListeners(): void {
    this.listeners.clear()
  }

  close = (): void => {
    if (this.currentState === 'closed') return
    this.currentState = 'closed'
    for (const controller of this.activeStreams.values()) {
      controller.abort()
    }
    this.activeStreams.clear()
    void this.emit('close', 1000).catch(() => {})
  }

  terminate = (): void => {
    this.close()
  }

  send(text: string): void {
    if (this.currentState !== 'open') throw new Error('运行流载体尚未打开')
    const command = JSON.parse(text) as ControlCommandFrame
    if (command.type === 'cancel') {
      this.cancelStream(command.streamId)
      return
    }
    if (command.type !== 'open') throw new Error('运行核心收到未知的流操作')
    this.openStream(command)
  }

  private addListener(event: SocketEventName, listener: AnyListener): void {
    const group = this.listeners.get(event) ?? new Set<AnyListener>()
    group.add(listener)
    this.listeners.set(event, group)
  }

  private async emit(event: SocketEventName, ...args: unknown[]): Promise<void> {
    const group = this.listeners.get(event)
    if (group === undefined || group.size === 0) return
    await Promise.all([...group].map(listener => listener(...(args as never[]))))
  }

  private cancelStream(streamId: string): void {
    const controller = this.activeStreams.get(streamId)
    if (controller === undefined) return
    this.activeStreams.delete(streamId)
    controller.abort()
  }

  private openStream(command: ControlCommandFrame): void {
    if (
      this.activeStreams.has(command.streamId) ||
      this.activeStreams.size >= MAX_CONCURRENT_STREAMS
    ) {
      throw new Error('运行流标识重复或超过并发上限')
    }
    const controller = new AbortController()
    this.activeStreams.set(command.streamId, controller)
    // 直接递交结构化帧对象给进程内解析器，避免每帧 JSON/UTF-8 重复编解码开销。
    const deliver = async (kind: 'item' | 'end' | 'error', value?: unknown): Promise<void> => {
      if (this.currentState !== 'open' || controller.signal.aborted) return
      await this.emit('message', buildServerEnvelope(kind, command.streamId, value), false)
    }
    void this.runtime
      .follow(command.endpoint, command.payload, controller.signal, value => deliver('item', value))
      .then(
        () => deliver('end'),
        error => deliver('error', error instanceof Error ? error.message : error),
      )
      .catch(this.close)
      .finally(() => {
        this.activeStreams.delete(command.streamId)
      })
  }
}

/**
 * 创建基于 `MydshRuntimeSupervisor` 消息通道的进程内 Remote 事件流载体工厂。
 */
export function createRuntimeStreamCarrier(
  runtime: MydshRuntimeSupervisor,
): OpenRemoteStreamSocket {
  return () => new InProcessRuntimeSocket(runtime)
}
