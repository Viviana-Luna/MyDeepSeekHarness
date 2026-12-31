/**
 * 原生会话消息图片展示组件：按需经主进程拉取会话图片附件 Data URL，
 * 支持加载失败手动重试以及点击或键盘激活打开全屏灯箱预览。
 * 运行在 renderer；卸载或附件标识变更时自动丢弃在途读取结果。
 */
import { useEffect, useState } from 'react'
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import { getDesktopBridge } from '../../services/desktop.ts'
import { ImagePreviewLightbox } from '../../shared/ui/ImagePreviewLightbox.tsx'
import {
  readCachedSessionImagePreview,
  rememberSessionImagePreview,
} from './session-image-cache.ts'

/** 原生会话消息图片组件属性。 */
export interface SessionImageProps {
  readonly sessionId: string
  readonly attachmentId: string
  readonly name: string
  readonly mediaType?: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly width?: number
  readonly height?: number
  readonly bytes?: number
  readonly onSendToComposer?: ((image: DesktopImageAttachment) => void) | undefined
}

function formatImageMeta(
  width: number | undefined,
  height: number | undefined,
  bytes: number | undefined,
): string | undefined {
  const parts: string[] = []
  if (width !== undefined && height !== undefined)
    parts.push(`${String(width)} × ${String(height)}`)
  if (bytes !== undefined) {
    parts.push(
      bytes < 1024 * 1024
        ? `${String(Math.max(1, Math.round(bytes / 1024)))} KB`
        : `${(bytes / (1024 * 1024)).toFixed(1)} MB`,
    )
  }
  return parts.length > 0 ? parts.join(' · ') : undefined
}

/** 渲染单条原生用户消息中的图片附件，点击可在顶层灯箱中放大查看。 */
export function SessionImage({
  sessionId,
  attachmentId,
  name,
  mediaType,
  width,
  height,
  bytes,
  onSendToComposer,
}: SessionImageProps) {
  const [source, setSource] = useState<string | null>(() =>
    readCachedSessionImagePreview(sessionId, attachmentId),
  )
  const [error, setError] = useState(false)
  const [revision, setRevision] = useState(0)
  const [previewOpen, setPreviewOpen] = useState(false)

  useEffect(() => {
    let active = true
    setError(false)
    setPreviewOpen(false)
    const cached = revision === 0 ? readCachedSessionImagePreview(sessionId, attachmentId) : null
    if (cached !== null) {
      setSource(cached)
      return () => {
        active = false
      }
    }
    setSource(null)
    const request =
      mediaType !== undefined && width !== undefined && height !== undefined && bytes !== undefined
        ? {
            sessionId,
            attachmentId,
            attachment: {
              attachmentId,
              mediaType,
              width,
              height,
              bytes,
              ...(name ? { name } : {}),
            },
          }
        : { sessionId, attachmentId }
    void getDesktopBridge()
      .host.call('getSessionAttachment', request)
      .then(
        value => {
          if (!active) return
          if (
            typeof value !== 'string' ||
            !/^data:image\/(png|jpeg|webp|gif);base64,/iu.test(value)
          ) {
            setError(true)
            return
          }
          rememberSessionImagePreview(sessionId, attachmentId, value)
          setSource(value)
        },
        () => {
          if (active) setError(true)
        },
      )
    return () => {
      active = false
    }
  }, [sessionId, attachmentId, name, mediaType, width, height, bytes, revision])

  if (error) {
    return (
      <button type="button" onClick={() => setRevision(value => value + 1)}>
        图片加载失败，点击重试
      </button>
    )
  }
  if (source === null) return <span role="status">正在读取图片…</span>

  const meta = formatImageMeta(width, height, bytes)
  return (
    <>
      <button
        type="button"
        aria-label={`放大查看图片 ${name}`}
        title={meta ? `${name}（${meta}）· 点击放大查看` : `${name} · 点击放大查看`}
        onClick={() => setPreviewOpen(true)}
        style={{
          display: 'inline-block',
          maxWidth: '100%',
          padding: 0,
          border: 0,
          borderRadius: 8,
          background: 'transparent',
          cursor: 'zoom-in',
          lineHeight: 0,
        }}
      >
        <img
          src={source}
          alt={name}
          onError={() => setError(true)}
          style={{
            display: 'block',
            maxWidth: '100%',
            maxHeight: 420,
            objectFit: 'contain',
            borderRadius: 8,
          }}
        />
      </button>
      <ImagePreviewLightbox
        items={[{ src: source, name, meta }]}
        index={previewOpen ? 0 : null}
        onClose={() => setPreviewOpen(false)}
        onSendToComposer={onSendToComposer}
      />
    </>
  )
}
