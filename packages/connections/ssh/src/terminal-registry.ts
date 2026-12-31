/**
 * 交互式 SSH 终端注册表：运行在后台 Runtime，管理活动 PTY 会话、1 MiB 回滚缓冲、输出合帧与事件流订阅。
 * 拥有每个活动终端的 `Client`、`ClientChannel` 与合帧定时器；终端关闭、连接变更或服务卸载时统一释放。
 */
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import type { Client, ClientChannel } from 'ssh2'
import type { SshTerminal, SshTerminalEvent } from '../types.d.ts'
import { assertTerminalDimensions } from './profile-store.ts'
import { closeClient } from './transport.ts'

const HISTORY_CHAR_LIMIT = 1024 * 1024
const COALESCE_WINDOW_MS = 16
const COALESCE_FLUSH_CHARS = 32 * 1024
const MAX_INPUT_BYTES = 65_536
const MAX_SUBSCRIBERS_PER_TERMINAL = 2
const MAX_SUBSCRIBER_BACKLOG_BYTES = 1024 * 1024
const MAX_SUBSCRIBER_BACKLOG_EVENTS = 1_024
const COMPACT_HEAD_THRESHOLD = 64

function noop(): void {}

/** 打开交互式 SSH PTY 终端的入参配置。 */
export interface OpenTerminalShellOptions {
  readonly client: Client
  readonly connectionId: string
  readonly name: string
  readonly columns: number
  readonly rows: number
  readonly signal: AbortSignal
  readonly safeMessage: (message: string) => string
}

class ScrollbackRing {
  private chunks: string[] = []
  private head = 0
  private charCount = 0

  append(text: string): void {
    if (!text) return
    if (text.length >= HISTORY_CHAR_LIMIT) {
      this.chunks = [text.slice(-HISTORY_CHAR_LIMIT)]
      this.head = 0
      this.charCount = this.chunks[0]!.length
      return
    }
    this.chunks.push(text)
    this.charCount += text.length
    this.trimToLimit()
    if (this.head >= COMPACT_HEAD_THRESHOLD && this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head)
      this.head = 0
    }
  }

  readAll(): string {
    if (this.head >= this.chunks.length) return ''
    return this.head === 0 ? this.chunks.join('') : this.chunks.slice(this.head).join('')
  }

  private trimToLimit(): void {
    while (this.charCount > HISTORY_CHAR_LIMIT && this.head < this.chunks.length) {
      const overflow = this.charCount - HISTORY_CHAR_LIMIT
      const oldest = this.chunks[this.head]!
      if (oldest.length <= overflow) {
        this.charCount -= oldest.length
        this.head += 1
      } else {
        this.chunks[this.head] = oldest.slice(overflow)
        this.charCount -= overflow
      }
    }
  }
}

interface ActiveTerminal {
  descriptor: SshTerminal
  readonly client: Client
  readonly channel: ClientChannel
  readonly history: ScrollbackRing
  readonly pendingChunks: string[]
  pendingChars: number
  coalesceTimer?: ReturnType<typeof setTimeout>
  closed: boolean
  readonly listeners: Set<(event: SshTerminalEvent) => void>
}

function requestPtyShell(options: OpenTerminalShellOptions): Promise<ClientChannel> {
  return new Promise<ClientChannel>((resolve, reject) => {
    const onAbort = (): void => {
      options.client.destroy()
      reject(new Error('SSH 终端创建已取消'))
    }
    options.signal.addEventListener('abort', onAbort, { once: true })
    options.client.shell(
      { cols: options.columns, rows: options.rows, term: 'xterm-256color' },
      (error, stream) => {
        options.signal.removeEventListener('abort', onAbort)
        if (error) {
          reject(error)
          return
        }
        if (options.signal.aborted) {
          stream.destroy()
          reject(new Error('SSH 终端创建已取消'))
          return
        }
        resolve(stream)
      },
    )
  })
}

function emitToListeners(terminal: ActiveTerminal, event: SshTerminalEvent): void {
  for (const listener of terminal.listeners) listener(event)
}

