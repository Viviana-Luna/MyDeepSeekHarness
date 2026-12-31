/**
 * ACP 助手与工具多模态资产提取器、文件夹上下文块构造器及校验工具：
 * 1) 从 `agent_message_chunk`、`tool_call` / `tool_call_update` 中提取内联图片块、图片 `resource_link`
 *    及结构化输出中的图片/文件路径，支持纯图片回复不被静默忽略；
 * 2) 通过内容寻址存储将内联 Base64 落盘转为轻量 `AcpMediaRef`，避免时间轴快照触及 4 MiB 上限；
 * 3) 校验并构造附加文件夹的 `<attached_folder>` 文本块与目录 `resource_link`。
 * 运行在后台 Runtime 与单元测试中；纯转换与同步落盘，不持有长连接或定时器。
 */
import { extname, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  AcpFolderAttachment,
  AcpMediaRef,
  AcpToolDiff,
  AcpUserFolderSummary,
} from '../types.d.ts'
import { sanitizeAcpFileLeafName, type AcpFileAttachmentStore } from './file-attachments.ts'

/** 单条 ACP 消息最多附加的文件夹数量。 */
export const ACP_FOLDER_MAX_ITEMS = 8
const ACP_FOLDER_MAX_TREE_CHARS = 24_000
const MAX_MEDIA_REFS_PER_ITEM = 16
const MAX_TRACKED_PATHS_PER_ITEM = 32
const MAX_INLINE_IMAGE_BYTES = 16 * 1024 * 1024
const MAX_INLINE_IMAGE_BASE64_CHARS = Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4 + 4
const MAX_CONTENT_NESTING_DEPTH = 8
const MAX_CONTENT_ARRAY_ITEMS = 64
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u
const URL_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/u
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/u
const UNC_OR_DEVICE_PATH_PATTERN = /^(?:\\\\|\/\/)/u
const ATTACHED_FOLDER_BLOCK_PATTERN =
  /<attached_folder\s+([^>\n]{1,4096})>[\s\S]*?<\/attached_folder>/gu
const XML_ATTR_PATTERN = /([a-zA-Z0-9_-]+)="([^"]*)"/gu

const IMAGE_MIME_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

const IMAGE_EXT_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** 从流式更新提取出的尚未落盘的内联图片字节载荷。 */
export interface ExtractedInlineAcpImage {
  readonly name: string
  readonly mimeType: string
  readonly base64: string
  readonly bytes: number
}

/** 从助手回复或工具更新中提取出的轻量图片、内联图片与关联路径集合。 */
export interface ExtractedAcpMediaPayload {
  readonly inlineImages: ExtractedInlineAcpImage[]
  readonly mediaRefs: AcpMediaRef[]
  readonly paths: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isUncOrDevicePath(value: string): boolean {
  return UNC_OR_DEVICE_PATH_PATTERN.test(value)
}

function parseLocalFileUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'file:') return null
    const host = parsed.hostname.toLowerCase()
    if (host !== '' && host !== 'localhost') return null
    const localPath = fileURLToPath(parsed)
    return isUncOrDevicePath(localPath) ? null : localPath
  } catch {
    return null
  }
}

function normalizeLocalPath(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 4_096 || trimmed.includes('\0')) return null
  if (/^file:/iu.test(trimmed)) return parseLocalFileUrl(trimmed)
  if (URL_SCHEME_PATTERN.test(trimmed) && !WINDOWS_DRIVE_PATTERN.test(trimmed)) return null
  if (isUncOrDevicePath(trimmed)) return null
  const normalized = trimmed.replace(/^\/+([a-z]:(?:\/|\\|$))/iu, '$1')
  return isUncOrDevicePath(normalized) ? null : normalized
}

function base64DecodedByteLength(value: string, maxChars: number): number {
  if (value.length === 0 || value.length > maxChars || value.length % 4 !== 0) return -1
  if (!BASE64_PATTERN.test(value)) return -1
  let padding = 0
  if (value.endsWith('==')) padding = 2
  else if (value.endsWith('=')) padding = 1
  return (value.length / 4) * 3 - padding
}

function imageMimeFromPath(filePath: string): string | null {
  const clean = filePath.split('#', 1)[0]?.split('?', 1)[0] ?? ''
  const ext = extname(clean).toLowerCase()
  return IMAGE_EXT_MIME[ext] ?? null
}

function pushUniquePath(target: string[], rawPath: string | null): void {
  if (!rawPath || target.length >= MAX_TRACKED_PATHS_PER_ITEM) return
  if (!target.includes(rawPath)) target.push(rawPath)
}

