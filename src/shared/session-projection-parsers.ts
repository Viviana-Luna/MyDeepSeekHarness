/**
 * 会话事件内容提取、上下文来源解析与工具参数/结果格式化工具。
 *
 * 作为 `src/shared/session-projection.ts` 的共享解析子模块，供对话投影器与轨迹投影器共同调用，
 * 保持平台与 UI 框架无关，不持有任何状态或句柄。
 */
import type {
  CanonicalSessionEvent,
  ConversationAssistantContentBlock,
  ConversationAssistantImage,
  ConversationContextCatalogEntry,
  ConversationContextForm,
  ConversationContextItem,
  ConversationContextSection,
  ConversationNoticeItem,
  ConversationUserImageAttachment,
} from './session-projection-types.ts'
import { isRecord, type UnknownRecord } from './validation.ts'

/** 解析后的助手消息正文、有序内容块与图片引用集合。 */
export interface ParsedAssistantContent {
  readonly text: string
  readonly blocks: readonly ConversationAssistantContentBlock[]
  readonly images: readonly ConversationAssistantImage[]
}

/** 用户消息附件提取结果。 */
export interface ParsedUserAttachments {
  readonly images: readonly ConversationUserImageAttachment[]
  readonly fileAttachments: readonly {
    readonly attachmentId: string
    readonly name: string
    readonly bytes: number
  }[]
}

const CONTEXT_FORM_SET = new Set<ConversationContextForm>([
  'instructions',
  'catalog',
  'snapshot',
  'notice',
  'relay',
  'recall',
])
const IMAGE_MEDIA_TYPE_SET: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])
const DELIVERABLE_IMAGE_PATTERN = /\.(?:png|jpe?g|webp|gif)$/iu
const PRIORITY_ARGUMENT_KEYS = ['command', 'path', 'query', 'pattern', 'url', 'prompt'] as const
// 计划全文需从日志原文完整重开，允许保留至 2 MiB JSON 转义体积；其余工具详情沿用 8 KiB 裁剪。
const EXIT_PLAN_DETAIL_LIMIT = 2 * 1024 * 1024
const DEFAULT_DETAIL_LIMIT = 8_000
const DEFAULT_COMPACT_LIMIT = 180

/** 读取安全整数；非法值返回 null。 */
export function safeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null
}

/** 读取非负安全整数；非法值或负数返回 null。 */
export function nonNegativeInteger(value: unknown): number | null {
  const parsed = safeInteger(value)
  return parsed !== null && parsed >= 0 ? parsed : null
}

/** 读取正安全整数；不满足条件返回 undefined。 */
export function positiveSafeInteger(value: unknown): number | undefined {
  const parsed = safeInteger(value)
  return parsed !== null && parsed > 0 ? parsed : undefined
}

/** 读取非空字符串；空串或非字符串返回 null。 */
export function readableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** 从事件 data 读取非负 turn 编号。 */
export function turnFromData(data: unknown): number | null {
  return isRecord(data) ? nonNegativeInteger(data.turn) : null
}

/** 从事件 data 读取非负 step 编号。 */
export function stepFromData(data: unknown): number | null {
  return isRecord(data) ? nonNegativeInteger(data.step) : null
}

/** 递归提取文本块内容并用换行拼接。 */
export function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map(contentText).filter(Boolean).join('\n')
  }
  if (!isRecord(value)) return ''
  if (value.type === 'text' && typeof value.text === 'string') return value.text
  if (Array.isArray(value.content)) return contentText(value.content)
  return ''
}

/** 提取 `user/message` 或 `assistant/message` 事件的规范化纯文本内容。 */
export function messageText(event: CanonicalSessionEvent): string {
  if (!isRecord(event.data)) return ''
  if (event.type === 'assistant/message' && isRecord(event.data.message)) {
    return contentText(event.data.message.content).trim()
  }
  return contentText(event.data.content).trim()
}

/** 判断 `user/message` 事件是否源自用户主动提交而非插件/系统上下文注入。 */
export function isSubmittedUserMessage(data: unknown): boolean {
  if (!isRecord(data)) return false
  if (!isRecord(data.source)) return true
  return data.source.kind === 'user'
}

