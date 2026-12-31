/**
 * 桌面图片附件 IPC 契约、魔数探测与边界解析校验。
 *
 * 在主进程附件控制器、preload 桥接与 renderer 粘贴/拖放输入间共享，全程屏蔽本机绝对路径。
 * 本模块仅包含静态常量、二进制头检测与纯校验逻辑，不持有运行时资源。
 */
import { boundedString, isRecord } from './validation.ts'

/** 受支持的桌面图片附件 MIME 媒体类型白名单。 */
export const DESKTOP_IMAGE_ATTACHMENT_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

/** 受支持的桌面图片附件 MIME 媒体类型联合。 */
export type DesktopImageAttachmentMediaType = (typeof DESKTOP_IMAGE_ATTACHMENT_MEDIA_TYPES)[number]

/** 选择与导入图片附件的 IPC 通道定义。 */
export const DESKTOP_ATTACHMENT_CHANNELS = Object.freeze({
  chooseImages: 'dsh-desktop:attachments:choose-images',
  importImages: 'dsh-desktop:attachments:import-images',
})

/** 单张图片文件名的最大字符长度。 */
export const DESKTOP_IMAGE_ATTACHMENT_MAX_NAME_LENGTH = 255

/** 单张图片允许的最大字节数（16 MiB）。 */
export const DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024

/** 单次提交允许携带的最大图片数量。 */
export const DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS = 16

/** 单次提交最大图片数量的兼容别名。 */
export const DESKTOP_IMAGE_ATTACHMENT_MAX_COUNT = DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS

/** 单次提交全部图片附件累计允许的最大总字节数（32 MiB）。 */
export const DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES = 32 * 1024 * 1024

/** 面向 renderer 传递的无路径图片附件载荷。 */
export interface DesktopImageAttachment {
  readonly name: string
  readonly mediaType: DesktopImageAttachmentMediaType
  readonly base64: string
  readonly bytes: number
}

/** 用户主动拖入或粘贴到 renderer 的原始图片字节载荷（不携带磁盘路径）。 */
export interface DesktopDroppedImage {
  readonly name: string
  readonly bytes: Uint8Array
}

const EXTENSION_TO_MEDIA_TYPE: ReadonlyMap<string, DesktopImageAttachmentMediaType> = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
])

const ALLOWED_MEDIA_TYPE_SET: ReadonlySet<string> = new Set(DESKTOP_IMAGE_ATTACHMENT_MEDIA_TYPES)
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46] as const
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50] as const
const GIF87A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] as const
const GIF89A_MAGIC = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] as const

function matchesSignature(data: Uint8Array, offset: number, signature: readonly number[]): boolean {
  if (data.length < offset + signature.length) return false
  for (let index = 0; index < signature.length; index += 1) {
    if (data[offset + index] !== signature[index]) return false
  }
  return true
}

/**
 * 按文件名后缀解析对应的图片 MIME 类型；无扩展名或不在白名单内时返回 null。
 */
export function desktopImageMediaTypeFromFileName(
  fileName: string,
): DesktopImageAttachmentMediaType | null {
  const dotIndex = fileName.lastIndexOf('.')
  if (dotIndex < 0) return null
  return EXTENSION_TO_MEDIA_TYPE.get(fileName.slice(dotIndex).toLowerCase()) ?? null
}

/**
 * 通过文件魔数字节识别常见栅格图片格式（PNG/JPEG/WebP/GIF）；未命中时返回 null。
 */
export function detectDesktopImageMediaType(
  data: Uint8Array,
): DesktopImageAttachmentMediaType | null {
  if (matchesSignature(data, 0, PNG_MAGIC)) return 'image/png'
  if (matchesSignature(data, 0, JPEG_MAGIC)) return 'image/jpeg'
  if (
    data.length >= 12 &&
    matchesSignature(data, 0, RIFF_MAGIC) &&
    matchesSignature(data, 8, WEBP_MAGIC)
  ) {
    return 'image/webp'
  }
  if (matchesSignature(data, 0, GIF87A_MAGIC) || matchesSignature(data, 0, GIF89A_MAGIC)) {
    return 'image/gif'
  }
  return null
}

function throwAttachmentError(detail: string): never {
  throw new Error(`图片附件${detail}`)
}

