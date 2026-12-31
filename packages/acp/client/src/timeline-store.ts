/**
 * ACP 会话时间轴状态归并器：维护单会话的流式文本拼接、思考/回复阶段切换收口、
 * 工具调用 O(1) 原地增量更新与执行计划更新；支持 `session/load` 静默批量回放与本地快照水合。
 * 无监听者或批量回放期间跳过深拷贝与逐条广播，消除大历史恢复时的 CPU 与 GC 抖动。
 */
import { randomUUID } from 'node:crypto'
import type {
  AcpFileAttachment,
  AcpImageAttachment,
  AcpMediaRef,
  AcpSessionEvent,
  AcpTimelineItem,
  AcpUserFolderSummary,
} from '../types.d.ts'
import { ACP_FILE_MAX_ITEMS } from './file-attachments.ts'
import { ACP_IMAGE_MAX_ITEMS } from './image-attachments.ts'
import { ACP_FOLDER_MAX_ITEMS } from './media-extractor.ts'
import {
  applyPlanTextEdits,
  derivePlanTitleFromMarkdown,
  normalizePlanPathKey,
  type AcpPlanUpdatePatch,
} from './plan-extractor.ts'
import type { NormalizedSessionUpdate } from './update-normalizer.ts'

const MAX_TIMELINE_ITEMS = 600
const MAX_MEDIA_REFS = 16
const MAX_ASSET_PATHS = 32
const MAX_MERGED_TOOL_OUTPUT_CHARS = 64_000

function isTerminalToolSignal(
  toolKind: string | null | undefined,
  toolName: string | null | undefined,
): boolean {
  const kind = (toolKind ?? '').trim().toLowerCase()
  if (kind === 'execute') return true
  const name = (toolName ?? '').trim().toLowerCase()
  return (
    name.includes('run_command') ||
    name.includes('exec_command') ||
    name.includes('bash') ||
    name.includes('pwsh') ||
    name.includes('shell')
  )
}

function mergeToolOutputText(input: {
  readonly previous: string | null | undefined
  readonly incoming: string | null
  readonly isDelta: boolean
  readonly isTerminal: boolean
}): string | null {
  const { previous, incoming, isDelta, isTerminal } = input
  if (incoming === null) return previous ?? null
  if (!previous) return incoming
  if (incoming === previous || incoming.startsWith(previous)) return incoming
  if (!isDelta && !isTerminal) return incoming
  if (!isDelta && previous.endsWith(incoming)) return previous
  const separator = previous.endsWith('\n') || incoming.startsWith('\n') ? '' : '\n'
  const combined = `${previous}${separator}${incoming}`
  if (combined.length <= MAX_MERGED_TOOL_OUTPUT_CHARS) return combined
  return `[较早输出已省略]\n${combined.slice(combined.length - MAX_MERGED_TOOL_OUTPUT_CHARS)}`
}

function mergeUniqueMediaRefs(
  existing: readonly AcpMediaRef[] | undefined,
  incoming: readonly AcpMediaRef[] | undefined,
): AcpMediaRef[] {
  const result = existing ? [...existing] : []
  for (const ref of incoming ?? []) {
    if (result.length >= MAX_MEDIA_REFS) break
    const duplicate = result.some(
      item =>
        (ref.attachmentId !== undefined && item.attachmentId === ref.attachmentId) ||
        (ref.sourcePath !== undefined && item.sourcePath === ref.sourcePath),
    )
    if (!duplicate) result.push(ref)
  }
  return result
}

function mergeUniqueStrings(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): string[] {
  const result = existing ? [...existing] : []
  for (const value of incoming ?? []) {
    if (result.length >= MAX_ASSET_PATHS) break
    if (!result.includes(value)) result.push(value)
  }
  return result
}

type AcpPlanItem = Extract<AcpTimelineItem, { kind: 'plan' }>

const FAILED_OR_REJECTED_TOOL_STATUSES = new Set([
  'failed',
  'error',
  'cancelled',
  'canceled',
  'rejected',
])
const COMPLETED_TOOL_STATUSES = new Set(['completed', 'done'])

function buildMergedPlanItem(input: {
  readonly id: string
  readonly base: AcpPlanItem | null
  readonly patch: AcpPlanUpdatePatch
  readonly nextMarkdown: string | null
  readonly inheritEntries: boolean
}): AcpPlanItem {
  const { id, base, patch, nextMarkdown, inheritEntries } = input
  const filePath = patch.filePath ?? base?.filePath ?? null
  const markdown = nextMarkdown ?? base?.markdown ?? null
  const title =
    patch.title ??
    (nextMarkdown !== null ? derivePlanTitleFromMarkdown(nextMarkdown, filePath) : null) ??
    base?.title ??
    null
  const summary = patch.summary ?? (inheritEntries ? (base?.summary ?? null) : null)
  let entries = patch.entries
  if (entries === undefined) {
    entries = inheritEntries ? (base?.entries ?? []) : []
  }
  return {
    kind: 'plan',
    id,
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(markdown ? { markdown } : {}),
    ...(filePath ? { filePath } : {}),
    entries,
    updatedAt: Date.now(),
  }
}