function collectUniqueFieldStrings(
  source: UnknownRecord,
  listKey: string,
  fieldKey: string,
): string[] {
  const list = source[listKey]
  if (!Array.isArray(list)) return []
  const collected: string[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const text = readableString(item[fieldKey])
    if (text !== null && !collected.includes(text)) collected.push(text)
  }
  return collected
}

function resolveContextProvenance(source: UnknownRecord): {
  readonly role: 'inject' | 'recall'
  readonly label: string | null
} {
  const kind = readableString(source.kind)
  if (kind === null) return { role: 'inject', label: null }
  if (kind === 'session-reference') {
    const labels = collectUniqueFieldStrings(source, 'references', 'label')
    return { role: 'recall', label: labels.length > 0 ? labels.join(', ') : kind }
  }
  if (kind === 'agent-instructions') {
    const paths = collectUniqueFieldStrings(source, 'changes', 'path')
    return { role: 'inject', label: paths.length > 0 ? paths.join(', ') : kind }
  }
  if (kind === 'plugin') {
    return { role: 'inject', label: readableString(source.plugin) ?? kind }
  }
  if (kind === 'skill-invocation') {
    return { role: 'inject', label: readableString(source.name) ?? kind }
  }
  return { role: 'inject', label: kind }
}

function parseContextEntries(source: UnknownRecord): ConversationContextCatalogEntry[] | undefined {
  if (!Array.isArray(source.entries)) return undefined
  const entries: ConversationContextCatalogEntry[] = []
  for (const item of source.entries) {
    if (!isRecord(item)) return undefined
    const name = readableString(item.name)
    if (name === null || typeof item.description !== 'string') return undefined
    entries.push({ name, description: item.description })
  }
  return entries
}

function parseContextSections(source: UnknownRecord): ConversationContextSection[] | undefined {
  if (!Array.isArray(source.sections)) return undefined
  const sections: ConversationContextSection[] = []
  for (const item of source.sections) {
    if (!isRecord(item)) return undefined
    const name = readableString(item.name)
    if (name === null || typeof item.text !== 'string') return undefined
    sections.push({ name, text: item.text })
  }
  return sections.length > 0 ? sections : undefined
}

/** 将非用户提交的 `user/message` 事件投影为结构化上下文条目。 */
export function buildContextItem(
  event: CanonicalSessionEvent,
  turn: number | null,
  step: number | null,
  text: string,
): ConversationContextItem | null {
  if (!isRecord(event.data) || !isRecord(event.data.source)) return null
  const { source } = event.data
  const provenance = resolveContextProvenance(source)
  const rawForm = readableString(source.form)
  const form =
    rawForm !== null && CONTEXT_FORM_SET.has(rawForm as ConversationContextForm)
      ? (rawForm as ConversationContextForm)
      : null
  const entries = form === 'catalog' ? parseContextEntries(source) : undefined
  const sections = form === 'snapshot' ? parseContextSections(source) : undefined
  const paths = form === 'instructions' ? collectUniqueFieldStrings(source, 'changes', 'path') : []
  const summary = form === 'notice' ? readableString(source.summary) : null

  return {
    type: 'context',
    seq: event.seq,
    time: event.time,
    turn,
    step,
    text,
    status: 'settled',
    role: provenance.role,
    sourceLabel: provenance.label,
    form,
    summary,
    ...(paths.length > 0 ? { paths } : {}),
    ...(entries === undefined ? {} : { entries }),
    ...(sections === undefined ? {} : { sections }),
  }
}