function pushUniqueMediaRef(target: AcpMediaRef[], ref: AcpMediaRef): void {
  if (target.length >= MAX_MEDIA_REFS_PER_ITEM) return
  const exists = target.some(
    item =>
      (ref.attachmentId !== undefined && item.attachmentId === ref.attachmentId) ||
      (ref.sourcePath !== undefined && item.sourcePath === ref.sourcePath),
  )
  if (!exists) target.push(ref)
}

function collectInlineImage(
  target: ExtractedInlineAcpImage[],
  mime: unknown,
  data: unknown,
  rawName?: unknown,
): void {
  if (target.length >= MAX_MEDIA_REFS_PER_ITEM) return
  if (typeof mime !== 'string' || !Object.hasOwn(IMAGE_MIME_EXT, mime.toLowerCase())) return
  if (typeof data !== 'string') return
  const bytes = base64DecodedByteLength(data, MAX_INLINE_IMAGE_BASE64_CHARS)
  if (bytes <= 0 || bytes > MAX_INLINE_IMAGE_BYTES) return
  const normalizedMime = mime.toLowerCase()
  const ext = IMAGE_MIME_EXT[normalizedMime] ?? '.png'
  const name =
    typeof rawName === 'string' && rawName.trim()
      ? sanitizeAcpFileLeafName(rawName)
      : `generated-${String(target.length + 1)}${ext}`
  target.push({ name, mimeType: normalizedMime, base64: data, bytes })
}

function resolveResourceLinkImageMime(rawMime: unknown, localPath: string | null): string | null {
  if (typeof rawMime === 'string' && Object.hasOwn(IMAGE_MIME_EXT, rawMime.toLowerCase())) {
    return rawMime.toLowerCase()
  }
  return localPath ? imageMimeFromPath(localPath) : null
}

function inspectContentEntry(entry: unknown, out: ExtractedAcpMediaPayload, depth = 0): void {
  if (depth > MAX_CONTENT_NESTING_DEPTH) return
  if (Array.isArray(entry)) {
    for (const child of entry.slice(0, MAX_CONTENT_ARRAY_ITEMS)) {
      inspectContentEntry(child, out, depth + 1)
    }
    return
  }
  if (!isRecord(entry)) return
  if (entry.type === 'image') {
    collectInlineImage(out.inlineImages, entry.mimeType ?? entry.mime_type, entry.data, entry.name)
    return
  }
  if (entry.type === 'resource_link' && typeof entry.uri === 'string') {
    const localPath = normalizeLocalPath(entry.uri)
    pushUniquePath(out.paths, localPath)
    const rawMime = typeof entry.mimeType === 'string' ? entry.mimeType : entry.mime_type
    const mime = resolveResourceLinkImageMime(rawMime, localPath)
    if (localPath && mime) {
      const name =
        typeof entry.name === 'string' && entry.name.trim()
          ? sanitizeAcpFileLeafName(entry.name)
          : sanitizeAcpFileLeafName(localPath)
      pushUniqueMediaRef(out.mediaRefs, {
        name,
        mimeType: mime,
        sourcePath: localPath,
        ...(typeof entry.size === 'number' && Number.isSafeInteger(entry.size) && entry.size > 0
          ? { bytes: entry.size }
          : {}),
      })
    }
    return
  }
  if (entry.type === 'resource' && isRecord(entry.resource)) {
    const res = entry.resource
    const localPath = typeof res.uri === 'string' ? normalizeLocalPath(res.uri) : null
    pushUniquePath(out.paths, localPath)
    if (typeof res.blob === 'string') {
      collectInlineImage(
        out.inlineImages,
        res.mimeType ?? res.mime_type,
        res.blob,
        localPath ?? undefined,
      )
      return
    }
    const mime = localPath ? imageMimeFromPath(localPath) : null
    if (localPath && mime) {
      pushUniqueMediaRef(out.mediaRefs, {
        name: sanitizeAcpFileLeafName(localPath),
        mimeType: mime,
        sourcePath: localPath,
      })
    }
    return
  }
  if (isRecord(entry.content) || Array.isArray(entry.content)) {
    inspectContentEntry(entry.content, out, depth + 1)
  }
}

const PATH_FIELD_KEYS = new Set([
  'path',
  'file_path',
  'filepath',
  'image_path',
  'output_path',
  'saved_path',
  'artifact_path',
  'uri',
  'file_uri',
])

const PATH_ARRAY_KEYS = new Set(['paths', 'files', 'images', 'artifacts', 'output_paths'])

