/**
 * ACP 普通文件附件内容寻址存储、MIME 推断、协议块构造与回放提取工具：
 * 将用户经拖拽、粘贴或文件选择器附加的任意文件按 SHA-256 原子落盘至
 * `~/.mydsh/data/acp/attachments/<前两位>/<sha256>/<安全文件名>`，仅向前端返回无路径回执；
 * 提交 `session/prompt` 时对小体积 UTF-8 文本文件在引擎支持 `embeddedContext` 时内嵌 `resource` 块，
 * 其余文件（PDF、Office、音频、视频、压缩包、大文本或未声明内嵌能力的引擎）统一发送标准 ACP `resource_link` 块。
 * 运行在后台 Runtime 与单元测试中；不持有后台定时器或长连接句柄。
 */
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { AcpFileAttachment, AcpUploadFileRequest } from '../types.d.ts'
import { renameWithRetry } from './file-rename.ts'

/** 单条 ACP 消息最多附带的文件附件数量（与图片共享 16 个总附件上限）。 */
export const ACP_FILE_MAX_ITEMS = 16

/** 单个 ACP 文件附件允许的最大原始字节数（47 MiB，Base64 编码后位于 64 MiB IPC 帧边界内）。 */
export const ACP_FILE_MAX_BYTES = 47 * 1024 * 1024

/** 支持 `embeddedContext` 的引擎内嵌单个 UTF-8 文本文件的最大字节数（128 KiB）。 */
export const ACP_EMBEDDED_TEXT_MAX_BYTES = 128 * 1024

/** 单轮 ACP 消息内嵌所有文本文件的累计最大字节数（256 KiB）。 */
export const ACP_EMBEDDED_TEXT_MAX_TOTAL_BYTES = 256 * 1024

const FILE_ATTACHMENT_ID_PATTERN = /^sha256:([a-f0-9]{64})$/u
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu
const VALID_MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/iu
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u
const MAX_MIME_LENGTH = 192
const MAX_LEAF_NAME_BYTES = 255
const MAX_REPLAY_DEPTH = 8
const MAX_REPLAY_ENTRIES = 64

const EXTENSION_MIME_MAP: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.rtf': 'application/rtf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.mdx': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.log': 'text/plain',
  '.ini': 'text/plain',
  '.env': 'text/plain',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.scss': 'text/x-scss',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.jsx': 'text/jsx',
  '.ts': 'text/typescript',
  '.mts': 'text/typescript',
  '.cts': 'text/typescript',
  '.tsx': 'text/tsx',
  '.py': 'text/x-python',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.java': 'text/x-java-source',
  '.kt': 'text/x-kotlin',
  '.swift': 'text/x-swift',
  '.c': 'text/x-c',
  '.h': 'text/x-c',
  '.cc': 'text/x-c++',
  '.cpp': 'text/x-c++',
  '.hpp': 'text/x-c++',
  '.cs': 'text/x-csharp',
  '.rb': 'text/x-ruby',
  '.php': 'text/x-php',
  '.sh': 'text/x-shellscript',
  '.bash': 'text/x-shellscript',
  '.zsh': 'text/x-shellscript',
  '.ps1': 'text/plain',
  '.sql': 'application/sql',
  '.graphql': 'application/graphql',
  '.svg': 'image/svg+xml',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
}

const EMBEDDABLE_APPLICATION_MIMES = new Set([
  'application/json',
  'application/x-ndjson',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/sql',
  'application/graphql',
  'application/x-sh',
  'application/x-shellscript',
  'image/svg+xml',
])

const EMBEDDABLE_TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.mdx',
  '.csv',
  '.tsv',
  '.log',
  '.ini',
  '.cfg',
  '.conf',
  '.env',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.less',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.sql',
  '.graphql',
  '.svg',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isWindowsDeviceName(name: string): boolean {
  const dot = name.indexOf('.')
  const stem = (dot < 0 ? name : name.slice(0, dot)).replace(/[. ]+$/u, '')
  return WINDOWS_DEVICE_NAME.test(stem)
}

