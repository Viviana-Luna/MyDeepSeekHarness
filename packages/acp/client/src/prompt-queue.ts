/**
 * ACP 单会话待发送提示词队列：在后台 Runtime 内串行调度 `session/prompt`，
 * 支持运行中追加排队、纯文本行内编辑、移除、插队抢占（先 `session/cancel` 再发）以及点击停止后保活待发项。
 * 随所属 `LiveAcpSessionClient.close()` 统一调用 `dispose()` 清空并唤醒挂起调用。
 */
import { randomUUID } from 'node:crypto'
import type {
  AcpFileAttachment,
  AcpFolderAttachment,
  AcpImageAttachment,
  AcpQueuedPromptItem,
  AcpQueuedPromptPayload,
  AcpReadQueueItemRequest,
  AcpSessionEvent,
  AcpUpdateQueueRequest,
} from '../types.d.ts'

const MAX_QUEUED_PROMPTS = 32
const MAX_EDITABLE_TEXT_BYTES = 16 * 1024
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u

interface QueuedPromptEntry {
  readonly id: string
  text: string
  readonly images: readonly AcpImageAttachment[]
  readonly files: readonly AcpFileAttachment[]
  readonly folders: readonly AcpFolderAttachment[]
  readonly createdAt: number
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

function toPublicItem(entry: QueuedPromptEntry): AcpQueuedPromptItem {
  return {
    id: entry.id,
    text: entry.text,
    imageCount: entry.images.length,
    ...(entry.files.length > 0 ? { fileCount: entry.files.length } : {}),
    ...(entry.folders.length > 0 ? { folderCount: entry.folders.length } : {}),
    editable:
      entry.images.length === 0 &&
      entry.files.length === 0 &&
      entry.folders.length === 0 &&
      Buffer.byteLength(entry.text, 'utf8') <= MAX_EDITABLE_TEXT_BYTES,
    createdAt: entry.createdAt,
  }
}

/** 校验来自 Remote 边界的排队消息按需读取请求参数。 */
export function assertAcpQueueReadRequest(request: AcpReadQueueItemRequest): {
  readonly sessionId: string
  readonly itemId: string
} {
  if (!request || typeof request !== 'object') throw new Error('ACP 队列读取参数必须是对象')
  if (typeof request.sessionId !== 'string' || !UUID_PATTERN.test(request.sessionId)) {
    throw new Error('ACP 会话标识无效')
  }
  if (typeof request.itemId !== 'string' || !UUID_PATTERN.test(request.itemId)) {
    throw new Error('ACP 排队消息标识无效')
  }
  return { sessionId: request.sessionId, itemId: request.itemId }
}

/** 校验来自 Remote 边界的队列修改请求参数。 */
export function assertAcpQueueUpdateRequest(request: AcpUpdateQueueRequest): {
  readonly sessionId: string
  readonly itemId: string
  readonly action: 'remove' | 'steer' | 'edit' | 'reorder'
  readonly text: string | null
  readonly targetIndex: number | null
} {
  if (!request || typeof request !== 'object') throw new Error('ACP 队列操作参数必须是对象')
  if (typeof request.sessionId !== 'string' || !UUID_PATTERN.test(request.sessionId)) {
    throw new Error('ACP 会话标识无效')
  }
  if (typeof request.itemId !== 'string' || !UUID_PATTERN.test(request.itemId)) {
    throw new Error('ACP 排队消息标识无效')
  }
  if (
    request.action !== 'remove' &&
    request.action !== 'steer' &&
    request.action !== 'edit' &&
    request.action !== 'reorder'
  ) {
    throw new Error('ACP 队列动作不受支持')
  }
  if (request.action === 'edit') {
    if (
      typeof request.text !== 'string' ||
      !request.text.trim() ||
      Buffer.byteLength(request.text, 'utf8') > MAX_EDITABLE_TEXT_BYTES
    ) {
      throw new Error('编辑后的排队消息不能为空或超过 16 KiB 上限')
    }
    return {
      sessionId: request.sessionId,
      itemId: request.itemId,
      action: 'edit',
      text: request.text,
      targetIndex: null,
    }
  }
  if (request.action === 'reorder') {
    if (
      typeof request.targetIndex !== 'number' ||
      !Number.isSafeInteger(request.targetIndex) ||
      request.targetIndex < 0 ||
      request.targetIndex >= MAX_QUEUED_PROMPTS
    ) {
      throw new Error('ACP 排队消息目标位置无效')
    }
    return {
      sessionId: request.sessionId,
      itemId: request.itemId,
      action: 'reorder',
      text: null,
      targetIndex: request.targetIndex,
    }
  }
  return {
    sessionId: request.sessionId,
    itemId: request.itemId,
    action: request.action,
    text: null,
    targetIndex: null,
  }
}

/** 单条 ACP 提示词的完整入队与执行载荷。 */
export interface AcpPromptTurnPayload {
  readonly text: string
  readonly images: readonly AcpImageAttachment[]
  readonly files: readonly AcpFileAttachment[]
  readonly folders: readonly AcpFolderAttachment[]
  readonly hasMoreQueued: () => boolean
}

/** 构造 `AcpPromptQueue` 所需的底层执行与通知回调。 */
export interface AcpPromptQueueDeps {
  readonly isClosed: () => boolean
  readonly runSingleTurn?: (
    text: string,
    images: readonly AcpImageAttachment[],
    hasMoreQueued: () => boolean,
    files?: readonly AcpFileAttachment[],
  ) => Promise<void>
  readonly runSingleTurnPayload?: (payload: AcpPromptTurnPayload) => Promise<void>
  readonly cancelActiveTurn: () => void
  readonly emit: (event: AcpSessionEvent) => void
}

/** 提交提示词时的可选文件与文件夹附件载体（兼容旧版纯文件数组参数）。 */
export type AcpPromptExtraAttachments =
  | readonly AcpFileAttachment[]
  | {
      readonly files?: readonly AcpFileAttachment[]
      readonly folders?: readonly AcpFolderAttachment[]
    }

function resolveExtraAttachments(extras?: AcpPromptExtraAttachments): {
  readonly files: readonly AcpFileAttachment[]
  readonly folders: readonly AcpFolderAttachment[]
} {
  if (extras === undefined) return { files: [], folders: [] }
  if (Array.isArray(extras)) return { files: extras as readonly AcpFileAttachment[], folders: [] }
  const record = extras as {
    readonly files?: readonly AcpFileAttachment[]
    readonly folders?: readonly AcpFolderAttachment[]
  }
  return { files: record.files ?? [], folders: record.folders ?? [] }
}

/** 按会话串行消费用户提示词的 FIFO 队列控制器。 */
export class AcpPromptQueue {
  private readonly items: QueuedPromptEntry[] = []
  private readonly deps: AcpPromptQueueDeps
  private running = false
  private paused = false