function parseMediaType(
  raw: unknown,
): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | undefined {
  return typeof raw === 'string' && IMAGE_MEDIA_TYPE_SET.has(raw)
    ? (raw as 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif')
    : undefined
}

function parseUserImageBlock(block: unknown): ConversationUserImageAttachment | null {
  if (!isRecord(block) || block.type !== 'image' || !isRecord(block.attachment)) {
    return null
  }
  const { attachment } = block
  if (typeof attachment.attachmentId !== 'string') return null
  const mediaType = parseMediaType(attachment.mediaType)
  const width = positiveSafeInteger(attachment.width)
  const height = positiveSafeInteger(attachment.height)
  const bytes = positiveSafeInteger(attachment.bytes)
  return {
    attachmentId: attachment.attachmentId,
    name: typeof attachment.name === 'string' ? attachment.name : '图片附件',
    ...(mediaType === undefined ? {} : { mediaType }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(bytes === undefined ? {} : { bytes }),
  }
}

/** 从用户消息的 content 数组中提取图片与文件附件元数据。 */
export function extractUserAttachments(content: unknown): ParsedUserAttachments {
  if (!Array.isArray(content)) return { images: [], fileAttachments: [] }
  const images: ConversationUserImageAttachment[] = []
  const fileAttachments: Array<{ attachmentId: string; name: string; bytes: number }> = []
  for (const block of content) {
    const image = parseUserImageBlock(block)
    if (image !== null) {
      images.push(image)
      continue
    }
    if (
      isRecord(block) &&
      block.type === 'file' &&
      isRecord(block.attachment) &&
      typeof block.attachment.attachmentId === 'string' &&
      typeof block.attachment.name === 'string'
    ) {
      fileAttachments.push({
        attachmentId: block.attachment.attachmentId,
        name: block.attachment.name,
        bytes: typeof block.attachment.bytes === 'number' ? block.attachment.bytes : 0,
      })
    }
  }
  return { images, fileAttachments }
}

function parseAssistantImageBlock(block: unknown): ConversationAssistantImage | null {
  if (!isRecord(block) || block.type !== 'image' || !isRecord(block.attachment)) return null
  const { attachment } = block
  if (typeof attachment.attachmentId !== 'string' || attachment.attachmentId.length === 0) {
    return null
  }
  const mediaType = parseMediaType(attachment.mediaType)
  const width = positiveSafeInteger(attachment.width)
  const height = positiveSafeInteger(attachment.height)
  const bytes = positiveSafeInteger(attachment.bytes)
  return {
    attachmentId: attachment.attachmentId,
    name: typeof attachment.name === 'string' && attachment.name.trim() ? attachment.name : '图片',
    ...(mediaType === undefined ? {} : { mediaType }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(bytes === undefined ? {} : { bytes }),
  }
}

function collectAssistantImages(value: unknown, output: ConversationAssistantImage[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectAssistantImages(entry, output)
    return
  }
  const parsed = parseAssistantImageBlock(value)
  if (parsed !== null) {
    if (!output.some(existing => existing.attachmentId === parsed.attachmentId)) {
      output.push(parsed)
    }
    return
  }
  if (isRecord(value) && Array.isArray(value.content)) {
    collectAssistantImages(value.content, output)
  }
}

/** 按 attachmentId 或 filePath 去重合并助手图片集合。 */
export function mergeAssistantImages(
  existing: readonly ConversationAssistantImage[] | undefined,
  incoming: readonly ConversationAssistantImage[] | undefined,
): ConversationAssistantImage[] {
  const merged = existing ? [...existing] : []
  for (const image of incoming ?? []) {
    const isDuplicate = merged.some(
      item =>
        (image.attachmentId !== undefined && item.attachmentId === image.attachmentId) ||
        (image.filePath !== undefined && item.filePath === image.filePath),
    )
    if (!isDuplicate) merged.push(image)
  }
  return merged
}

/** 从 `deliverables/presented` 事件中筛选常见栅格图片交付物。 */
export function extractDeliverableImages(
  event: CanonicalSessionEvent,
): ConversationAssistantImage[] {
  if (event.type !== 'deliverables/presented' || !isRecord(event.data)) return []
  if (!Array.isArray(event.data.files)) return []
  const images: ConversationAssistantImage[] = []
  for (const entry of event.data.files) {
    if (!isRecord(entry) || typeof entry.path !== 'string') continue
    const filePath = entry.path.trim()
    if (!filePath || !DELIVERABLE_IMAGE_PATTERN.test(filePath)) continue
    const leaf = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1)
    images.push({
      filePath,
      name: leaf || '图片',
      ...(typeof entry.attachmentId === 'string' && entry.attachmentId.length > 0
        ? { attachmentId: entry.attachmentId }
        : {}),
    })
  }
  return images
}

function collectAssistantBlocks(value: unknown): ConversationAssistantContentBlock[] {
  const blocks: ConversationAssistantContentBlock[] = []
  let nextIndex = 0
  const visit = (node: unknown, positionalIndex?: number): void => {
    if (typeof node === 'string') {
      const text = node.trim()
      const index = positionalIndex ?? nextIndex++
      nextIndex = Math.max(nextIndex, index + 1)
      if (text.length > 0) blocks.push({ type: 'text', index, text, complete: true })
      return
    }
    if (Array.isArray(node)) {
      // 数组位置本身决定块序号，跳过 tool-call 等非展示块时也必须推进索引以保持原位映射。
      for (const item of node) {
        const index = nextIndex++
        visit(item, index)
      }
      return
    }
    if (!isRecord(node)) return
    if ((node.type === 'text' || node.type === 'reasoning') && typeof node.text === 'string') {
      const text = node.text.trim()
      const index = positionalIndex ?? nonNegativeInteger(node.index) ?? nextIndex++
      nextIndex = Math.max(nextIndex, index + 1)
      if (text.length > 0) blocks.push({ type: node.type, index, text, complete: true })
      return
    }
    if (Array.isArray(node.content)) visit(node.content)
  }
  visit(value)
  return blocks
}

/** 提取 `assistant/message` 的聚合文本、推理与正文块及图片附件引用。 */
export function extractAssistantMessageContent(
  event: CanonicalSessionEvent,
): ParsedAssistantContent {
  if (!isRecord(event.data)) return { text: '', blocks: [], images: [] }
  const content =
    event.type === 'assistant/message' && isRecord(event.data.message)
      ? event.data.message.content
      : event.data.content
  const blocks = collectAssistantBlocks(content)
  const images: ConversationAssistantImage[] = []
  collectAssistantImages(content, images)
  const text = blocks
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
    .trim()
  return { text, blocks, images }
}

/** 读取已落盘助手消息的受控稳定标识（最多 512 字符且不含 NUL）。 */
export function extractAssistantMessageId(event: CanonicalSessionEvent): string | undefined {
  if (
    event.type !== 'assistant/message' ||
    !isRecord(event.data) ||
    !isRecord(event.data.message)
  ) {
    return undefined
  }
  const { id } = event.data.message
  return typeof id === 'string' && id.length > 0 && id.length <= 512 && !id.includes('\0')
    ? id
    : undefined
}

/** 解析 `turn/end` 中明确记录的失败或输出上限提示；正常结束与用户取消返回 null。 */
export function extractTurnEndNotice(
  event: CanonicalSessionEvent,
): Pick<ConversationNoticeItem, 'type' | 'message' | 'code'> | null {
  if (event.type !== 'turn/end' || !isRecord(event.data) || !isRecord(event.data.reason)) {
    return null
  }
  const { reason } = event.data
  if (reason.kind === 'max-tokens') {
    return {
      type: 'warning',
      message: '模型达到本次输出上限，回复可能不完整。可以发送消息继续。',
    }
  }
  if (reason.kind !== 'error' || !isRecord(reason.error)) return null
  const message =
    typeof reason.error.message === 'string' && reason.error.message.trim() !== ''
      ? reason.error.message
      : '本轮运行失败'
  const code =
    typeof reason.error.code === 'string' && reason.error.code !== ''
      ? reason.error.code.slice(0, 120)
      : undefined
  return {
    type: 'error',
    message: message.slice(0, 4_000),
    ...(code === undefined ? {} : { code }),
  }
}

/** 从工具事件 data 中提取关联调用标识（callId）。 */
export function callIdFromData(data: unknown): string | null {
  if (!isRecord(data)) return null
  if (typeof data.callId === 'string') return data.callId
  if (
    isRecord(data.message) &&
    isRecord(data.message.source) &&
    typeof data.message.source.callId === 'string'
  ) {
    return data.message.source.callId
  }
  return null
}

/** 从事件 data 中读取非空工具名称。 */
export function nameFromData(data: unknown): string | null {
  return isRecord(data) ? readableString(data.name) : null
}

function serializeValueForDisplay(value: unknown, pretty: boolean): string {
  if (typeof value === 'string') {
    try {
      return pretty ? JSON.stringify(JSON.parse(value), null, 2) : JSON.stringify(JSON.parse(value))
    } catch {
      // 工具参数或输出允许为非 JSON 纯文本，保留原文即可。
      return value
    }
  }
  if (value === undefined) return ''
  try {
    return pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)
  } catch {
    return ''
  }
}

/** 将任意工具入参或输出折叠为单行有界摘要。 */
export function compactDisplayText(value: unknown, limit = DEFAULT_COMPACT_LIMIT): string {
  const normalized = serializeValueForDisplay(value, false).replace(/\s+/g, ' ').trim()
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 1)}…`
}

/** 将工具入参或输出格式化为可读多行详情，空内容返回 null。 */
export function detailDisplayText(value: unknown, limit = DEFAULT_DETAIL_LIMIT): string | null {
  const normalized = serializeValueForDisplay(value, true).trim()
  if (normalized.length === 0) return null
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 1)}…`
}