function utf8Prefix(value: string, maxBytes: number): string {
  let bytes = 0
  let prefix = ''
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8')
    if (bytes + characterBytes > maxBytes) break
    prefix += character
    bytes += characterBytes
  }
  return prefix
}

function stripAsciiControlChars(value: string): string {
  let result = ''
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) continue
    result += value[index]
  }
  return result
}

/** 将外部提供的文件名清洗为跨平台安全叶子文件名，去除路径分隔符、控制字符与 Windows 保留设备名。 */
export function sanitizeAcpFileLeafName(rawName: string | undefined): string {
  if (typeof rawName !== 'string') return 'file'
  const leaf = rawName.slice(Math.max(rawName.lastIndexOf('/'), rawName.lastIndexOf('\\')) + 1)
  let clean = stripAsciiControlChars(leaf)
    .replace(/[<>:"|?*]/gu, '_')
    .trim()
    .replace(/[. ]+$/u, '')
  if (isWindowsDeviceName(clean)) clean = `_${clean}`
  clean = utf8Prefix(clean, MAX_LEAF_NAME_BYTES).replace(/[. ]+$/u, '')
  return clean === '' || clean === '.' || clean === '..' ? 'file' : clean
}

/** 校验或按扩展名推断文件 MIME 类型；遇到模糊的 `application/octet-stream` 时优先按扩展名细分。 */
export function resolveAcpFileMimeType(name: string, provided?: string | null): string {
  const ext = extname(name).toLowerCase()
  const inferred = ext ? EXTENSION_MIME_MAP[ext] : undefined
  if (typeof provided === 'string') {
    const normalized = provided.split(';', 1)[0]?.trim().toLowerCase() ?? ''
    if (
      normalized.length > 0 &&
      normalized.length <= MAX_MIME_LENGTH &&
      VALID_MIME_PATTERN.test(normalized)
    ) {
      if (normalized !== 'application/octet-stream' || !inferred) return normalized
    }
  }
  return inferred ?? 'application/octet-stream'
}

function decodeBase64Buffer(raw: string): Buffer {
  if (raw.length === 0) return Buffer.alloc(0)
  if (raw.length % 4 !== 0 || !BASE64_PATTERN.test(raw)) {
    throw new Error('文件附件 Base64 数据无效')
  }
  const buffer = Buffer.from(raw, 'base64')
  if (buffer.byteLength > ACP_FILE_MAX_BYTES) {
    throw new Error('单个文件附件不能超过 47 MiB')
  }
  return buffer
}

/** 校验 `mydshAcp/uploadFile` 上传载荷，返回清洗后的文件名、原始字节与规范化 MIME 类型。 */
export function assertAcpUploadFileRequest(raw: unknown): {
  readonly name: string
  readonly bytes: Buffer
  readonly mimeType: string
} {
  if (!isRecord(raw)) throw new Error('文件上传请求必须是对象')
  if (typeof raw.name !== 'string' || raw.name.length > 1024 || raw.name.includes('\0')) {
    throw new Error('文件附件名称无效')
  }
  if (typeof raw.data !== 'string') throw new Error('文件附件内容必须是 Base64 字符串')
  if (raw.data.length > Math.ceil(ACP_FILE_MAX_BYTES / 3) * 4 + 4) {
    throw new Error('单个文件附件不能超过 47 MiB')
  }
  if (
    raw.mimeType !== undefined &&
    raw.mimeType !== null &&
    (typeof raw.mimeType !== 'string' || raw.mimeType.length > MAX_MIME_LENGTH)
  ) {
    throw new Error('文件附件媒体类型无效')
  }
  const name = sanitizeAcpFileLeafName(raw.name)
  const bytes = decodeBase64Buffer(raw.data)
  const mimeType = resolveAcpFileMimeType(name, raw.mimeType)
  return { name, bytes, mimeType }
}

/** 严格校验来自前端/主进程的 ACP 文件附件回执数组，拒绝伪造哈希与非法路径名。 */
export function normalizeAcpFileAttachments(raw: unknown): AcpFileAttachment[] {
  if (!Array.isArray(raw) || raw.length > ACP_FILE_MAX_ITEMS) {
    throw new Error(`文件附件必须是 ${String(ACP_FILE_MAX_ITEMS)} 个以内的数组`)
  }
  return raw.map(entry => {
    if (!isRecord(entry)) throw new Error('文件附件记录无效')
    const attachmentId = typeof entry.attachmentId === 'string' ? entry.attachmentId : ''
    if (!FILE_ATTACHMENT_ID_PATTERN.test(attachmentId)) {
      throw new Error('文件附件标识无效')
    }
    const rawName = typeof entry.name === 'string' ? entry.name : ''
    const name = sanitizeAcpFileLeafName(rawName)
    if (!rawName || rawName !== name) {
      throw new Error('文件附件名称无效')
    }
    const bytes = typeof entry.bytes === 'number' ? entry.bytes : -1
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > ACP_FILE_MAX_BYTES) {
      throw new Error('文件附件字节数无效')
    }
    if (
      typeof entry.mimeType !== 'string' ||
      entry.mimeType.length === 0 ||
      entry.mimeType.length > MAX_MIME_LENGTH ||
      !VALID_MIME_PATTERN.test(entry.mimeType)
    ) {
      throw new Error('文件附件媒体类型无效')
    }
    return {
      attachmentId,
      name,
      mimeType: entry.mimeType.toLowerCase(),
      bytes,
    }
  })
}

function isEmbeddableTextCandidate(attachment: AcpFileAttachment): boolean {
  if (attachment.bytes === 0 || attachment.bytes > ACP_EMBEDDED_TEXT_MAX_BYTES) return false
  if (attachment.mimeType.startsWith('text/')) return true
  if (EMBEDDABLE_APPLICATION_MIMES.has(attachment.mimeType)) return true
  const ext = extname(attachment.name).toLowerCase()
  return ext !== '' && EMBEDDABLE_TEXT_EXTENSIONS.has(ext)
}

async function tryReadUtf8Text(filePath: string, maxBytes: number): Promise<string | null> {
  const bytes = await readFile(filePath)
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return null
  // 存在 NUL 字节视为二进制内容，避免将损坏/误标的二进制文件作为文本内嵌。
  if (bytes.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/** 内容寻址的 ACP 本地文件附件存储：将用户附加文件只读落盘在私有目录，避免向前端暴露或信任本机路径。 */
export class AcpFileAttachmentStore {
  private readonly root: string

  /** @param dataRoot ACP 私有数据根目录（附件存放在其 `attachments/` 子目录）。 */
  constructor(dataRoot: string) {
    this.root = join(dataRoot, 'attachments')
  }

  private targetPathFor(sha256: string, leafName: string): string {
    return join(this.root, sha256.slice(0, 2), sha256, leafName)
  }

  /** 将 Base64 编码文件原子落盘至内容寻址目录，返回无本机路径的文件回执。 */
  async saveEncoded(request: AcpUploadFileRequest): Promise<AcpFileAttachment> {
    const parsed = assertAcpUploadFileRequest(request)
    const sha256 = createHash('sha256').update(parsed.bytes).digest('hex')
    const targetPath = this.targetPathFor(sha256, parsed.name)
    const existing = await stat(targetPath).catch(() => null)
    if (!existing || !existing.isFile() || existing.size !== parsed.bytes.byteLength) {
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 })
      const tempPath = `${targetPath}.${randomUUID().slice(0, 8)}.tmp`
      try {
        await writeFile(
          tempPath,
          parsed.bytes,
          process.platform === 'win32' ? undefined : { mode: 0o600 },
        )
        if (process.platform !== 'win32') await chmod(tempPath, 0o600)
        await renameWithRetry(tempPath, targetPath)
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined)
        throw error
      }
    }
    return {
      attachmentId: `sha256:${sha256}`,
      name: parsed.name,
      mimeType: parsed.mimeType,
      bytes: parsed.bytes.byteLength,
    }
  }

  /** 将已解码的内存字节同步原子落盘至内容寻址目录，供流式助手/工具图片即时生成无 Base64 引用。 */
  saveBytesSync(input: {
    readonly name: string
    readonly bytes: Buffer
    readonly mimeType: string
  }): AcpFileAttachment {
    const safeName = sanitizeAcpFileLeafName(input.name)
    const mimeType = resolveAcpFileMimeType(safeName, input.mimeType)
    const sha256 = createHash('sha256').update(input.bytes).digest('hex')
    const targetPath = this.targetPathFor(sha256, safeName)
    let exists = false
    try {
      const existing = statSync(targetPath)
      exists = existing.isFile() && existing.size === input.bytes.byteLength
    } catch {
      exists = false
    }
    if (!exists) {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 })
      const tempPath = `${targetPath}.${randomUUID().slice(0, 8)}.tmp`
      writeFileSync(
        tempPath,
        input.bytes,
        process.platform === 'win32' ? undefined : { mode: 0o600 },
      )
      if (process.platform !== 'win32') chmodSync(tempPath, 0o600)
      renameSync(tempPath, targetPath)
    }
    return {
      attachmentId: `sha256:${sha256}`,
      name: safeName,
      mimeType,
      bytes: input.bytes.byteLength,
    }
  }

  /** 校验回执标识与叶子名并解析其在受管存储目录内的真实文件路径，缺失或尺寸不符时抛错。 */
  async resolveStoredFilePath(attachment: AcpFileAttachment): Promise<string> {
    const match = FILE_ATTACHMENT_ID_PATTERN.exec(attachment.attachmentId)
    const safeName = sanitizeAcpFileLeafName(attachment.name)
    if (!match?.[1] || attachment.name !== safeName) {
      throw new Error('文件附件引用无效')
    }
    const filePath = this.targetPathFor(match[1], safeName)
    let info
    try {
      info = await stat(filePath)
    } catch {
      throw new Error(`文件附件「${attachment.name}」不存在或已清理，请重新附加`)
    }
    if (!info.isFile() || info.size !== attachment.bytes) {
      throw new Error(`文件附件「${attachment.name}」完整性校验失败，请重新附加`)
    }
    return filePath
  }
}