  constructor(deps: AcpPromptQueueDeps) {
    this.deps = deps
  }

  /** 返回当前队列的公开只读副本。 */
  snapshot(): AcpQueuedPromptItem[] {
    return this.items.map(toPublicItem)
  }

  /** 按标识读取单条排队消息的完整文本、图片、文件与文件夹附件（不改变队列状态）。 */
  readItem(itemId: string): AcpQueuedPromptPayload | null {
    const target = this.items.find(entry => entry.id === itemId)
    if (!target) return null
    return {
      id: target.id,
      text: target.text,
      images: [...target.images],
      ...(target.files.length > 0 ? { files: [...target.files] } : {}),
      ...(target.folders.length > 0 ? { folders: [...target.folders] } : {}),
    }
  }

  /** 返回待发队列是否已达到容量上限。 */
  isFull(): boolean {
    return (this.running || this.items.length > 0) && this.items.length >= MAX_QUEUED_PROMPTS
  }

  /** 返回后续是否仍有自动待发的队列项（未关闭且未因手动停止而暂停）。 */
  private hasAutoNext(): boolean {
    return !this.deps.isClosed() && !this.paused && this.items.length > 0
  }

  private notifyQueueChanged(): void {
    this.deps.emit({ type: 'queue-updated', queue: this.snapshot() })
  }

  /** 提交一条提示词：空闲且无积压时立即执行，否则入队（`steer` 为真时插到队首并中止当前轮）。 */
  submit(
    text: string,
    images: readonly AcpImageAttachment[] = [],
    steer = false,
    extras?: AcpPromptExtraAttachments,
  ): Promise<void> {
    const { files, folders } = resolveExtraAttachments(extras)
    if (this.deps.isClosed()) return Promise.reject(new Error('ACP 会话尚未就绪或已关闭'))
    if (
      text.trim().length === 0 &&
      images.length === 0 &&
      files.length === 0 &&
      folders.length === 0
    ) {
      return Promise.reject(new Error('ACP 消息内容与附件不能同时为空'))
    }
    if (!this.running && this.items.length === 0) {
      this.paused = false
      return this.executeImmediate({
        text,
        images,
        files,
        folders,
        hasMoreQueued: () => this.hasAutoNext(),
      })
    }
    if (this.items.length >= MAX_QUEUED_PROMPTS) {
      return Promise.reject(new Error(`待发队列最多容纳 ${String(MAX_QUEUED_PROMPTS)} 条消息`))
    }
    return new Promise<void>((resolve, reject) => {
      const entry: QueuedPromptEntry = {
        id: randomUUID(),
        text,
        images: [...images],
        files: [...files],
        folders: [...folders],
        createdAt: Date.now(),
        resolve,
        reject,
      }
      this.paused = false
      if (steer) {
        this.items.unshift(entry)
      } else {
        this.items.push(entry)
      }
      this.notifyQueueChanged()
      if (this.running) {
        if (steer) this.deps.cancelActiveTurn()
      } else {
        void this.drain()
      }
    })
  }

