/**
 * 会话待处理队列（queued / steering / context）的契约类型与有界安全投影解析器。
 *
 * 作为 `src/shared/session-live.ts` 的内部领域拆分模块，供主进程与 renderer 共享；
 * 仅处理纯队列数据结构裁剪、UTF-8 字节配额与撤回回填元数据提取，不持有运行时资源。
 */
import { boundedString, isRecord, type UnknownRecord } from './validation.ts'

/** 会话排队消息的投递位置：下轮排队、当前步插话或插件注入上下文。 */
export type SessionQueuePlacement = 'queued' | 'steering' | 'context'

/** 前端一次最多渲染的排队消息条数，超出部分计入 omittedCount。 */
export const DESKTOP_QUEUE_VISIBLE_LIMIT = 200

/** 单条排队消息预览文本的最大字符数。 */
export const DESKTOP_QUEUE_PREVIEW_LIMIT = 500

/** 单条排队消息允许在线编辑或撤回回填正文的最大 UTF-8 字节数（128 KiB）。 */
export const DESKTOP_QUEUE_EDIT_MAX_BYTES = 128 * 1024

/** 单条排队消息的在线文本编辑能力描述。 */
export type DesktopQueueEditCapability =
  | {
      readonly kind: 'editable-text'
      readonly text: string
    }
  | {
      readonly kind: 'read-only'
      readonly reason: 'non-text' | 'multiple-blocks' | 'text-too-large'
    }

/** 原生排队消息中可供撤回并回填输入框还原的图片附件引用。 */
export interface DesktopQueuedImageRef {
  readonly attachmentId: string
  readonly name: string
  readonly mediaType?: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly width?: number
  readonly height?: number
  readonly bytes?: number
}

/** 经安全收窄后的单条排队消息投影。 */
export interface DesktopQueuedMessage {
  readonly id: string
  readonly placement: SessionQueuePlacement
  readonly preview: string
  readonly previewTruncated: boolean
  readonly edit: DesktopQueueEditCapability
  /** 该条目是否允许撤回并将完整文本与图片附件回填到输入框重新编辑。 */
  readonly recallable?: boolean
  /** 未经预览截断的完整文本，供撤回回填输入框使用。 */
  readonly recallText?: string
  /** 供撤回回填输入框重新拉取的图片附件引用列表。 */
  readonly recallImages?: readonly DesktopQueuedImageRef[]
}

/** 会话待处理队列的权威快照（含可见切片与截断计数）。 */
export interface DesktopQueueSnapshot {
  readonly items: readonly DesktopQueuedMessage[]
  readonly totalCount: number
  readonly omittedCount: number
  readonly truncated: boolean
}

/** 空队列的不可变初始快照。 */
export const EMPTY_DESKTOP_QUEUE_SNAPSHOT: DesktopQueueSnapshot = Object.freeze({
  items: Object.freeze([]),
  totalCount: 0,
  omittedCount: 0,
  truncated: false,
})

/** 受信任本地 renderer 对排队消息允许发起的受控变更动作。 */
export type DesktopSessionQueueAction =
  | {
      readonly kind: 'edit'
      readonly content: readonly [{ readonly type: 'text'; readonly text: string }]
    }
  | {
      readonly kind: 'remove' | 'steer'
    }
  | {
      readonly kind: 'reorder'
      readonly targetIndex: number
    }

const MAX_QUEUE_ID_LENGTH = 512
const MAX_IMAGE_NAME_LENGTH = 255
const MAX_RECALL_IMAGES = 16
const ALLOWED_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])
const utf8Encoder = new TextEncoder()

interface QueueRecallExtraction {
  readonly recallable: boolean
  readonly recallText: string
  readonly recallImages: readonly DesktopQueuedImageRef[]
  readonly imagePreviewPrefix: string
}

