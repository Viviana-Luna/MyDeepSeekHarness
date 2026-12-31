/**
 * ACP 图片附件校验、协议块构造与回放提取工具：统一约束数量、媒体类型、单图与总字节边界，
 * 避免后台 `index.ts`、`client.ts` 与 `update-normalizer.ts` 重复校验逻辑。
 * 无状态纯转换模块，运行在后台 Runtime 与单元测试中。
 */
import type {
  AcpFileAttachment,
  AcpFolderAttachment,
  AcpImageAttachment,
  AcpImageMediaType,
} from '../types.d.ts'
import { ACP_FILE_MAX_ITEMS, normalizeAcpFileAttachments } from './file-attachments.ts'
import { normalizeAcpFolderAttachments } from './media-extractor.ts'

/** 单条 ACP 消息最多附带的图片数量（与桌面主进程图片附件上限对齐）。 */
export const ACP_IMAGE_MAX_ITEMS = 16
const ACP_PROMPT_MAX_TEXT_BYTES = 256 * 1024
const ACP_IMAGE_MAX_BYTES = 16 * 1024 * 1024
const ACP_IMAGE_MAX_BASE64_CHARS = Math.ceil(ACP_IMAGE_MAX_BYTES / 3) * 4 + 4
const ACP_IMAGE_MAX_TOTAL_BYTES = 32 * 1024 * 1024
const ACP_IMAGE_MAX_NAME_LENGTH = 255
const MAX_REPLAY_DEPTH = 8
const MAX_REPLAY_ENTRIES = 64
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u

const MEDIA_TYPE_EXT: Readonly<Record<AcpImageMediaType, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSupportedMediaType(value: unknown): value is AcpImageMediaType {
  return typeof value === 'string' && Object.hasOwn(MEDIA_TYPE_EXT, value)
}

function decodeBase64ByteLength(value: string): number {
  if (
    value.length === 0 ||
    value.length > ACP_IMAGE_MAX_BASE64_CHARS ||
    value.length % 4 !== 0 ||
    !BASE64_PATTERN.test(value)
  ) {
    return -1
  }
  let padding = 0
  if (value.endsWith('==')) padding = 2
  else if (value.endsWith('=')) padding = 1
  return (value.length / 4) * 3 - padding
}

/** 严格校验来自前端/主进程的图片附件数组，返回无多余字段的浅拷贝列表。 */
export function normalizeAcpImageAttachments(raw: unknown): AcpImageAttachment[] {
  if (!Array.isArray(raw) || raw.length > ACP_IMAGE_MAX_ITEMS) {
    throw new Error(`图片附件必须是 ${String(ACP_IMAGE_MAX_ITEMS)} 张以内的数组`)
  }
  let totalBytes = 0
  return raw.map(entry => {
    if (!isRecord(entry)) throw new Error('图片附件记录无效')
    const name =
      typeof entry.name === 'string' &&
      entry.name.length > 0 &&
      entry.name.length <= ACP_IMAGE_MAX_NAME_LENGTH
        ? entry.name
        : ''
    if (!name) throw new Error('图片附件名称无效')
    if (!isSupportedMediaType(entry.mediaType)) {
      throw new Error('图片附件媒体类型无效')
    }
    const base64 = typeof entry.base64 === 'string' ? entry.base64 : ''
    const decodedBytes = decodeBase64ByteLength(base64)
    const bytes = typeof entry.bytes === 'number' ? entry.bytes : -1
    if (
      !Number.isSafeInteger(bytes) ||
      bytes <= 0 ||
      bytes > ACP_IMAGE_MAX_BYTES ||
      decodedBytes !== bytes
    ) {
      throw new Error('图片附件内容或字节数无效')
    }
    totalBytes += bytes
    if (totalBytes > ACP_IMAGE_MAX_TOTAL_BYTES) {
      throw new Error('单条消息的图片总大小不能超过 32 MB')
    }
    return { name, mediaType: entry.mediaType, base64, bytes }
  })
}

