/**
 * 对话受控内联图片与媒体画廊组件：
 * 1) 支持加载 `data:image/*`、原生会话附件（`getSessionAttachment`）、ACP 内容寻址图片与受控本机路径；
 * 2) 内置有界 LRU `blob:` URL 缓存，消除虚拟列表滚动出入视口时的重复 IPC 与闪烁；
 * 3) 提供悬停操作条与顶层灯箱预览（放大、另存为、文件管理器定位、一键引用到输入框）。
 * 运行在 renderer；仅缓存有界对象 URL，淘汰时自动 `URL.revokeObjectURL`。
 */
import { Download, FileImage, FolderOpen, MessageSquarePlus } from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DesktopAcpAssetRef } from '../../../../shared/chat-assets.ts'
import type {
  DesktopImageAttachment,
  DesktopImageAttachmentMediaType,
} from '../../../../shared/image-attachments.ts'
import { getDesktopBridge } from '../../services/desktop.ts'
import {
  ImagePreviewLightbox,
  revealInFolderLabel,
  type ImagePreviewItem,
} from '../../shared/ui/ImagePreviewLightbox.tsx'
import styles from './ChatInlineImage.module.css'

/** 单张待加载的对话图片源描述。 */
export interface ChatMediaSource {
  readonly key: string
  readonly name: string
  readonly dataUrl?: string | undefined
  readonly sessionId?: string | undefined
  readonly attachmentId?: string | undefined
  readonly acpAttachment?: DesktopAcpAssetRef | undefined
  readonly filePath?: string | undefined
  readonly projectCwd?: string | undefined
  readonly mediaType?: DesktopImageAttachmentMediaType | undefined
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly bytes?: number | undefined
}

interface LoadedChatImage {
  readonly src: string
  readonly isBlobUrl: boolean
  readonly attachment: DesktopImageAttachment
  readonly localPath?: string | undefined
  readonly acpAttachment?: DesktopAcpAssetRef | undefined
  readonly meta?: string | undefined
}

const IMAGE_CACHE_MAX = 64
const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/iu
const loadedImageCache = new Map<string, LoadedChatImage>()

function revokeBlobIfNeeded(entry: LoadedChatImage | undefined): void {
  if (entry?.isBlobUrl && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(entry.src)
  }
}

function cacheSet(key: string, entry: LoadedChatImage): void {
  const previous = loadedImageCache.get(key)
  if (previous !== undefined) {
    loadedImageCache.delete(key)
    if (previous.src !== entry.src) revokeBlobIfNeeded(previous)
  }
  loadedImageCache.set(key, entry)
  while (loadedImageCache.size > IMAGE_CACHE_MAX) {
    const oldestKey = loadedImageCache.keys().next().value
    if (oldestKey === undefined) break
    const evicted = loadedImageCache.get(oldestKey)
    loadedImageCache.delete(oldestKey)
    revokeBlobIfNeeded(evicted)
  }
}

function cacheGet(key: string): LoadedChatImage | undefined {
  const existing = loadedImageCache.get(key)
  if (!existing) return undefined
  loadedImageCache.delete(key)
  loadedImageCache.set(key, existing)
  return existing
}

function formatMeta(
  width: number | undefined,
  height: number | undefined,
  bytes: number | undefined,
): string | undefined {
  const parts: string[] = []
  if (width !== undefined && height !== undefined) {
    parts.push(`${String(width)} × ${String(height)}`)
  }
  if (bytes !== undefined && bytes > 0) {
    parts.push(
      bytes < 1024 * 1024
        ? `${String(Math.max(1, Math.round(bytes / 1024)))} KB`
        : `${(bytes / (1024 * 1024)).toFixed(1)} MB`,
    )
  }
  return parts.length > 0 ? parts.join(' · ') : undefined
}