function measureUtf8Length(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

function isQueuePlacement(value: unknown): value is SessionQueuePlacement {
  return value === 'queued' || value === 'steering' || value === 'context'
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function buildPreview(source: string): Pick<DesktopQueuedMessage, 'preview' | 'previewTruncated'> {
  const normalized = source.trim()
  const preview = normalized.slice(0, DESKTOP_QUEUE_PREVIEW_LIMIT)
  return {
    preview,
    previewTruncated: normalized.length > preview.length,
  }
}

function evaluateEditCapability(
  rawText: unknown,
  blocks: readonly UnknownRecord[],
): { readonly edit: DesktopQueueEditCapability; readonly previewSource: string } {
  if (blocks.length === 0 && typeof rawText === 'string') {
    const withinLimit = measureUtf8Length(rawText) <= DESKTOP_QUEUE_EDIT_MAX_BYTES
    return {
      edit: withinLimit
        ? { kind: 'editable-text', text: rawText }
        : { kind: 'read-only', reason: 'text-too-large' },
      previewSource: rawText,
    }
  }
  if (blocks.length === 1 && blocks[0]?.type === 'text' && typeof blocks[0].text === 'string') {
    const singleText = blocks[0].text
    const withinLimit = measureUtf8Length(singleText) <= DESKTOP_QUEUE_EDIT_MAX_BYTES
    return {
      edit: withinLimit
        ? { kind: 'editable-text', text: singleText }
        : { kind: 'read-only', reason: 'text-too-large' },
      previewSource: singleText,
    }
  }
  const allText =
    blocks.length > 1 &&
    blocks.every(block => block.type === 'text' && typeof block.text === 'string')
  if (allText) {
    return {
      edit: { kind: 'read-only', reason: 'multiple-blocks' },
      previewSource: blocks.map(block => block.text as string).join('\n'),
    }
  }
  const textFragments = blocks
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string)
  return {
    edit: { kind: 'read-only', reason: 'non-text' },
    previewSource: textFragments.length > 0 ? textFragments.join('\n') : '包含非文本内容的消息',
  }
}

function parseQueuedImageRef(value: unknown): DesktopQueuedImageRef | null {
  if (!isRecord(value)) return null
  const attachmentId = boundedString(value.attachmentId, MAX_QUEUE_ID_LENGTH)
  if (attachmentId === null) return null
  const name = boundedString(value.name, MAX_IMAGE_NAME_LENGTH) ?? '图片附件'
  const mediaType =
    typeof value.mediaType === 'string' && ALLOWED_IMAGE_MEDIA_TYPES.has(value.mediaType)
      ? (value.mediaType as DesktopQueuedImageRef['mediaType'])
      : undefined
  const width = positiveSafeInteger(value.width)
  const height = positiveSafeInteger(value.height)
  const bytes = positiveSafeInteger(value.bytes)
  return {
    attachmentId,
    name,
    ...(mediaType === undefined ? {} : { mediaType }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(bytes === undefined ? {} : { bytes }),
  }
}

function extractRecallMetadata(
  rawText: unknown,
  blocks: readonly UnknownRecord[],
): QueueRecallExtraction {
  if (blocks.length === 0 && typeof rawText === 'string') {
    return {
      recallable: measureUtf8Length(rawText) <= DESKTOP_QUEUE_EDIT_MAX_BYTES,
      recallText: rawText,
      recallImages: [],
      imagePreviewPrefix: '',
    }
  }
  const textParts: string[] = []
  const images: DesktopQueuedImageRef[] = []
  let hasUnsupportedBlock = false

  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    } else if (block.type === 'image') {
      const ref = parseQueuedImageRef(block.attachment)
      if (ref !== null) images.push(ref)
      else hasUnsupportedBlock = true
    } else {
      hasUnsupportedBlock = true
    }
  }

  const recallText = textParts.join('\n')
  const withinBudget = measureUtf8Length(recallText) <= DESKTOP_QUEUE_EDIT_MAX_BYTES
  return {
    recallable:
      !hasUnsupportedBlock && withinBudget && (recallText.length > 0 || images.length > 0),
    recallText,
    recallImages: images,
    imagePreviewPrefix: images.length > 0 ? `[${String(images.length)} 张图片] ` : '',
  }
}

function parseRawQueueEntry(value: unknown): DesktopQueuedMessage | null {
  if (!isRecord(value)) return null
  const id = boundedString(value.id, MAX_QUEUE_ID_LENGTH)
  const message = isRecord(value.message) ? value.message : null
  // next-step 同时包含用户插话与插件注入，非用户来源统一归类为 context 并在可见队列中过滤。
  const placement =
    isRecord(message?.source) && message.source.kind !== 'user' ? 'context' : value.placement
  if (id === null || !isQueuePlacement(placement)) return null

  const blocks =
    message !== null && Array.isArray(message.content) ? message.content.filter(isRecord) : []
  const { edit, previewSource } = evaluateEditCapability(value.text, blocks)
  const recall = extractRecallMetadata(value.text, blocks)
  const explicitPreview = typeof value.preview === 'string' ? value.preview.trim() : ''
  const fallbackPreview =
    recall.imagePreviewPrefix !== ''
      ? `${recall.imagePreviewPrefix}${recall.recallText.trim() || '图片消息'}`
      : previewSource || '待处理消息'
  const previewFields = buildPreview(explicitPreview !== '' ? explicitPreview : fallbackPreview)

  // 仅对需要回填的非纯单块 queued 条目附加 recall 字段，避免与 editable-text 重复传输正文。
  const attachRecall =
    placement === 'queued' &&
    recall.recallable &&
    (recall.recallImages.length > 0 || edit.kind !== 'editable-text')

  return {
    id,
    placement,
    ...previewFields,
    edit,
    ...(attachRecall ? { recallable: true } : {}),
    ...(attachRecall && recall.recallText.length > 0 ? { recallText: recall.recallText } : {}),
    ...(attachRecall && recall.recallImages.length > 0
      ? { recallImages: recall.recallImages }
      : {}),
  }
}