/** 生成轨迹视图使用的单行工具调用摘要。 */
export function formatTrajectoryCallSummary(data: unknown): string {
  if (!isRecord(data)) return '工具调用'
  const name = nameFromData(data) ?? '工具调用'
  const argsSummary = compactDisplayText(data.arguments)
  return argsSummary.length > 0 ? `${name}：${argsSummary}` : name
}

/** 生成对话视图使用的工具调用参数摘要与完整参数文本。 */
export function formatConversationCallArguments(data: unknown): {
  readonly summary: string
  readonly text: string | null
} {
  if (!isRecord(data)) return { summary: '', text: null }
  const limit =
    nameFromData(data) === 'exit_plan_mode' ? EXIT_PLAN_DETAIL_LIMIT : DEFAULT_DETAIL_LIMIT
  const text = detailDisplayText(data.arguments, limit)
  if (text === null) return { summary: '', text: null }

  let parsedArgs: unknown = data.arguments
  if (typeof parsedArgs === 'string') {
    try {
      parsedArgs = JSON.parse(parsedArgs)
    } catch {
      return { summary: compactDisplayText(parsedArgs), text }
    }
  }
  if (isRecord(parsedArgs)) {
    for (const key of PRIORITY_ARGUMENT_KEYS) {
      const preferred = readableString(parsedArgs[key])
      if (preferred !== null) return { summary: compactDisplayText(preferred), text }
    }
  }
  return { summary: compactDisplayText(parsedArgs), text }
}