function buildObjectUrl(
  mediaType: DesktopImageAttachmentMediaType,
  base64: string,
): {
  readonly src: string
  readonly isBlobUrl: boolean
} {
  if (typeof URL.createObjectURL === 'function' && typeof atob === 'function') {
    try {
      const binary = atob(base64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
      const blob = new Blob([bytes], { type: mediaType })
      return { src: URL.createObjectURL(blob), isBlobUrl: true }
    } catch {
      // 回退至 Data URL，确保测试环境与异常场景仍可正常展示。
    }
  }
  return { src: `data:${mediaType};base64,${base64}`, isBlobUrl: false }
}

function parseDataUrlToLoaded(source: ChatMediaSource, dataUrl: string): LoadedChatImage | null {
  const match = DATA_URL_RE.exec(dataUrl)
  if (!match?.[1] || !match[2]) return null
  const mediaType = match[1].toLowerCase() as DesktopImageAttachmentMediaType
  const base64 = match[2]
  const bytes = source.bytes ?? Math.floor((base64.replace(/=+$/u, '').length * 3) / 4)
  if (bytes <= 0) return null
  return {
    src: dataUrl,
    isBlobUrl: false,
    attachment: { name: source.name, mediaType, base64, bytes },
    localPath: source.filePath,
    acpAttachment: source.acpAttachment,
    meta: formatMeta(source.width, source.height, bytes),
  }
}

function cacheKeyFor(source: ChatMediaSource): string {
  if (source.acpAttachment) {
    return `acp:${source.acpAttachment.attachmentId}:${source.acpAttachment.name}`
  }
  if (source.sessionId && source.attachmentId) {
    return `session:${source.sessionId}:${source.attachmentId}`
  }
  if (source.filePath) {
    return `file:${source.projectCwd ?? ''}:${source.filePath}`
  }
  return `key:${source.key}`
}

async function loadChatMediaSource(source: ChatMediaSource): Promise<LoadedChatImage> {
  if (source.dataUrl) {
    const direct = parseDataUrlToLoaded(source, source.dataUrl)
    if (!direct) throw new Error('无效的图片 Data URL')
    return direct
  }
  const bridge = getDesktopBridge()
  if (source.sessionId && source.attachmentId) {
    const request =
      source.mediaType && source.width && source.height && source.bytes
        ? {
            sessionId: source.sessionId,
            attachmentId: source.attachmentId,
            attachment: {
              attachmentId: source.attachmentId,
              mediaType: source.mediaType,
              width: source.width,
              height: source.height,
              bytes: source.bytes,
              ...(source.name ? { name: source.name } : {}),
            },
          }
        : { sessionId: source.sessionId, attachmentId: source.attachmentId }
    const value = await bridge.host.call('getSessionAttachment', request)
    if (typeof value !== 'string') throw new Error('无效的会话图片响应')
    const parsed = parseDataUrlToLoaded(source, value)
    if (!parsed) throw new Error('无法解析会话图片附件')
    return parsed
  }
  const reader = bridge.attachments?.readChatAssetImage
  if (typeof reader !== 'function') throw new Error('当前桌面环境不支持读取本地图片')
  const result = await reader({
    ...(source.acpAttachment ? { acpAttachment: source.acpAttachment } : {}),
    ...(source.filePath ? { filePath: source.filePath } : {}),
    ...(source.projectCwd ? { projectCwd: source.projectCwd } : {}),
  })
  const url = buildObjectUrl(result.mediaType, result.base64)
  return {
    src: url.src,
    isBlobUrl: url.isBlobUrl,
    attachment: {
      name: result.name || source.name,
      mediaType: result.mediaType,
      base64: result.base64,
      bytes: result.bytes,
    },
    localPath: result.localPath ?? source.filePath,
    acpAttachment: source.acpAttachment,
    meta: formatMeta(source.width, source.height, result.bytes),
  }
}

/** 根据单个图片源按需加载并缓存 `LoadedChatImage`。 */
export function useLoadedChatImage(source: ChatMediaSource | null): {
  readonly loaded: LoadedChatImage | null
  readonly error: boolean
  readonly retry: () => void
} {
  const key = source ? cacheKeyFor(source) : null
  const sourceRef = useRef(source)
  sourceRef.current = source
  const [retryState, setRetryState] = useState<{
    readonly key: string | null
    readonly count: number
  }>({ key: null, count: 0 })
  const revision = retryState.key === key ? retryState.count : 0
  const [loaded, setLoaded] = useState<LoadedChatImage | null>(() =>
    key ? (cacheGet(key) ?? null) : null,
  )
  const [error, setError] = useState(false)

  useEffect(() => {
    const currentSource = sourceRef.current
    if (!currentSource || !key) {
      setLoaded(null)
      setError(false)
      return
    }
    const cached = cacheGet(key)
    if (cached && revision === 0) {
      setLoaded(cached)
      setError(false)
      return
    }
    let active = true
    setError(false)
    void loadChatMediaSource(currentSource).then(
      result => {
        if (!active) {
          revokeBlobIfNeeded(result)
          return
        }
        cacheSet(key, result)
        setLoaded(result)
      },
      () => {
        if (active) setError(true)
      },
    )
    return () => {
      active = false
    }
  }, [key, revision])

  const retry = useCallback(() => {
    setRetryState(prev => ({ key, count: prev.key === key ? prev.count + 1 : 1 }))
  }, [key])

  return { loaded, error, retry }
}

function toPreviewItem(loaded: LoadedChatImage, fallbackName: string): ImagePreviewItem {
  return {
    src: loaded.src,
    name: loaded.attachment.name || fallbackName,
    meta: loaded.meta,
    mediaType: loaded.attachment.mediaType,
    base64: loaded.attachment.base64,
    bytes: loaded.attachment.bytes,
    localPath: loaded.localPath,
    acpAttachment: loaded.acpAttachment,
  }
}

const ChatImageTile = memo(function ChatImageTile({
  source,
  onOpenPreview,
  onLoaded,
  onSendToComposer,
}: {
  readonly source: ChatMediaSource
  readonly onOpenPreview: (key: string) => void
  readonly onLoaded?: ((key: string, item: ImagePreviewItem) => void) | undefined
  readonly onSendToComposer?: ((image: DesktopImageAttachment) => void) | undefined
}) {
  const { loaded, error, retry } = useLoadedChatImage(source)
  const [imgFailed, setImgFailed] = useState(false)
  const revealLabel = revealInFolderLabel()
  const attachmentsApi = getDesktopBridge().attachments
  const previewItem = useMemo(
    () => (loaded ? toPreviewItem(loaded, source.name) : null),
    [loaded, source.name],
  )

  useEffect(() => {
    setImgFailed(false)
  }, [loaded?.src])

  useEffect(() => {
    if (previewItem && onLoaded) onLoaded(source.key, previewItem)
  }, [onLoaded, previewItem, source.key])

  if (error || imgFailed) {
    return (
      <span className={styles.fallback} data-chat-inline-image-error="true">
        <FileImage size={14} aria-hidden="true" />
        <span>{source.name || '图片'}</span>
        <button
          type="button"
          className={styles.retryBtn}
          onClick={() => {
            setImgFailed(false)
            retry()
          }}
        >
          重试
        </button>
      </span>
    )
  }

  if (loaded === null) {
    return (
      <span className={styles.skeleton} role="status" aria-label={`正在读取图片 ${source.name}`}>
        <FileImage size={16} aria-hidden="true" />
        <span>正在读取图片…</span>
      </span>
    )
  }

  const canSave = typeof attachmentsApi?.saveChatImageAs === 'function'
  const canReveal =
    (loaded.localPath !== undefined || loaded.acpAttachment !== undefined) &&
    typeof attachmentsApi?.revealChatAssetInFolder === 'function'

  return (
    <span className={styles.card} data-chat-inline-image="true">
      <button
        type="button"
        className={styles.trigger}
        aria-label={`放大查看图片 ${loaded.attachment.name}`}
        title={
          loaded.meta
            ? `${loaded.attachment.name}（${loaded.meta}）· 点击放大查看`
            : `${loaded.attachment.name} · 点击放大查看`
        }
        onClick={() => onOpenPreview(source.key)}
      >
        <img
          src={loaded.src}
          alt={loaded.attachment.name}
          className={styles.image}
          onError={() => setImgFailed(true)}
        />
      </button>
      {(canSave || canReveal || onSendToComposer !== undefined) && (
        <span className={styles.actions} aria-label="图片快捷操作">
          {onSendToComposer && (
            <button
              type="button"
              className={styles.actionBtn}
              aria-label="引用到输入框"
              title="引用到输入框"
              onClick={event => {
                event.stopPropagation()
                onSendToComposer(loaded.attachment)
              }}
            >
              <MessageSquarePlus size={13} aria-hidden="true" />
            </button>
          )}
          {canSave && (
            <button
              type="button"
              className={styles.actionBtn}
              aria-label="另存为图片"
              title="另存为…"
              onClick={event => {
                event.stopPropagation()
                void attachmentsApi
                  ?.saveChatImageAs?.({
                    name: loaded.attachment.name,
                    mediaType: loaded.attachment.mediaType,
                    base64: loaded.attachment.base64,
                  })
                  .catch(() => undefined)
              }}
            >
              <Download size={13} aria-hidden="true" />
            </button>
          )}
          {canReveal && (
            <button
              type="button"
              className={styles.actionBtn}
              aria-label={revealLabel}
              title={revealLabel}
              onClick={event => {
                event.stopPropagation()
                void attachmentsApi
                  ?.revealChatAssetInFolder?.({
                    ...(loaded.localPath ? { filePath: loaded.localPath } : {}),
                    ...(loaded.acpAttachment ? { acpAttachment: loaded.acpAttachment } : {}),
                  })
                  .catch(() => undefined)
              }}
            >
              <FolderOpen size={13} aria-hidden="true" />
            </button>
          )}
        </span>
      )}
    </span>
  )
})

/** 在 Markdown 正文中渲染单张受控内联图片，自带预览灯箱与快捷操作。 */
export const ChatInlineImage = memo(function ChatInlineImage({
  source,
  onSendToComposer,
}: {
  readonly source: ChatMediaSource
  readonly onSendToComposer?: ((image: DesktopImageAttachment) => void) | undefined
}) {
  const [previewItem, setPreviewItem] = useState<ImagePreviewItem | null>(null)
  const [open, setOpen] = useState(false)
  const items = useMemo(() => (previewItem ? [previewItem] : []), [previewItem])
  const handleLoaded = useCallback((_key: string, item: ImagePreviewItem) => {
    setPreviewItem(current =>
      current !== null &&
      current.src === item.src &&
      current.name === item.name &&
      current.meta === item.meta &&
      current.localPath === item.localPath
        ? current
        : item,
    )
  }, [])
  const handleOpenPreview = useCallback(() => {
    setOpen(true)
  }, [])
  const handleClose = useCallback(() => {
    setOpen(false)
  }, [])
  return (
    <>
      <ChatImageTile
        source={source}
        onLoaded={handleLoaded}
        onOpenPreview={handleOpenPreview}
        onSendToComposer={onSendToComposer}
      />
      <ImagePreviewLightbox
        items={items}
        index={open && items.length > 0 ? 0 : null}
        onClose={handleClose}
        onSendToComposer={onSendToComposer}
      />
    </>
  )
})

/** 渲染助手消息或工具交付物的多图栅格，支持灯箱内多图左右切换、另存为、定位与回填微调。 */
export const ChatMediaGallery = memo(function ChatMediaGallery({
  sources,
  label = '回复图片',
  onSendToComposer,
}: {
  readonly sources: readonly ChatMediaSource[]
  readonly label?: string | undefined
  readonly onSendToComposer?: ((image: DesktopImageAttachment) => void) | undefined
}) {
  const [loadedMap, setLoadedMap] = useState<Readonly<Record<string, ImagePreviewItem>>>({})
  const [activeKey, setActiveKey] = useState<string | null>(null)

  const handleLoaded = useCallback((key: string, item: ImagePreviewItem) => {
    setLoadedMap(current => {
      const prev = current[key]
      if (
        prev !== undefined &&
        prev.src === item.src &&
        prev.name === item.name &&
        prev.meta === item.meta &&
        prev.localPath === item.localPath
      ) {
        return current
      }
      return { ...current, [key]: item }
    })
  }, [])

  const orderedPreviewItems = useMemo(
    () =>
      sources
        .map(source => ({ key: source.key, item: loadedMap[source.key] }))
        .filter(
          (entry): entry is { key: string; item: ImagePreviewItem } => entry.item !== undefined,
        ),
    [loadedMap, sources],
  )
  const lightboxItems = useMemo(
    () => orderedPreviewItems.map(entry => entry.item),
    [orderedPreviewItems],
  )
  const activeIndex = useMemo(() => {
    if (activeKey === null) return null
    const found = orderedPreviewItems.findIndex(entry => entry.key === activeKey)
    return found >= 0 ? found : null
  }, [activeKey, orderedPreviewItems])
  const handleClose = useCallback(() => {
    setActiveKey(null)
  }, [])

  if (sources.length === 0) return null

  return (
    <>
      <div
        className={`${styles.gallery}${sources.length > 1 ? ` ${styles.galleryGrid}` : ''}`}
        aria-label={label}
        data-chat-media-gallery="true"
      >
        {sources.map(source => (
          <ChatImageTile
            key={source.key}
            source={source}
            onLoaded={handleLoaded}
            onOpenPreview={setActiveKey}
            onSendToComposer={onSendToComposer}
          />
        ))}
      </div>
      <ImagePreviewLightbox
        items={lightboxItems}
        index={activeIndex}
        onClose={handleClose}
        onSendToComposer={onSendToComposer}
      />
    </>
  )
})