function parseProjectedRecallMetadata(
  record: UnknownRecord,
): Pick<DesktopQueuedMessage, 'recallable' | 'recallText' | 'recallImages'> | null {
  let recallable: boolean | undefined
  if (record.recallable !== undefined) {
    if (typeof record.recallable !== 'boolean') return null
    recallable = record.recallable
  }

  let recallText: string | undefined
  if (record.recallText !== undefined) {
    if (
      typeof record.recallText !== 'string' ||
      measureUtf8Length(record.recallText) > DESKTOP_QUEUE_EDIT_MAX_BYTES
    ) {
      return null
    }
    recallText = record.recallText
  }

  let recallImages: DesktopQueuedImageRef[] | undefined
  if (record.recallImages !== undefined) {
    if (!Array.isArray(record.recallImages) || record.recallImages.length > MAX_RECALL_IMAGES) {
      return null
    }
    const parsedImages: DesktopQueuedImageRef[] = []
    for (const candidate of record.recallImages) {
      const ref = parseQueuedImageRef(candidate)
      if (ref === null) return null
      parsedImages.push(ref)
    }
    recallImages = parsedImages
  }

  return {
    ...(recallable === undefined ? {} : { recallable }),
    ...(recallText === undefined ? {} : { recallText }),
    ...(recallImages === undefined ? {} : { recallImages }),
  }
}

function parseProjectedEditCapability(edit: unknown): DesktopQueueEditCapability | null {
  if (!isRecord(edit)) return null
  if (
    edit.kind === 'editable-text' &&
    typeof edit.text === 'string' &&
    measureUtf8Length(edit.text) <= DESKTOP_QUEUE_EDIT_MAX_BYTES
  ) {
    return { kind: 'editable-text', text: edit.text }
  }
  if (
    edit.kind === 'read-only' &&
    (edit.reason === 'non-text' ||
      edit.reason === 'multiple-blocks' ||
      edit.reason === 'text-too-large')
  ) {
    return { kind: 'read-only', reason: edit.reason }
  }
  return null
}

function parseProjectedQueueEntry(value: unknown): DesktopQueuedMessage | null {
  if (!isRecord(value)) return null
  const id = boundedString(value.id, MAX_QUEUE_ID_LENGTH)
  const preview =
    typeof value.preview === 'string' && value.preview.length <= DESKTOP_QUEUE_PREVIEW_LIMIT
      ? value.preview
      : null
  const edit = parseProjectedEditCapability(value.edit)
  const recallFields = parseProjectedRecallMetadata(value)
  if (
    id === null ||
    !isQueuePlacement(value.placement) ||
    preview === null ||
    typeof value.previewTruncated !== 'boolean' ||
    edit === null ||
    recallFields === null
  ) {
    return null
  }
  return {
    id,
    placement: value.placement,
    preview,
    previewTruncated: value.previewTruncated,
    edit,
    ...recallFields,
  }
}

/**
 * 校验已经过投影格式化的会话队列快照，强制总数、省略数与截断标记自洽。
 */
export function parseProjectedQueueSnapshot(value: unknown): DesktopQueueSnapshot | null {
  if (
    !isRecord(value) ||
    !Array.isArray(value.items) ||
    typeof value.totalCount !== 'number' ||
    !Number.isSafeInteger(value.totalCount) ||
    value.totalCount < 0 ||
    typeof value.omittedCount !== 'number' ||
    !Number.isSafeInteger(value.omittedCount) ||
    value.omittedCount < 0 ||
    typeof value.truncated !== 'boolean'
  ) {
    return null
  }
  const items: DesktopQueuedMessage[] = []
  for (const entry of value.items) {
    const parsed = parseProjectedQueueEntry(entry)
    if (parsed === null) return null
    items.push(parsed)
  }
  if (
    items.length > DESKTOP_QUEUE_VISIBLE_LIMIT ||
    value.totalCount !== items.length + value.omittedCount ||
    value.truncated !== value.omittedCount > 0
  ) {
    return null
  }
  return {
    items,
    totalCount: value.totalCount,
    omittedCount: value.omittedCount,
    truncated: value.truncated,
  }
}

/**
 * 从原始队列条目数组投影生成有界会话队列快照，过滤非用户 context 条目并截断至可见上限。
 */
export function parseRawQueueSnapshot(rawItems: unknown): DesktopQueueSnapshot | null {
  if (!Array.isArray(rawItems)) return null
  const actionable: DesktopQueuedMessage[] = []
  for (const entry of rawItems) {
    const parsed = parseRawQueueEntry(entry)
    if (parsed === null) return null
    if (parsed.placement !== 'context') actionable.push(parsed)
  }
  const visible = actionable.slice(0, DESKTOP_QUEUE_VISIBLE_LIMIT)
  const omittedCount = actionable.length - visible.length
  return {
    items: visible,
    totalCount: actionable.length,
    omittedCount,
    truncated: omittedCount > 0,
  }
}