/** 将已上传的 ACP 文件回执列表构造成标准 ACP `resource`（内嵌小文本）或 `resource_link` 协议块。 */
export async function buildAcpFilePromptBlocks(input: {
  readonly files: readonly AcpFileAttachment[]
  readonly store: AcpFileAttachmentStore | undefined
  readonly supportsEmbeddedContext: boolean
}): Promise<Record<string, unknown>[]> {
  if (input.files.length === 0) return []
  if (!input.store) throw new Error('当前 ACP 会话未配置文件附件存储')
  const blocks: Record<string, unknown>[] = []
  let embeddedBytesRemaining = ACP_EMBEDDED_TEXT_MAX_TOTAL_BYTES
  for (const file of input.files) {
    // oxlint-disable-next-line no-await-in-loop -- 按附件顺序校验并控制累计内嵌文本字节预算。
    const filePath = await input.store.resolveStoredFilePath(file)
    const uri = pathToFileURL(filePath).href
    if (
      input.supportsEmbeddedContext &&
      isEmbeddableTextCandidate(file) &&
      file.bytes <= embeddedBytesRemaining
    ) {
      // oxlint-disable-next-line no-await-in-loop -- 仅对通过体积与类型门禁的文本文件读取内容。
      const text = await tryReadUtf8Text(filePath, Math.min(file.bytes, embeddedBytesRemaining))
      if (text !== null) {
        embeddedBytesRemaining -= file.bytes
        blocks.push({
          type: 'resource',
          resource: {
            uri,
            mimeType: file.mimeType,
            text,
          },
        })
        continue
      }
    }
    blocks.push({
      type: 'resource_link',
      uri,
      name: file.name,
      mimeType: file.mimeType,
      size: file.bytes,
    })
  }
  return blocks
}

