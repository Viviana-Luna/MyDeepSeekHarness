/**
 * 输入区待发送附件预览栏：统一渲染待发送图片缩略图（含放大灯箱）、参考文件夹胶囊
 * 与普通文件上传状态卡片，并支持移除与失败重试。
 * 运行在 renderer；仅维护图片灯箱预览索引，切换会话或清空图片时自动关闭灯箱。
 */
import { FileText, Folder, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { DesktopFolderAttachment } from '../../../../shared/chat-assets.ts'
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import type { SessionFileAttachment } from '../../models/workspace/store.ts'
import { ImagePreviewLightbox } from '../../shared/ui/ImagePreviewLightbox.tsx'
import { formatAttachmentSize } from './composer-attachments.ts'

/** 输入区附件预览栏组件属性。 */
export interface ComposerAttachmentBarProps {
  readonly sessionId: string | undefined
  readonly images: readonly DesktopImageAttachment[]
  readonly folders: readonly DesktopFolderAttachment[]
  readonly files: readonly SessionFileAttachment[]
  readonly onRemoveImage: (index: number) => void
  readonly onRemoveFolder: (folderId: string) => void
  readonly onRemoveFile: (fileId: string) => void
  readonly onRetryFile: (fileId: string) => void
}

function resolveFileStatusLabel(file: SessionFileAttachment): string {
  if (file.status === 'uploading') return '正在上传…'
  if (file.status === 'ready') return '已就绪'
  return file.error ?? '上传失败'
}

function FolderAttachmentList({
  folders,
  onRemove,
}: {
  readonly folders: readonly DesktopFolderAttachment[]
  readonly onRemove: (folderId: string) => void
}) {
  if (folders.length === 0) return null
  return (
    <ul className="composer-file-attachments" aria-label="待发送文件夹">
      {folders.map(folder => {
        const suffix = folder.truncated ? '+' : ''
        return (
          <li
            key={folder.id}
            data-upload-status="ready"
            title={`${folder.path} · ${String(folder.entryCount)} 项${suffix}`}
          >
            <Folder size={18} aria-hidden="true" />
            <div>
              <strong>{folder.name}</strong>
              <small>
                文件夹 · {String(folder.entryCount)} 项{suffix}
              </small>
            </div>
            <button
              type="button"
              aria-label={`移除文件夹 ${folder.name}`}
              onClick={() => {
                onRemove(folder.id)
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </li>
        )
      })}
    </ul>
  )
}

function FileAttachmentList({
  files,
  onRetry,
  onRemove,
}: {
  readonly files: readonly SessionFileAttachment[]
  readonly onRetry: (fileId: string) => void
  readonly onRemove: (fileId: string) => void
}) {
  if (files.length === 0) return null
  return (
    <ul className="composer-file-attachments" aria-label="待发送文件">
      {files.map(file => (
        <li key={file.id} data-upload-status={file.status} title={file.error ?? file.name}>
          <FileText size={18} aria-hidden="true" />
          <div>
            <strong>{file.name}</strong>
            <small>
              {formatAttachmentSize(file.bytes)} · {resolveFileStatusLabel(file)}
            </small>
          </div>
          {file.status === 'error' && (
            <button
              type="button"
              aria-label={`重试上传 ${file.name}`}
              onClick={() => {
                onRetry(file.id)
              }}
            >
              重试
            </button>
          )}
          <button
            type="button"
            aria-label={`移除附件 ${file.name}`}
            onClick={() => {
              onRemove(file.id)
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  )
}

/** 渲染待发送图片、文件夹与普通文件列表，并托管图片放大灯箱预览。 */
export function ComposerAttachmentBar({
  sessionId,
  images,
  folders,
  files,
  onRemoveImage,
  onRemoveFolder,
  onRemoveFile,
  onRetryFile,
}: ComposerAttachmentBarProps) {
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)

  useEffect(() => {
    setPreviewIndex(null)
  }, [sessionId])

  useEffect(() => {
    if (images.length === 0) setPreviewIndex(null)
  }, [images.length])

  const lightboxItems = images.map(image => ({
    src: `data:${image.mediaType};base64,${image.base64}`,
    name: image.name,
    meta: formatAttachmentSize(image.bytes),
  }))

  return (
    <>
      {images.length > 0 && (
        <ul className="composer-attachments" aria-label="待发送图片">
          {images.map((image, index) => (
            <li
              key={`${image.name}:${String(index)}`}
              title={`${image.name} · ${formatAttachmentSize(image.bytes)} · 点击放大查看`}
            >
              <button
                type="button"
                className="composer-attachment-preview"
                aria-label={`放大查看图片 ${image.name}`}
                onClick={() => {
                  setPreviewIndex(index)
                }}
              >
                <img src={`data:${image.mediaType};base64,${image.base64}`} alt={image.name} />
              </button>
              <button
                type="button"
                aria-label={`移除附件 ${image.name}`}
                title="移除图片"
                onClick={() => {
                  setPreviewIndex(null)
                  onRemoveImage(index)
                }}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <ImagePreviewLightbox
        items={lightboxItems}
        index={previewIndex}
        onClose={() => {
          setPreviewIndex(null)
        }}
      />
      <FolderAttachmentList folders={folders} onRemove={onRemoveFolder} />
      <FileAttachmentList files={files} onRetry={onRetryFile} onRemove={onRemoveFile} />
    </>
  )
}