/** 解析 `tool/result` 中的纯文本输出与错误标志。 */
export function extractToolResultDetails(data: unknown): {
  readonly text: string
  readonly isError: boolean
} {
  if (!isRecord(data)) return { text: '', isError: false }
  const message = isRecord(data.message) ? data.message : null
  const text = contentText(message?.content ?? data.content).trim()
  const nestedError =
    message !== null && Array.isArray(message.content)
      ? message.content.some(block => isRecord(block) && block.isError === true)
      : false
  return {
    text,
    isError: data.error !== undefined || data.isError === true || nestedError,
  }
}

/** 将 `tool/result` 提炼为单行摘要与错误状态。 */
export function formatToolResultSummary(
  data: unknown,
  toolName: string | null,
): { readonly summary: string; readonly isError: boolean } {
  const details = extractToolResultDetails(data)
  const body = compactDisplayText(details.text)
  if (details.isError) {
    return { summary: body.length > 0 ? `失败：${body}` : '工具调用失败', isError: true }
  }
  if (body.length > 0) return { summary: body, isError: false }
  return {
    summary: toolName === null ? '工具调用已完成' : `${toolName} 已完成`,
    isError: false,
  }
}

/** 从 `compaction/summary` 数据中提取压缩条数、Token 估算与摘要正文。 */
export function extractCompactionSummaryStats(data: UnknownRecord): {
  readonly count: number | null
  readonly tokens: number | null
  readonly details: string | null
} {
  const count =
    Array.isArray(data.shadowedSeqs) &&
    data.shadowedSeqs.every(seq => nonNegativeInteger(seq) !== null)
      ? data.shadowedSeqs.length
      : null
  const tokens = nonNegativeInteger(data.shadowedTokenCount)
  const details = contentText(data.summary).trim() || null
  return { count, tokens, details }
}