/** 仅从 `user_message_chunk` 载荷中提取用户普通文本块，不把内嵌 `resource.text` 倾倒进用户气泡。 */
export function extractUserTextFromAcpContent(content: unknown, depth = 0): string {
  if (depth > MAX_REPLAY_DEPTH) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .slice(0, MAX_REPLAY_ENTRIES)
      .map(item => extractUserTextFromAcpContent(item, depth + 1))
      .filter(Boolean)
      .join('\n')
  }
  if (!isRecord(content)) return ''
  if (content.type === 'text' && typeof content.text === 'string') return content.text
  if (content.type === undefined && typeof content.text === 'string') return content.text
  if (isRecord(content.content)) return extractUserTextFromAcpContent(content.content, depth + 1)
  return ''
}

function fileNameFromUri(uri: string): string {
  try {
    if (uri.startsWith('file://')) {
      return sanitizeAcpFileLeafName(fileURLToPath(uri))
    }
    const parsed = new URL(uri)
    const segment = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).at(-1) ?? '')
    return sanitizeAcpFileLeafName(segment)
  } catch {
    return sanitizeAcpFileLeafName(uri)
  }
}

function syntheticReplayAttachmentId(uri: string, name: string, index: number): string {
  const hash = createHash('sha256')
    .update(`replay:${uri}:${name}:${String(index)}`)
    .digest('hex')
  return `sha256:${hash}`
}