function inspectStructuredObjectForPaths(
  value: unknown,
  out: ExtractedAcpMediaPayload,
  depth = 0,
): void {
  if (depth > 4 || value === null || value === undefined) return
  if (typeof value === 'string') {
    const localPath = normalizeLocalPath(value)
    if (!localPath) return
    const mime = imageMimeFromPath(localPath)
    if (mime) {
      pushUniquePath(out.paths, localPath)
      pushUniqueMediaRef(out.mediaRefs, {
        name: sanitizeAcpFileLeafName(localPath),
        mimeType: mime,
        sourcePath: localPath,
      })
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 24)) {
      inspectStructuredObjectForPaths(item, out, depth + 1)
    }
    return
  }
  if (!isRecord(value)) return
  for (const [key, fieldValue] of Object.entries(value)) {
    const lower = key.toLowerCase()
    if (PATH_FIELD_KEYS.has(lower) && typeof fieldValue === 'string') {
      const localPath = normalizeLocalPath(fieldValue)
      if (!localPath) continue
      pushUniquePath(out.paths, localPath)
      const mime = imageMimeFromPath(localPath)
      if (mime) {
        pushUniqueMediaRef(out.mediaRefs, {
          name: sanitizeAcpFileLeafName(localPath),
          mimeType: mime,
          sourcePath: localPath,
        })
      }
      continue
    }
    if (PATH_ARRAY_KEYS.has(lower) && Array.isArray(fieldValue)) {
      inspectStructuredObjectForPaths(fieldValue, out, depth + 1)
    }
  }
}

/** 从 ACP `agent_message_chunk` 载荷中提取内联图片、图片资源链接与关联文件路径。 */
export function extractAssistantMediaFromAcpContent(content: unknown): ExtractedAcpMediaPayload {
  const out: ExtractedAcpMediaPayload = { inlineImages: [], mediaRefs: [], paths: [] }
  inspectContentEntry(content, out)
  return out
}

/** 从 ACP `tool_call` / `tool_call_update` 的内容块、locations、rawOutput 与 diffs 中提取产出图片与文件路径。 */
export function extractToolMediaFromAcpUpdate(input: {
  readonly content: unknown
  readonly locations: unknown
  readonly rawOutput: unknown
  readonly diffs: readonly AcpToolDiff[]
}): ExtractedAcpMediaPayload {
  const out: ExtractedAcpMediaPayload = { inlineImages: [], mediaRefs: [], paths: [] }
  inspectContentEntry(input.content, out)
  if (Array.isArray(input.locations)) {
    for (const loc of input.locations.slice(0, 24)) {
      if (!isRecord(loc) || typeof loc.path !== 'string') continue
      const localPath = normalizeLocalPath(loc.path)
      if (!localPath) continue
      pushUniquePath(out.paths, localPath)
      const mime = imageMimeFromPath(localPath)
      if (mime) {
        pushUniqueMediaRef(out.mediaRefs, {
          name: sanitizeAcpFileLeafName(localPath),
          mimeType: mime,
          sourcePath: localPath,
        })
      }
    }
  }
  for (const diff of input.diffs) {
    pushUniquePath(out.paths, diff.path)
  }
  if (input.rawOutput !== undefined && input.rawOutput !== null) {
    let candidate = input.rawOutput
    if (typeof candidate === 'string' && candidate.trim().startsWith('{')) {
      try {
        candidate = JSON.parse(candidate)
      } catch {
        // 普通文本不强制解析为 JSON。
      }
    }
    if (isRecord(candidate) || Array.isArray(candidate)) {
      inspectStructuredObjectForPaths(candidate, out)
    }
  }
  return out
}

/** 将提取出的内联图片落盘到内容寻址附件存储并合并已有图片引用，输出零 Base64 的轻量 `AcpMediaRef[]`。 */
export function materializeAcpMediaRefs(input: {
  readonly inlineImages?: readonly ExtractedInlineAcpImage[] | undefined
  readonly mediaRefs?: readonly AcpMediaRef[] | undefined
  readonly fileStore?: AcpFileAttachmentStore | undefined
}): AcpMediaRef[] {
  const result: AcpMediaRef[] = []
  for (const ref of input.mediaRefs ?? []) {
    pushUniqueMediaRef(result, ref)
  }
  for (const inline of input.inlineImages ?? []) {
    if (!input.fileStore) continue
    try {
      const saved = input.fileStore.saveBytesSync({
        name: inline.name,
        bytes: Buffer.from(inline.base64, 'base64'),
        mimeType: inline.mimeType,
      })
      pushUniqueMediaRef(result, {
        attachmentId: saved.attachmentId,
        name: saved.name,
        mimeType: saved.mimeType,
        bytes: saved.bytes,
      })
    } catch {
      // 单张图片落盘失败不阻断正常消息流。
    }
  }
  return result
}