  /** 手动点击停止：中止当前正在运行的轮次，但保留已排队的后续消息并暂停自动续发。 */
  cancel(): void {
    if (this.running && this.items.length > 0) {
      this.paused = true
    }
    this.deps.cancelActiveTurn()
  }

  /** 在认证失效等阻塞错误后暂停自动消费后续排队消息，保留队列供用户恢复后继续发送。 */
  pause(): void {
    if (this.items.length > 0) this.paused = true
  }

  /** 对排队中的消息执行移除、纯文本编辑、调整顺序或插队立即发送。 */
  update(
    action: 'remove' | 'steer' | 'edit' | 'reorder',
    itemId: string,
    text?: string | null,
    targetIndex?: number | null,
  ): boolean {
    const index = this.items.findIndex(entry => entry.id === itemId)
    if (index < 0) return false
    const target = this.items[index]!
    if (action === 'remove') {
      this.items.splice(index, 1)
      if (this.items.length === 0) this.paused = false
      target.resolve()
      this.notifyQueueChanged()
      return true
    }
    if (action === 'edit') {
      if (
        target.images.length > 0 ||
        target.files.length > 0 ||
        target.folders.length > 0 ||
        !text?.trim()
      ) {
        return false
      }
      target.text = text
      this.notifyQueueChanged()
      return true
    }
    if (action === 'reorder') {
      if (
        typeof targetIndex !== 'number' ||
        !Number.isSafeInteger(targetIndex) ||
        targetIndex < 0
      ) {
        return false
      }
      const clampedTarget = Math.min(targetIndex, this.items.length - 1)
      if (clampedTarget !== index) {
        this.items.splice(index, 1)
        this.items.splice(clampedTarget, 0, target)
        this.notifyQueueChanged()
      }
      return true
    }
    if (index > 0) {
      this.items.splice(index, 1)
      this.items.unshift(target)
    }
    this.paused = false
    this.notifyQueueChanged()
    if (this.running) {
      this.deps.cancelActiveTurn()
    } else {
      void this.drain()
    }
    return true
  }

  /** 会话关闭时清空所有排队项并唤醒等待 Promise，避免悬空挂起。 */
  dispose(): void {
    this.paused = false
    if (this.items.length === 0) return
    const cleared = this.items.splice(0, this.items.length)
    for (const item of cleared) item.resolve()
  }

  private invokeTurn(payload: AcpPromptTurnPayload): Promise<void> {
    if (this.deps.runSingleTurnPayload) return this.deps.runSingleTurnPayload(payload)
    if (this.deps.runSingleTurn) {
      return this.deps.runSingleTurn(
        payload.text,
        payload.images,
        payload.hasMoreQueued,
        payload.files,
      )
    }
    return Promise.reject(new Error('ACP 提示词队列缺少执行回调'))
  }

  private async executeImmediate(payload: AcpPromptTurnPayload): Promise<void> {
    this.running = true
    try {
      await this.invokeTurn(payload)
    } finally {
      if (this.hasAutoNext()) {
        void this.drainLoop()
      } else {
        this.running = false
      }
    }
  }

  private async drain(): Promise<void> {
    if (this.running) return
    this.running = true
    await this.drainLoop()
  }

  private async drainLoop(): Promise<void> {
    try {
      while (this.hasAutoNext()) {
        const next = this.items.shift()!
        this.notifyQueueChanged()
        try {
          // oxlint-disable-next-line no-await-in-loop -- 同一会话的提示词必须按序串行提交给 ACP 引擎。
          await this.invokeTurn({
            text: next.text,
            images: next.images,
            files: next.files,
            folders: next.folders,
            hasMoreQueued: () => this.hasAutoNext(),
          })
          next.resolve()
        } catch (error) {
          next.reject(error)
        }
      }
    } finally {
      this.running = false
    }
  }
}