function estimateBase64Bytes(raw: string): number {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return 0
  let padding = 0
  if (trimmed.endsWith('==')) padding = 2
  else if (trimmed.endsWith('=')) padding = 1
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding)
}

function parseReplayedFileBlock(
  entry: unknown,
  index: number,
  depth = 0,
): AcpFileAttachment | null {
  if (depth > MAX_REPLAY_DEPTH || !isRecord(entry)) return null
  if (entry.type === 'resource_link') {
    const rawMime = typeof entry.mimeType === 'string' ? entry.mimeType : entry.mime_type
    if (typeof rawMime === 'string' && rawMime.trim().toLowerCase() === 'inode/directory') {
      return null
    }
    const uri = typeof entry.uri === 'string' ? entry.uri : ''
    const rawName = typeof entry.name === 'string' && entry.name.trim() ? entry.name : ''
    const name = rawName ? sanitizeAcpFileLeafName(rawName) : fileNameFromUri(uri)
    const mimeType = resolveAcpFileMimeType(name, typeof rawMime === 'string' ? rawMime : null)
    const rawSize =
      typeof entry.size === 'number' && Number.isSafeInteger(entry.size) ? entry.size : 0
    const bytes = Math.max(0, Math.min(ACP_FILE_MAX_BYTES, rawSize))
    return {
      attachmentId: syntheticReplayAttachmentId(uri, name, index),
      name,
      mimeType,
      bytes,
    }
  }
  if (entry.type === 'resource' && isRecord(entry.resource)) {
    const res = entry.resource
    const uri = typeof res.uri === 'string' ? res.uri : ''
    const name = fileNameFromUri(uri)
    const rawMime = typeof res.mimeType === 'string' ? res.mimeType : res.mime_type
    const mimeType = resolveAcpFileMimeType(name, typeof rawMime === 'string' ? rawMime : null)
    let bytes = 0
    if (typeof res.text === 'string') {
      bytes = Buffer.byteLength(res.text, 'utf8')
    } else if (typeof res.blob === 'string') {
      bytes = estimateBase64Bytes(res.blob)
    }
    return {
      attachmentId: syntheticReplayAttachmentId(uri, name, index),
      name,
      mimeType,
      bytes: Math.max(0, Math.min(ACP_FILE_MAX_BYTES, bytes)),
    }
  }
  if (isRecord(entry.content)) return parseReplayedFileBlock(entry.content, index, depth + 1)
  return null
}

/** 从 `session/load` 回放的 `user_message_chunk` 载荷中提取 `resource_link` 与 `resource` 文件附件摘要。 */
export function extractFilesFromAcpContent(content: unknown): AcpFileAttachment[] {
  const entries = Array.isArray(content) ? content.slice(0, MAX_REPLAY_ENTRIES) : [content]
  const results: AcpFileAttachment[] = []
  for (const entry of entries) {
    if (results.length >= ACP_FILE_MAX_ITEMS) break
    const file = parseReplayedFileBlock(entry, results.length)
    if (file) results.push(file)
  }
  return results
}
