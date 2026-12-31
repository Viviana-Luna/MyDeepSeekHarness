/**
 * 会话图片预览内存缓存：在乐观用户气泡向已落盘 `SessionImage` 过渡时，
 * 复用刚发送图片的本地 Data URL，消除 `getSessionAttachment` 往返导致的空白或“正在读取图片…”闪烁。
 * 运行在 renderer；仅保存有界内存 LRU 映射，不写盘。
 */
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'

const MAX_CACHED_IMAGE_PREVIEWS = 64
const DATA_IMAGE_URL_PATTERN = /^data:image\/(png|jpeg|webp|gif);base64,/iu
const previewCache = new Map<string, string>()

function cacheKey(sessionId: string, attachmentId: string): string {
  return `${sessionId}\0${attachmentId}`
}

/** 将待发送桌面图片附件转换为可直接渲染的 Data URL。 */
export function imageAttachmentToDataUrl(
  attachment: Pick<DesktopImageAttachment, 'mediaType' | 'base64'>,
): string {
  return `data:${attachment.mediaType};base64,${attachment.base64}`
}

/** 写入指定会话附件的本地预览 Data URL，超出容量时按 LRU 淘汰最旧项。 */
export function rememberSessionImagePreview(
  sessionId: string,
  attachmentId: string,
  dataUrl: string,
): void {
  if (!sessionId || !attachmentId || !DATA_IMAGE_URL_PATTERN.test(dataUrl)) return
  const key = cacheKey(sessionId, attachmentId)
  if (previewCache.has(key)) previewCache.delete(key)
  previewCache.set(key, dataUrl)
  while (previewCache.size > MAX_CACHED_IMAGE_PREVIEWS) {
    const oldest = previewCache.keys().next().value
    if (oldest === undefined) break
    previewCache.delete(oldest)
  }
}

/** 同步读取指定会话附件的已缓存预览 Data URL；命中时刷新最近使用顺序。 */
export function readCachedSessionImagePreview(
  sessionId: string,
  attachmentId: string,
): string | null {
  if (!sessionId || !attachmentId) return null
  const key = cacheKey(sessionId, attachmentId)
  const hit = previewCache.get(key)
  if (hit === undefined) return null
  previewCache.delete(key)
  previewCache.set(key, hit)
  return hit
}

/** 清空指定会话或全部会话的图片预览缓存。 */
export function clearSessionImagePreviewCache(sessionId?: string): void {
  if (sessionId === undefined) {
    previewCache.clear()
    return
  }
  const prefix = `${sessionId}\0`
  for (const key of previewCache.keys()) {
    if (key.startsWith(prefix)) previewCache.delete(key)
  }
}