function clearPendingOutput(terminal: ActiveTerminal): void {
  if (terminal.coalesceTimer !== undefined) {
    clearTimeout(terminal.coalesceTimer)
    delete terminal.coalesceTimer
  }
  terminal.pendingChunks.length = 0
  terminal.pendingChars = 0
}

function flushTerminalOutput(terminal: ActiveTerminal): void {
  if (terminal.coalesceTimer !== undefined) {
    clearTimeout(terminal.coalesceTimer)
    delete terminal.coalesceTimer
  }
  if (terminal.pendingChunks.length === 0) return
  const merged = terminal.pendingChunks.join('')
  terminal.pendingChunks.length = 0
  terminal.pendingChars = 0
  terminal.history.append(merged)
  emitToListeners(terminal, { type: 'data', data: merged })
}

function wireTerminalStreams(
  terminal: ActiveTerminal,
  safeMessage: (message: string) => string,
): void {
  const decoder = new StringDecoder('utf8')
  const onChunk = (chunk: Buffer): void => {
    const text = decoder.write(chunk)
    if (!text) return
    if (terminal.coalesceTimer === undefined) {
      // 历史缓冲必须与实时广播同步提交，避免 16ms 窗口内新订阅的 snapshot 与合帧数据重复投递。
      terminal.history.append(text)
      emitToListeners(terminal, { type: 'data', data: text })
      terminal.coalesceTimer = setTimeout(() => flushTerminalOutput(terminal), COALESCE_WINDOW_MS)
      terminal.coalesceTimer.unref?.()
      return
    }
    terminal.pendingChunks.push(text)
    terminal.pendingChars += text.length
    if (terminal.pendingChars >= COALESCE_FLUSH_CHARS) flushTerminalOutput(terminal)
  }

  const markDisconnected = (reason: string | null): void => {
    if (terminal.closed) return
    flushTerminalOutput(terminal)
    terminal.closed = true
    terminal.client.destroy()
    terminal.descriptor = {
      ...terminal.descriptor,
      status: 'disconnected',
      message: reason === null ? null : safeMessage(reason),
    }
    emitToListeners(terminal, { type: 'status', terminal: { ...terminal.descriptor } })
  }

  terminal.channel.on('data', onChunk)
  terminal.channel.stderr.on('data', onChunk)
  terminal.client.on('error', error => markDisconnected(error.message))
  terminal.client.once('close', () => markDisconnected('SSH 连接已断开'))
  terminal.channel.on('error', (error: Error) => markDisconnected(error.message))
  terminal.channel.once('close', () => markDisconnected(null))
}

/** 管理所有活动交互式 SSH 终端的生命周期、输入输出与事件订阅。 */
export class SshTerminalRegistry {
  private readonly terminals = new Map<string, ActiveTerminal>()

  /** 当前存活的交互式终端数量。 */
  get size(): number {
    return this.terminals.size
  }

  /** 返回全部活动终端的公开摘要副本。 */
  listDescriptors(): SshTerminal[] {
    const items: SshTerminal[] = []
    for (const entry of this.terminals.values()) {
      items.push({ ...entry.descriptor })
    }
    return items
  }

  /**
   * 在已认证的 SSH 客户端上创建交互式 PTY Shell 并纳入注册表管理。
   * 成功后该 `client` 的释放职责移交本注册表；失败时由调用方负责回收 `client`。
   */
  async openShell(options: OpenTerminalShellOptions): Promise<SshTerminal> {
    const channel = await requestPtyShell(options)
    options.signal.throwIfAborted()
    const terminal: ActiveTerminal = {
      descriptor: {
        id: randomUUID(),
        connectionId: options.connectionId,
        name: options.name,
        status: 'connected',
        message: null,
      },
      client: options.client,
      channel,
      history: new ScrollbackRing(),
      pendingChunks: [],
      pendingChars: 0,
      closed: false,
      listeners: new Set(),
    }
    wireTerminalStreams(terminal, options.safeMessage)
    this.terminals.set(terminal.descriptor.id, terminal)
    return { ...terminal.descriptor }
  }

