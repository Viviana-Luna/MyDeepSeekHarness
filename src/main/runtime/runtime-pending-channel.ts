/**
 * 主进程到运行核心子进程的正向请求与背压流通道。
 * 运行在 Electron 主进程；维护在途 `call` / `internal-call` / `open` 请求表、并发上限、
 * 桌面窗口令牌注入、有界超时取消，以及流事件 FIFO 串行消费与 `ack` 背压回报；
 * 子进程退出或监督器停止时经由 `rejectAll()` 统一拒绝并清空在途条目。
 */

import { randomUUID } from 'node:crypto'
import type { UtilityProcess } from 'electron'
import { GIT_AI_REPLY_TIMEOUT_MS } from '../../shared/git-ai.ts'
import { assertBoundedPayload, isRecord } from '../../shared/validation.ts'

const MAX_PENDING_REQUESTS = 256
const MAX_ENDPOINT_LENGTH = 512
const OUTGOING_PAYLOAD_MAX_BYTES = 64 * 1024 * 1024 - 4_096
const DEFAULT_CALL_TIMEOUT_MS = 300_000
const WINDOW_TOKEN_PREFIXES = ['mydshSsh/', 'mydshDatabase/', 'mydshAcp/'] as const

/** 发往运行核心子进程的正向请求描述。 */
export interface OutgoingRuntimeRequest {
  readonly type: 'call' | 'internal-call' | 'open'
  readonly endpoint: string
  readonly payload: unknown
  readonly signal?: AbortSignal
  readonly onItem?: (value: unknown) => Promise<void>
}

/** 运行核心返回给正向请求表的回复或流事件消息。 */
export interface PendingReplyMessage {
  readonly type: string
  readonly id?: string
  readonly value?: unknown
  readonly result?: {
    readonly ok: boolean
    readonly value?: unknown
    readonly error?: { readonly message: string }
  }
  readonly error?: { readonly message: string }
}

interface PendingEntry {
  resolve(value: unknown): void
  reject(reason: unknown): void
  onItem?: (value: unknown) => Promise<void>
  deliveryChain?: Promise<void>
}

function createCallDeadlineSignal(
  endpoint: string,
  payload: unknown,
  externalSignal?: AbortSignal,
): AbortSignal {
  const isGitAiExecution =
    endpoint === 'mydshWorkspace/call' &&
    isRecord(payload) &&
    isRecord(payload.args) &&
    payload.args.operation === 'gitAiExecute'
  const deadline = AbortSignal.timeout(
    isGitAiExecution ? GIT_AI_REPLY_TIMEOUT_MS : DEFAULT_CALL_TIMEOUT_MS,
  )
  return externalSignal === undefined ? deadline : AbortSignal.any([externalSignal, deadline])
}

function requiresWindowToken(endpoint: string): boolean {
  return WINDOW_TOKEN_PREFIXES.some(prefix => endpoint.startsWith(prefix))
}

/**
 * 管理主进程发往运行核心子进程的正向 RPC 与背压事件流生命周期。
 */
export class RuntimePendingChannel {
  private readonly entries = new Map<string, PendingEntry>()

  constructor(
    private readonly getWindowToken: () => string,
    private readonly postToChild: (child: UtilityProcess, message: unknown) => boolean,
  ) {}

  async send(child: UtilityProcess, spec: OutgoingRuntimeRequest): Promise<unknown> {
    if (this.entries.size >= MAX_PENDING_REQUESTS) {
      throw new Error('运行请求过多，请等待已有请求完成')
    }
    if (typeof spec.endpoint !== 'string' || spec.endpoint.length > MAX_ENDPOINT_LENGTH) {
      throw new Error('运行接口名称无效')
    }
    const payload = this.preparePayload(spec.endpoint, spec.payload)
    const requestSignal =
      spec.type === 'open'
        ? spec.signal
        : createCallDeadlineSignal(spec.endpoint, payload, spec.signal)
    requestSignal?.throwIfAborted()

    const requestId = randomUUID()
    let onAbort: (() => void) | undefined
    try {
      return await new Promise<unknown>((resolve, reject) => {
        onAbort = () => {
          this.entries.delete(requestId)
          this.postToChild(child, { type: 'cancel', id: requestId })
          reject(requestSignal?.reason ?? new Error('请求已取消'))
        }
        this.entries.set(requestId, {
          resolve,
          reject,
          ...(spec.onItem === undefined ? {} : { onItem: spec.onItem }),
        })
        requestSignal?.addEventListener('abort', onAbort, { once: true })
        const sent = this.postToChild(child, {
          type: spec.type,
          id: requestId,
          endpoint: spec.endpoint,
          payload,
        })
        if (!sent) reject(new Error('运行核心通信已关闭'))
      })
    } finally {
      if (onAbort !== undefined) requestSignal?.removeEventListener('abort', onAbort)
      this.entries.delete(requestId)
    }
  }

  handleReply(child: UtilityProcess, message: PendingReplyMessage): void {
    if (typeof message.id !== 'string') return
    const streamId = message.id
    const entry = this.entries.get(streamId)
    if (entry === undefined) return

    if (message.type === 'item') {
      this.enqueueStreamItem(child, streamId, entry, message.value)
      return
    }
    const settle = (): void => {
      if (this.entries.get(streamId) !== entry) return
      this.entries.delete(streamId)
      if (message.type === 'stream-error') {
        entry.reject(new Error(message.error?.message ?? '运行事件流失败'))
      } else {
        entry.resolve(message.type === 'result' ? message.result : undefined)
      }
    }
    if (entry.deliveryChain !== undefined) {
      void entry.deliveryChain.then(settle, settle)
    } else {
      settle()
    }
  }

  rejectAll(error: Error, childToCancel?: UtilityProcess): void {
    for (const [id, entry] of this.entries) {
      if (childToCancel !== undefined) {
        this.postToChild(childToCancel, { type: 'cancel', id })
      }
      entry.reject(error)
    }
    this.entries.clear()
  }

  private preparePayload(endpoint: string, rawPayload: unknown): unknown {
    let payload = rawPayload
    // 只有主进程发出的桌面调用携带当代窗口凭据；Agent 直接调用 Gateway 无法伪造窗口身份。
    if (requiresWindowToken(endpoint)) {
      if (!isRecord(payload) || !isRecord(payload.args)) {
        throw new Error('连接请求参数无效')
      }
      payload = { ...payload, args: { ...payload.args, windowToken: this.getWindowToken() } }
    }
    assertBoundedPayload(payload, OUTGOING_PAYLOAD_MAX_BYTES)
    return payload
  }

  private enqueueStreamItem(
    child: UtilityProcess,
    streamId: string,
    entry: PendingEntry,
    value: unknown,
  ): void {
    // 按 FIFO 串行消费在途流事件，确保滑动窗口下事件顺序与消费后 ACK 背压语义一致。
    entry.deliveryChain = (entry.deliveryChain ?? Promise.resolve()).then(async () => {
      if (this.entries.get(streamId) !== entry) return
      try {
        await entry.onItem?.(value)
        if (
          this.entries.get(streamId) === entry &&
          !this.postToChild(child, { type: 'ack', id: streamId })
        ) {
          this.entries.delete(streamId)
          entry.reject(new Error('运行事件流已断开'))
        }
      } catch (error) {
        this.entries.delete(streamId)
        this.postToChild(child, { type: 'cancel', id: streamId })
        entry.reject(error)
      }
    })
  }
}