/** 校验 `mydshAcp/prompt` / `submitPrompt` 的文本、图片、文件与文件夹附件组合，要求文本有界且内容与附件不同时为空。 */
export function assertAcpPromptPayload(
  text: unknown,
  images?: unknown,
  files?: unknown,
  folders?: unknown,
): {
  readonly images: AcpImageAttachment[]
  readonly files: AcpFileAttachment[]
  readonly folders: AcpFolderAttachment[]
} {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > ACP_PROMPT_MAX_TEXT_BYTES) {
    throw new Error('消息内容无效或超过 256 KiB 上限')
  }
  const normalizedImages = images === undefined ? [] : normalizeAcpImageAttachments(images)
  const normalizedFiles = files === undefined ? [] : normalizeAcpFileAttachments(files)
  const normalizedFolders = folders === undefined ? [] : normalizeAcpFolderAttachments(folders)
  if (normalizedImages.length + normalizedFiles.length > ACP_FILE_MAX_ITEMS) {
    throw new Error(`单条消息最多只能附加 ${String(ACP_FILE_MAX_ITEMS)} 个文件或图片`)
  }
  if (
    !text.trim() &&
    normalizedImages.length === 0 &&
    normalizedFiles.length === 0 &&
    normalizedFolders.length === 0
  ) {
    throw new Error('消息内容与附件不能同时为空')
  }
  return { images: normalizedImages, files: normalizedFiles, folders: normalizedFolders }
}

/** 将文本与图片附件组装为标准 ACP `session/prompt` 的 `ContentBlock[]` 载荷。 */
export function buildAcpPromptBlocks(
  text: string,
  images: readonly AcpImageAttachment[],
): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = []
  if (text.trim().length > 0) {
    blocks.push({ type: 'text', text })
  }
  for (const image of images) {
    blocks.push({
      type: 'image',
      data: image.base64,
      mimeType: image.mediaType,
    })
  }
  return blocks
}

/** 从首条用户提示、图片、文件或文件夹附件列表生成有界会话标题。 */
export function summarizeTitleFromAcpPrompt(
  text: string,
  images: readonly AcpImageAttachment[],
  files: readonly AcpFileAttachment[] = [],
  folders: readonly AcpFolderAttachment[] = [],
): string {
  const singleLine = text.replace(/\s+/gu, ' ').trim()
  if (singleLine) {
    return singleLine.length > 36 ? `${singleLine.slice(0, 36)}…` : singleLine
  }
  const totalAttachments = images.length + files.length + folders.length
  if (
    (images.length > 0 && (files.length > 0 || folders.length > 0)) ||
    (files.length > 0 && folders.length > 0)
  ) {
    return `发送了 ${String(totalAttachments)} 个附件`
  }
  if (folders.length === 1) {
    const label = `文件夹：${folders[0]!.name}`
    return label.length > 36 ? `${label.slice(0, 36)}…` : label
  }
  if (folders.length > 1) return `发送了 ${String(folders.length)} 个文件夹`
  if (files.length === 1) {
    const label = `文件：${files[0]!.name}`
    return label.length > 36 ? `${label.slice(0, 36)}…` : label
  }
  if (files.length > 1) return `发送了 ${String(files.length)} 个文件`
  if (images.length === 1) {
    const label = `图片：${images[0]!.name}`
    return label.length > 36 ? `${label.slice(0, 36)}…` : label
  }
  if (images.length > 1) return `发送了 ${String(images.length)} 张图片`
  return '新 ACP 会话'
}

function parseReplayedImageBlock(
  entry: unknown,
  index: number,
  depth = 0,
): AcpImageAttachment | null {
  if (depth > MAX_REPLAY_DEPTH || !isRecord(entry)) return null
  if (entry.type !== 'image') {
    return isRecord(entry.content) ? parseReplayedImageBlock(entry.content, index, depth + 1) : null
  }
  const mime = entry.mimeType ?? entry.mime_type
  if (!isSupportedMediaType(mime) || typeof entry.data !== 'string') return null
  const bytes = decodeBase64ByteLength(entry.data)
  if (bytes <= 0 || bytes > ACP_IMAGE_MAX_BYTES) return null
  return {
    name: `image-${String(index + 1)}.${MEDIA_TYPE_EXT[mime]}`,
    mediaType: mime,
    base64: entry.data,
    bytes,
  }
}

/** 从 `session/load` 回放的 `user_message_chunk` 载荷中安全提取有界图片块。 */
export function extractImagesFromAcpContent(content: unknown): AcpImageAttachment[] {
  const entries = Array.isArray(content) ? content.slice(0, MAX_REPLAY_ENTRIES) : [content]
  const results: AcpImageAttachment[] = []
  let totalBytes = 0
  for (const entry of entries) {
    if (results.length >= ACP_IMAGE_MAX_ITEMS) break
    const image = parseReplayedImageBlock(entry, results.length)
    if (!image) continue
    if (totalBytes + image.bytes > ACP_IMAGE_MAX_TOTAL_BYTES) break
    totalBytes += image.bytes
    results.push(image)
  }
  return results
}