  /**
   * 向指定终端写入用户输入字节流。
   * @throws 输入超 64 KiB、终端不存在或连接已断开时抛出。
   */
  async writeInput(id: string, data: string): Promise<void> {
    if (typeof data !== 'string' || Buffer.byteLength(data) > MAX_INPUT_BYTES) {
      throw new Error('终端输入超过上限')
    }
    const terminal = this.requireTerminal(id)
    if (terminal.closed) throw new Error('SSH 连接已断开')
    await new Promise<void>((resolve, reject) => {
      terminal.channel.write(data, (error?: Error | null) => (error ? reject(error) : resolve()))
    })
  }

  /** 同步远端 PTY 窗口列数与行数。 */
  resizeTerminal(id: string, columns: number, rows: number): void {
    assertTerminalDimensions(columns, rows)
    const terminal = this.requireTerminal(id)
    if (!terminal.closed) terminal.channel.setWindow(rows, columns, 0, 0)
  }

  /** 关闭单个终端，广播断开状态并回收本地底层连接。 */
  async closeTerminal(id: string): Promise<void> {
    const terminal = this.terminals.get(id)
    if (!terminal) return
    clearPendingOutput(terminal)
    this.terminals.delete(id)
    terminal.closed = true
    terminal.descriptor = { ...terminal.descriptor, status: 'disconnected' }
    emitToListeners(terminal, { type: 'status', terminal: { ...terminal.descriptor } })
    terminal.listeners.clear()
    terminal.channel.destroy()
    await closeClient(terminal.client)
  }

  /** 关闭指定 SSH 连接名下的全部交互式终端。 */
  async closeForConnection(connectionId: string): Promise<void> {
    const matchingIds = [...this.terminals.values()]
      .filter(item => item.descriptor.connectionId === connectionId)
      .map(item => item.descriptor.id)
    await Promise.all(matchingIds.map(id => this.closeTerminal(id)))
  }

  /** 关闭注册表中全部交互式终端。 */
  async closeAll(): Promise<void> {
    await Promise.all([...this.terminals.keys()].map(id => this.closeTerminal(id)))
  }

  /**
   * 订阅指定终端的实时输出流：先推送完整历史快照，再持续推送增量数据与状态变化。
   * 单终端最多允许 2 个并发订阅，超出 1 MiB 或 1024 条未消费事件时触发背压中止。
   */
  async *subscribeEvents(id: string, signal: AbortSignal): AsyncIterable<SshTerminalEvent> {
    const terminal = this.requireTerminal(id)
    if (terminal.listeners.size >= MAX_SUBSCRIBERS_PER_TERMINAL) {
      throw new Error('SSH 终端订阅超过上限')
    }
    let queue: SshTerminalEvent[] = []
    let head = 0
    let queuedBytes = 0
    let overflowError: Error | undefined
    let notify = noop

    const onEvent = (event: SshTerminalEvent): void => {
      queuedBytes += event.type === 'data' ? event.data.length : 0
      const exceedsBudget =
        queuedBytes > MAX_SUBSCRIBER_BACKLOG_BYTES ||
        queue.length - head >= MAX_SUBSCRIBER_BACKLOG_EVENTS
      if (exceedsBudget) overflowError = new Error('终端输出积压，请关闭后重新连接')
      else queue.push(event)
      notify()
    }
    const onAbort = (): void => notify()
    terminal.listeners.add(onEvent)
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      yield {
        type: 'snapshot',
        data: terminal.history.readAll(),
        terminal: { ...terminal.descriptor },
      }
      while (!signal.aborted) {
        if (overflowError) throw overflowError
        if (head < queue.length) {
          const next = queue[head]!
          head += 1
          if (head >= COMPACT_HEAD_THRESHOLD && head * 2 >= queue.length) {
            queue = queue.slice(head)
            head = 0
          }
          if (next.type === 'data') queuedBytes -= next.data.length
          yield next
          continue
        }
        if (terminal.closed) return
        // oxlint-disable-next-line no-await-in-loop -- 异步事件流按序等待单次唤醒信号再产出下一帧。
        await new Promise<void>(resolve => {
          notify = resolve
        })
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      terminal.listeners.delete(onEvent)
    }
  }

  private requireTerminal(id: string): ActiveTerminal {
    const terminal = this.terminals.get(id)
    if (!terminal) throw new Error('SSH 终端已关闭')
    return terminal
  }
}
