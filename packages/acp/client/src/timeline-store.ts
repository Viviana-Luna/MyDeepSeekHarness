/**
 * ACP 会话时间轴状态归并器：维护单会话的流式文本拼接、思考/回复阶段切换收口、
 * 工具调用 O(1) 原地增量更新与执行计划更新；支持 `session/load` 静默批量回放与本地快照水合。
 * 无监听者或批量回放期间跳过深拷贝与逐条广播，消除大历史恢复时的 CPU 与 GC 抖动。
 */
import { randomUUID } from 'node:crypto'
import type { AcpImageAttachment, AcpSessionEvent, AcpTimelineItem } from '../types.d.ts'
import { ACP_IMAGE_MAX_ITEMS } from './image-attachments.ts'
import type { NormalizedSessionUpdate } from './update-normalizer.ts'

const MAX_TIMELINE_ITEMS = 600

/** 单会话时间轴的增量状态容器。 */
export class AcpTimelineStore {
  private items: AcpTimelineItem[] = []
  private readonly toolIndexByCallId = new Map<string, number>()
  private readonly emit: (event: AcpSessionEvent) => void
  private readonly hasListeners: (() => boolean) | undefined
  private planIndex = -1
  private streamingAssistantIndex = -1
  private streamingThoughtIndex = -1
  private replaying = false

  /**
   * @param emit 时间轴条目新增、增量续写或原地更新时的事件回调。
   * @param hasListeners 可选监听者探测回调；无监听者时跳过 `structuredClone` 与事件构造。
   */
  constructor(emit: (event: AcpSessionEvent) => void, hasListeners?: () => boolean) {
    this.emit = emit
    this.hasListeners = hasListeners
  }

  /** 返回当前时间轴条目数。 */
  get length(): number {
    return this.items.length
  }

  /** 返回当前是否处于 `session/load` 批量回放阶段（避免外部观察到半成品时间轴）。 */
  isReplaying(): boolean {
    return this.replaying
  }

  /** 返回当前时间轴的深拷贝快照。 */
  snapshot(): AcpTimelineItem[] {
    return structuredClone(this.items)
  }

  /** 清空全部时间轴条目与索引（如 `session/resume` 降级回退至 `session/load` 前）。 */
  clear(): void {
    this.items = []
    this.toolIndexByCallId.clear()
    this.planIndex = -1
    this.streamingAssistantIndex = -1
    this.streamingThoughtIndex = -1
  }

  /** 从本地缓存水合历史时间轴，防御性收口流式标记并重建查找索引，不逐条广播事件。 */
  hydrate(cachedItems: readonly AcpTimelineItem[]): void {
    const sliced =
      cachedItems.length > MAX_TIMELINE_ITEMS
        ? cachedItems.slice(cachedItems.length - MAX_TIMELINE_ITEMS)
        : cachedItems
    const next: AcpTimelineItem[] = []
    for (const raw of sliced) {
      const cloned = structuredClone(raw)
      if ((cloned.kind === 'assistant' || cloned.kind === 'thought') && cloned.streaming) {
        cloned.streaming = false
      }
      next.push(cloned)
    }
    this.items = next
    this.rebuildIndices()
  }

  /** 开启静默批量回放模式：跳过逐条 `structuredClone`、`emit` 与 `shift()`，在 `endReplay()` 统一裁剪收口。 */
  beginReplay(): void {
    this.replaying = true
  }

  /** 结束静默批量回放模式，一次性裁剪超限头部并收口所有尾部流式状态。 */
  endReplay(): void {
    if (this.items.length > MAX_TIMELINE_ITEMS) {
      this.items = this.items.slice(this.items.length - MAX_TIMELINE_ITEMS)
      this.rebuildIndices()
    }
    this.finishStreaming()
    this.replaying = false
  }

  /** 追加一条完整时间轴记录并按需推送 `item-upsert` 事件。 */
  append(item: AcpTimelineItem): void {
    if (!this.replaying && this.items.length >= MAX_TIMELINE_ITEMS) {
      this.trimHeadOne()
    }
    const index = this.items.length
    this.items.push(item)
    if (item.kind === 'assistant' && item.streaming) this.streamingAssistantIndex = index
    if (item.kind === 'thought' && item.streaming) this.streamingThoughtIndex = index
    if (item.kind === 'tool') this.toolIndexByCallId.set(item.toolCallId, index)
    if (item.kind === 'plan') this.planIndex = index
    this.emitUpsert(item)
  }

  /** 合并追加用户回放文本块与图片附件。 */
  appendUserChunk(delta: string, images?: readonly AcpImageAttachment[]): void {
    this.finishStreaming()
    const incomingImages = images ?? []
    const last = this.items.at(-1)
    if (last && last.kind === 'user') {
      if (incomingImages.length === 0) {
        const updated = { ...last, text: `${last.text}${delta}` }
        this.items[this.items.length - 1] = updated
        this.emitDelta(updated.id, 'user', delta)
        return
      }
      const existingImages = last.images ?? []
      const mergedImages = [...existingImages, ...incomingImages].slice(0, ACP_IMAGE_MAX_ITEMS)
      const updated = { ...last, text: `${last.text}${delta}`, images: mergedImages }
      this.items[this.items.length - 1] = updated
      this.emitUpsert(updated)
      return
    }
    this.append({
      kind: 'user',
      id: randomUUID(),
      text: delta,
      ...(incomingImages.length > 0 ? { images: [...incomingImages] } : {}),
      createdAt: Date.now(),
    })
  }