/** 单会话时间轴的增量状态容器。 */
export class AcpTimelineStore {
  private items: AcpTimelineItem[] = []
  private readonly toolIndexByCallId = new Map<string, number>()
  private readonly appliedPlanEditToolIds = new Set<string>()
  private readonly planToolContextByCallId = new Map<
    string,
    { readonly filePath: string | null; readonly summary: string | null }
  >()
  private readonly emit: (event: AcpSessionEvent) => void
  private readonly hasListeners: (() => boolean) | undefined
  private currentTurnPlanIndex = -1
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
    this.appliedPlanEditToolIds.clear()
    this.planToolContextByCallId.clear()
    this.currentTurnPlanIndex = -1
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
    this.appliedPlanEditToolIds.clear()
    this.planToolContextByCallId.clear()
    for (const raw of sliced) {
      const cloned = structuredClone(raw)
      if ((cloned.kind === 'assistant' || cloned.kind === 'thought') && cloned.streaming) {
        cloned.streaming = false
      }
      if (
        cloned.kind === 'tool' &&
        COMPLETED_TOOL_STATUSES.has(cloned.status.trim().toLowerCase())
      ) {
        this.appliedPlanEditToolIds.add(cloned.toolCallId)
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
    if (item.kind === 'user') this.currentTurnPlanIndex = -1
    if (item.kind === 'assistant' && item.streaming) this.streamingAssistantIndex = index
    if (item.kind === 'thought' && item.streaming) this.streamingThoughtIndex = index
    if (item.kind === 'tool') this.toolIndexByCallId.set(item.toolCallId, index)
    if (item.kind === 'plan') this.currentTurnPlanIndex = index
    this.emitUpsert(item)
  }

  /** 合并追加用户回放文本块、图片、普通文件与文件夹附件。 */
  appendUserChunk(
    delta: string,
    images?: readonly AcpImageAttachment[],
    files?: readonly AcpFileAttachment[],
    folders?: readonly AcpUserFolderSummary[],
  ): void {
    this.finishStreaming()
    const incomingImages = images ?? []
    const incomingFiles = files ?? []
    const incomingFolders = folders ?? []
    const last = this.items.at(-1)
    if (last && last.kind === 'user') {
      if (
        incomingImages.length === 0 &&
        incomingFiles.length === 0 &&
        incomingFolders.length === 0
      ) {
        const updated = { ...last, text: `${last.text}${delta}` }
        this.items[this.items.length - 1] = updated
        this.emitDelta(updated.id, 'user', delta)
        return
      }
      const mergedImages = [...(last.images ?? []), ...incomingImages].slice(0, ACP_IMAGE_MAX_ITEMS)
      const mergedFiles = [...(last.files ?? []), ...incomingFiles].slice(0, ACP_FILE_MAX_ITEMS)
      const mergedFolders = [...(last.folders ?? []), ...incomingFolders].slice(
        0,
        ACP_FOLDER_MAX_ITEMS,
      )
      const updated = {
        ...last,
        text: `${last.text}${delta}`,
        ...(mergedImages.length > 0 ? { images: mergedImages } : {}),
        ...(mergedFiles.length > 0 ? { files: mergedFiles } : {}),
        ...(mergedFolders.length > 0 ? { folders: mergedFolders } : {}),
      }
      this.items[this.items.length - 1] = updated
      this.emitUpsert(updated)
      return
    }
    this.append({
      kind: 'user',
      id: randomUUID(),
      text: delta,
      ...(incomingImages.length > 0 ? { images: [...incomingImages] } : {}),
      ...(incomingFiles.length > 0 ? { files: [...incomingFiles] } : {}),
      ...(incomingFolders.length > 0 ? { folders: [...incomingFolders] } : {}),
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

  /** 合并追加流式正文块与可选图片/资源引用（自动收口先前的思考流块；纯图片回复同样建条目）。 */
  appendAssistantChunk(
    delta: string,
    images?: readonly AcpMediaRef[],
    assets?: readonly string[],
  ): void {
    this.finishStreaming('thought')
    const hasMedia = (images?.length ?? 0) > 0 || (assets?.length ?? 0) > 0
    const last = this.items.at(-1)
    if (last && last.kind === 'assistant' && last.streaming) {
      if (!hasMedia) {
        const updated = { ...last, text: `${last.text}${delta}` }
        this.items[this.items.length - 1] = updated
        this.emitDelta(updated.id, 'assistant', delta)
        return
      }
      const mergedImages = mergeUniqueMediaRefs(last.images, images)
      const mergedAssets = mergeUniqueStrings(last.assets, assets)
      const updated: Extract<AcpTimelineItem, { kind: 'assistant' }> = {
        ...last,
        text: `${last.text}${delta}`,
        ...(mergedImages.length > 0 ? { images: mergedImages } : {}),
        ...(mergedAssets.length > 0 ? { assets: mergedAssets } : {}),
      }
      this.items[this.items.length - 1] = updated
      this.emitUpsert(updated)
      return
    }
    const initialImages = mergeUniqueMediaRefs(undefined, images)
    const initialAssets = mergeUniqueStrings(undefined, assets)
    this.append({
      kind: 'assistant',
      id: randomUUID(),
      text: delta,
      streaming: true,
      ...(initialImages.length > 0 ? { images: initialImages } : {}),
      ...(initialAssets.length > 0 ? { assets: initialAssets } : {}),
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

  /** 按 `toolCallId` O(1) 原地合并工具调用状态、输出预览、产出图片与差异块。 */
  upsertToolCall(
    update: Extract<NormalizedSessionUpdate, { kind: 'tool' }>,
    resolvedImages?: readonly AcpMediaRef[],
  ): void {
    this.finishStreaming()
    const index = this.toolIndexByCallId.get(update.toolCallId) ?? -1
    const previous =
      index >= 0 && this.items[index]?.kind === 'tool'
        ? (this.items[index] as Extract<AcpTimelineItem, { kind: 'tool' }>)
        : null
    const mergedImages = mergeUniqueMediaRefs(previous?.images, resolvedImages ?? update.mediaRefs)
    const mergedPaths = mergeUniqueStrings(previous?.paths, update.paths)
    const resolvedToolKind = update.toolKind ?? previous?.toolKind ?? null
    const resolvedToolName = update.toolName ?? previous?.toolName ?? null
    const resolvedTerminalId = update.terminalId ?? previous?.terminalId
    const resolvedDurationMs = update.durationMs ?? previous?.durationMs
    const mergedOutput = mergeToolOutputText({
      previous: previous?.outputText,
      incoming: update.outputText,
      isDelta: update.isOutputDelta === true,
      isTerminal: isTerminalToolSignal(resolvedToolKind, resolvedToolName),
    })
    const now = Date.now()
    const merged: Extract<AcpTimelineItem, { kind: 'tool' }> = {
      kind: 'tool',
      id: previous?.id ?? `tool:${update.toolCallId}`,
      toolCallId: update.toolCallId,
      toolName: resolvedToolName,
      title: update.title ?? previous?.title ?? '执行工具',
      toolKind: resolvedToolKind,
      status: update.status ?? previous?.status ?? 'in_progress',
      inputPreview: update.inputPreview ?? previous?.inputPreview ?? null,
      outputText: mergedOutput,
      diffs: update.diffs.length > 0 ? update.diffs : (previous?.diffs ?? []),
      ...(mergedImages.length > 0 ? { images: mergedImages } : {}),
      ...(mergedPaths.length > 0 ? { paths: mergedPaths } : {}),
      ...(resolvedTerminalId ? { terminalId: resolvedTerminalId } : {}),
      ...(resolvedDurationMs === undefined ? {} : { durationMs: resolvedDurationMs }),
      startedAt: previous?.startedAt ?? previous?.updatedAt ?? now,
      updatedAt: now,
    }
    if (previous !== null && index >= 0) {
      this.items[index] = merged
      this.emitUpsert(merged)
    } else {
      this.append(merged)
    }
    this.applyToolPlanUpdate(merged, update)
  }

  private applyToolPlanUpdate(
    merged: Extract<AcpTimelineItem, { kind: 'tool' }>,
    update: Extract<NormalizedSessionUpdate, { kind: 'tool' }>,
  ): void {
    const status = merged.status.trim().toLowerCase()
    if (update.planUpdate?.filePath) {
      this.planToolContextByCallId.set(merged.toolCallId, {
        filePath: update.planUpdate.filePath,
        summary: update.planUpdate.summary ?? null,
      })
    }
    // 失败、取消或被拒绝的工具调用不得向时间轴写入未生效的计划内容。
    if (FAILED_OR_REJECTED_TOOL_STATUSES.has(status)) return
    let patch = update.planUpdate
    // 首包通过 ArtifactMetadata 识别为计划工具、后续 tool_call_update 省略 rawInput 仅发 diff 时继续合并正文。
    if (!patch && update.diffs.length > 0) {
      const remembered = this.planToolContextByCallId.get(merged.toolCallId)
      if (remembered?.filePath) {
        const targetKey = normalizePlanPathKey(remembered.filePath)
        const matchedDiff = update.diffs.find(
          diff => normalizePlanPathKey(diff.path) === targetKey && diff.newText.trim().length > 0,
        )
        if (matchedDiff) {
          patch = {
            title: derivePlanTitleFromMarkdown(matchedDiff.newText, remembered.filePath),
            ...(remembered.summary ? { summary: remembered.summary } : {}),
            markdown: matchedDiff.newText,
            filePath: remembered.filePath,
            sourceToolCallId: merged.toolCallId,
          }
        }
      }
    }
    if (!patch) return
    // 待用户审批的 pending 工具调用不提前写入或修订计划，避免被拒绝后留下幻影修改。
    if (status === 'pending') return
    this.upsertPlan(patch)
  }

  /** 按当前轮次原地更新或插入 ACP 执行计划（支持标准步骤清单、Markdown 计划文档与增量修订补丁）。 */
  upsertPlan(patch: AcpPlanUpdatePatch): void {
    this.finishStreaming()
    const existing =
      this.currentTurnPlanIndex >= 0 && this.items[this.currentTurnPlanIndex]?.kind === 'plan'
        ? (this.items[this.currentTurnPlanIndex] as AcpPlanItem)
        : null
    const hasFullMarkdown = typeof patch.markdown === 'string' && patch.markdown.trim().length > 0
    const isIncrementalEdit = !hasFullMarkdown && Boolean(patch.edits && patch.edits.length > 0)
    const baseline =
      existing ?? (isIncrementalEdit ? this.findPreviousMarkdownPlan(patch.filePath) : null)
    const resolvedMarkdown = this.resolvePlanMarkdown(patch, baseline)
    const hasEntries = patch.entries !== undefined && patch.entries.length > 0
    if (resolvedMarkdown === null && !hasEntries) {
      if (existing === null) return
      if (patch.entries === undefined && !patch.title && !patch.summary && !patch.filePath) return
    }
    const item = buildMergedPlanItem({
      id: existing ? existing.id : `plan:${randomUUID()}`,
      base: existing ?? (isIncrementalEdit && resolvedMarkdown !== null ? baseline : null),
      patch,
      nextMarkdown: resolvedMarkdown,
      inheritEntries: existing !== null,
    })
    if (existing !== null) {
      this.items[this.currentTurnPlanIndex] = item
      this.emitUpsert(item)
      return
    }
    this.append(item)
  }

  private findPreviousMarkdownPlan(filePath: string | null | undefined): AcpPlanItem | null {
    const targetKey = normalizePlanPathKey(filePath)
    let fallback: AcpPlanItem | null = null
    for (let index = this.items.length - 1; index >= 0; index -= 1) {
      const item = this.items[index]
      if (!item || item.kind !== 'plan' || !item.markdown) continue
      const itemKey = normalizePlanPathKey(item.filePath)
      if (targetKey) {
        if (itemKey === targetKey) return item
        // 明确指定了目标文件路径时，禁止兜底修改另一路径的不同计划文档。
        if (itemKey === '' && fallback === null) fallback = item
        continue
      }
      if (fallback === null) fallback = item
    }
    return fallback
  }

  private resolvePlanMarkdown(
    patch: AcpPlanUpdatePatch,
    baseline: AcpPlanItem | null,
  ): string | null {
    if (typeof patch.markdown === 'string' && patch.markdown.trim().length > 0) {
      if (patch.sourceToolCallId) this.appliedPlanEditToolIds.add(patch.sourceToolCallId)
      return patch.markdown
    }
    if (!patch.edits || patch.edits.length === 0) return null
    if (patch.sourceToolCallId && this.appliedPlanEditToolIds.has(patch.sourceToolCallId)) {
      return null
    }
    if (!baseline?.markdown) return null
    const edited = applyPlanTextEdits(baseline.markdown, patch.edits)
    if (edited === null) return null
    if (patch.sourceToolCallId) this.appliedPlanEditToolIds.add(patch.sourceToolCallId)
    return edited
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
    this.currentTurnPlanIndex = -1
    this.streamingAssistantIndex = -1
    this.streamingThoughtIndex = -1
    for (let index = 0; index < this.items.length; index += 1) {
      const item = this.items[index]!
      if (item.kind === 'user') this.currentTurnPlanIndex = -1
      else if (item.kind === 'tool') this.toolIndexByCallId.set(item.toolCallId, index)
      else if (item.kind === 'plan') this.currentTurnPlanIndex = index
      else if (item.kind === 'assistant' && item.streaming) this.streamingAssistantIndex = index
      else if (item.kind === 'thought' && item.streaming) this.streamingThoughtIndex = index
    }
  }
}