function comparableFolderPath(value: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/\/+$/u, '')
  return /^[A-Za-z]:/u.test(normalized) ? normalized.toLowerCase() : normalized
}

/** 严格校验来自前端/主进程的附加文件夹数组。 */
export function normalizeAcpFolderAttachments(raw: unknown): AcpFolderAttachment[] {
  if (!Array.isArray(raw) || raw.length > ACP_FOLDER_MAX_ITEMS) {
    throw new Error(`附加文件夹必须是 ${String(ACP_FOLDER_MAX_ITEMS)} 个以内的数组`)
  }
  return raw.map(entry => {
    if (!isRecord(entry)) throw new Error('附加文件夹记录无效')
    const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : ''
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : ''
    const path = typeof entry.path === 'string' && entry.path.trim() ? entry.path.trim() : ''
    const fileUri = typeof entry.fileUri === 'string' ? entry.fileUri.trim() : ''
    const treeSummary = typeof entry.treeSummary === 'string' ? entry.treeSummary : ''
    const entryCount = typeof entry.entryCount === 'number' ? entry.entryCount : -1
    const truncated = entry.truncated === true
    const uriPath = parseLocalFileUrl(fileUri)
    if (
      !id ||
      id.length > 128 ||
      !name ||
      name.length > 255 ||
      !path ||
      path.length > 4_096 ||
      path.includes('\0') ||
      !isAbsolute(path) ||
      isUncOrDevicePath(path) ||
      !fileUri ||
      fileUri.length > 8_192 ||
      uriPath === null ||
      comparableFolderPath(uriPath) !== comparableFolderPath(path) ||
      !Number.isSafeInteger(entryCount) ||
      entryCount < 0 ||
      entryCount > 10_000 ||
      treeSummary.length > ACP_FOLDER_MAX_TREE_CHARS + 256
    ) {
      throw new Error('附加文件夹字段内容或长度无效')
    }
    return { id, name, path, fileUri, entryCount, truncated, treeSummary }
  })
}

function unescapeXmlAttr(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

/** 从 `session/load` 回放的用户文本中剥离 `<attached_folder>` 上下文块并还原轻量文件夹摘要列表。 */
export function extractAttachedFoldersFromAcpText(rawText: string): {
  readonly text: string
  readonly folders: AcpUserFolderSummary[]
} {
  if (!rawText.includes('<attached_folder ')) return { text: rawText, folders: [] }
  const folders: AcpUserFolderSummary[] = []
  const cleaned = rawText
    .replace(ATTACHED_FOLDER_BLOCK_PATTERN, (_full, attrSource: string) => {
      if (folders.length < ACP_FOLDER_MAX_ITEMS) {
        const attrs = new Map<string, string>()
        for (const match of attrSource.matchAll(XML_ATTR_PATTERN)) {
          if (match[1] !== undefined && match[2] !== undefined) {
            attrs.set(match[1], unescapeXmlAttr(match[2]))
          }
        }
        const name = sanitizeAcpFileLeafName(attrs.get('name') ?? attrs.get('path'))
        const parsedCount = Number(attrs.get('entries') ?? '0')
        const entryCount =
          Number.isSafeInteger(parsedCount) && parsedCount >= 0 ? Math.min(10_000, parsedCount) : 0
        folders.push({
          name,
          entryCount,
          truncated: attrs.get('truncated') === 'true',
        })
      }
      return ''
    })
    .trim()
  return { text: cleaned, folders }
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/** 将附加文件夹构造成结构化 `<attached_folder>` 上下文文本块与目录 `resource_link` 协议块。 */
export function buildAcpFolderPromptBlocks(
  folders: readonly AcpFolderAttachment[],
): Record<string, unknown>[] {
  if (folders.length === 0) return []
  const blocks: Record<string, unknown>[] = []
  for (const folder of folders) {
    const truncatedAttr = folder.truncated ? ' truncated="true"' : ''
    const body = folder.treeSummary.trim() || '（空目录）'
    blocks.push({
      type: 'text',
      text: `<attached_folder name="${escapeXmlAttr(folder.name)}" path="${escapeXmlAttr(folder.path)}" entries="${String(folder.entryCount)}"${truncatedAttr}>\n${body}\n</attached_folder>`,
    })
    blocks.push({
      type: 'resource_link',
      uri: folder.fileUri,
      name: folder.name,
      mimeType: 'inode/directory',
    })
  }
  return blocks
}