  /** 合并追加流式思考块（自动收口先前的正文流块）。 */
  appendThoughtChunk(delta: string): void {
    this.finishStreaming('assistant')
    const last = this.items.at(-1)
    if (last && last.kind === 'thought' && last.streaming) {
      const updated = { ...last, text: `${last.text}${delta}` }
      this.items[this.items.length - 1] = updated
      this.emitDelta(updated.id, 'thought', delta)
      return
    }
    this.append({
      kind: 'thought',
      id: randomUUID(),
      text: delta,
      streaming: true,
      createdAt: Date.now(),
    })
  }

  /** 合并追加流式正文块（自动收口先前的思考流块）。 */
  appendAssistantChunk(delta: string): void {
    this.finishStreaming('thought')
    const last = this.items.at(-1)
    if (last && last.kind === 'assistant' && last.streaming) {
      const updated = { ...last, text: `${last.text}${delta}` }
      this.items[this.items.length - 1] = updated
      this.emitDelta(updated.id, 'assistant', delta)
      return
    }
    this.append({
      kind: 'assistant',
      id: randomUUID(),
      text: delta,
      streaming: true,
      createdAt: Date.now(),
    })
  }

  /** 收口所有（或指定类型）仍标记为流式输出的思考/正文条目，防止旧消息残留光标。 */
  finishStreaming(onlyKind?: 'assistant' | 'thought'): void {
    if (onlyKind !== 'thought' && this.streamingAssistantIndex >= 0) {
      const idx = this.streamingAssistantIndex
      this.streamingAssistantIndex = -1
      this.settleStreamingAt(idx)
    }
    if (onlyKind !== 'assistant' && this.streamingThoughtIndex >= 0) {
      const idx = this.streamingThoughtIndex
      this.streamingThoughtIndex = -1
      this.settleStreamingAt(idx)
    }
  }

  /** 按 `toolCallId` O(1) 原地合并工具调用状态、输出预览与差异块。 */
  upsertToolCall(update: Extract<NormalizedSessionUpdate, { kind: 'tool' }>): void {
    this.finishStreaming()
    const index = this.toolIndexByCallId.get(update.toolCallId) ?? -1
    const previous =
      index >= 0 && this.items[index]?.kind === 'tool'
        ? (this.items[index] as Extract<AcpTimelineItem, { kind: 'tool' }>)
        : null
    const merged: Extract<AcpTimelineItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: previous?.id ?? `tool:${update.toolCallId}`,
      toolCallId: update.toolCallId,
      toolName: update.toolName ?? previous?.toolName ?? null,
      title: update.title ?? previous?.title ?? '执行工具',
      toolKind: update.toolKind ?? previous?.toolKind ?? null,
      status: update.status ?? previous?.status ?? 'in_progress',
      inputPreview: update.inputPreview ?? previous?.inputPreview ?? null,
      outputText: update.outputText ?? previous?.outputText ?? null,
      diffs: update.diffs.length > 0 ? update.diffs : (previous?.diffs ?? []),
      updatedAt: Date.now(),
    }
    if (previous !== null && index >= 0) {
      this.items[index] = merged
      this.emitUpsert(merged)
      return
    }
    this.append(merged)
  }

  /** 原地更新或插入 ACP 执行计划列表。 */
  upsertPlan(entries: Extract<NormalizedSessionUpdate, { kind: 'plan' }>['entries']): void {
    const existing =
      this.planIndex >= 0 && this.items[this.planIndex]?.kind === 'plan'
        ? this.items[this.planIndex]!
        : null
    const item: Extract<AcpTimelineItem, { kind: 'plan' }> = {
      kind: 'plan',
      id: existing ? existing.id : 'acp-plan',
      entries,
      updatedAt: Date.now(),
    }
    if (existing !== null) {
      this.items[this.planIndex] = item
      this.emitUpsert(item)
      return
    }
    this.append(item)
  }

  private shouldEmit(): boolean {
    if (this.replaying) return false
    return this.hasListeners ? this.hasListeners() : true
  }

  private emitUpsert(item: AcpTimelineItem): void {
    if (!this.shouldEmit()) return
    this.emit({ type: 'item-upsert', item: structuredClone(item) })
  }

  private emitDelta(id: string, kind: 'user' | 'assistant' | 'thought', delta: string): void {
    if (!this.shouldEmit()) return
    this.emit({ type: 'item-delta', id, kind, delta })
  }

  private settleStreamingAt(index: number): void {
    if (index < 0 || index >= this.items.length) return
    const item = this.items[index]
    if (!item || (item.kind !== 'assistant' && item.kind !== 'thought') || !item.streaming) return
    const updated = { ...item, streaming: false }
    this.items[index] = updated
    this.emitUpsert(updated)
  }

  private trimHeadOne(): void {
    this.items.shift()
    this.rebuildIndices()
  }

  private rebuildIndices(): void {
    this.toolIndexByCallId.clear()
    this.planIndex = -1
    this.streamingAssistantIndex = -1
    this.streamingThoughtIndex = -1
    for (let index = 0; index < this.items.length; index += 1) {
      const item = this.items[index]!
      if (item.kind === 'tool') this.toolIndexByCallId.set(item.toolCallId, index)
      else if (item.kind === 'plan') this.planIndex = index
      else if (item.kind === 'assistant' && item.streaming) this.streamingAssistantIndex = index
      else if (item.kind === 'thought' && item.streaming) this.streamingThoughtIndex = index
    }
  }
}