function decodeBase64ByteCount(encoded: string): number {
  const host = globalThis as typeof globalThis & {
    atob?: (source: string) => string
    Buffer?: { from(source: string, encoding: 'base64'): { byteLength: number } }
  }
  if (typeof host.atob === 'function') return host.atob(encoded).length
  if (host.Buffer !== undefined) return host.Buffer.from(encoded, 'base64').byteLength
  throwAttachmentError('运行时不支持 Base64 校验')
}

function parseSingleAttachment(raw: unknown): DesktopImageAttachment {
  if (!isRecord(raw)) throwAttachmentError('记录无效')
  const name = boundedString(raw.name, DESKTOP_IMAGE_ATTACHMENT_MAX_NAME_LENGTH)
  if (name === null) throwAttachmentError('名称无效')
  if (typeof raw.mediaType !== 'string' || !ALLOWED_MEDIA_TYPE_SET.has(raw.mediaType)) {
    throwAttachmentError('媒体类型无效')
  }
  if (
    typeof raw.base64 !== 'string' ||
    raw.base64.length === 0 ||
    raw.base64.length % 4 !== 0 ||
    !BASE64_PATTERN.test(raw.base64)
  ) {
    throwAttachmentError('Base64 数据无效')
  }
  if (
    typeof raw.bytes !== 'number' ||
    !Number.isSafeInteger(raw.bytes) ||
    raw.bytes <= 0 ||
    raw.bytes > DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES
  ) {
    throwAttachmentError('字节数无效')
  }
  if (decodeBase64ByteCount(raw.base64) !== raw.bytes) {
    throwAttachmentError('Base64 与字节数不一致')
  }
  return {
    name,
    mediaType: raw.mediaType as DesktopImageAttachmentMediaType,
    base64: raw.base64,
    bytes: raw.bytes,
  }
}

function assertTotalByteBudget(totalBytes: number): void {
  if (totalBytes <= DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES) return
  const limitMiB = DESKTOP_IMAGE_ATTACHMENT_MAX_TOTAL_BYTES / (1024 * 1024)
  throwAttachmentError(`总大小必须在 ${String(limitMiB)} MB 以内`)
}

/**
 * 严格校验已编码的图片附件列表，确保格式、单张体积与总大小符合安全配额。
 * @throws 数量超限、任意字段不合法或总字节数越界时抛出中文错误。
 */
export function parseDesktopImageAttachments(input: unknown): readonly DesktopImageAttachment[] {
  if (!Array.isArray(input) || input.length > DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS) {
    throwAttachmentError('列表必须是 16 张以内的图片附件')
  }
  let totalBytes = 0
  return input.map(entry => {
    const parsed = parseSingleAttachment(entry)
    totalBytes += parsed.bytes
    assertTotalByteBudget(totalBytes)
    return parsed
  })
}

function parseSingleDroppedImage(raw: unknown): DesktopDroppedImage {
  if (!isRecord(raw)) throwAttachmentError('拖放记录无效')
  const name = boundedString(raw.name, DESKTOP_IMAGE_ATTACHMENT_MAX_NAME_LENGTH)
  // 禁止路径分隔符与空字节，防止 renderer 传入伪造路径试探本机文件系统。
  if (name === null || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throwAttachmentError('拖放文件名称无效')
  }
  if (
    !(raw.bytes instanceof Uint8Array) ||
    raw.bytes.byteLength === 0 ||
    raw.bytes.byteLength > DESKTOP_IMAGE_ATTACHMENT_MAX_BYTES
  ) {
    throwAttachmentError('拖放文件必须是 16 MB 以内的非空图片')
  }
  return { name, bytes: raw.bytes }
}

/**
 * 严格校验用户主动拖放或粘贴的原始图片字节集合，拒绝路径注入与超额体积。
 * @throws 拖放列表为空、超量、含非法文件名或总大小越界时抛出中文错误。
 */
export function parseDesktopDroppedImages(input: unknown): readonly DesktopDroppedImage[] {
  if (
    !Array.isArray(input) ||
    input.length === 0 ||
    input.length > DESKTOP_IMAGE_ATTACHMENT_MAX_ITEMS
  ) {
    throwAttachmentError('拖放列表必须是 1 至 16 张图片')
  }
  let totalBytes = 0
  return input.map(entry => {
    const parsed = parseSingleDroppedImage(entry)
    totalBytes += parsed.bytes.byteLength
    assertTotalByteBudget(totalBytes)
    return parsed
  })
}
