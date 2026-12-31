/**
 * 通用图片灯箱预览弹层：通过 Portal 在视口顶层居中呈现高清图片，
 * 支持适应窗口/原始尺寸切换、多图左右导航、另存为、系统文件管理器定位、一键引用到输入框、
 * Tab 焦点围栏、点击遮罩与 Escape 关闭并恢复触发焦点。
 * 运行在 renderer；打开期间注册全局键盘监听并在关闭或卸载时彻底移除。
 */
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  FolderOpen,
  MessageSquarePlus,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { DesktopAcpAssetRef } from '../../../../shared/chat-assets.ts'
import type {
  DesktopImageAttachment,
  DesktopImageAttachmentMediaType,
} from '../../../../shared/image-attachments.ts'
import { getDesktopBridge } from '../../services/desktop.ts'
import styles from './ImagePreviewLightbox.module.css'

/** 单张待预览图片的展示与可选源文件元数据。 */
export interface ImagePreviewItem {
  readonly src: string
  readonly name: string
  readonly meta?: string | undefined
  readonly mediaType?: DesktopImageAttachmentMediaType | undefined
  readonly base64?: string | undefined
  readonly bytes?: number | undefined
  readonly localPath?: string | undefined
  readonly acpAttachment?: DesktopAcpAssetRef | undefined
}

/** 图片灯箱预览弹层属性。 */
export interface ImagePreviewLightboxProps {
  readonly items: readonly ImagePreviewItem[]
  readonly index: number | null
  readonly onClose: () => void
  readonly onSendToComposer?: ((image: DesktopImageAttachment) => void) | undefined
}

const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/iu

/** 返回与当前平台匹配的文件管理器定位文案。 */
export function revealInFolderLabel(): string {
  const platform =
    typeof document !== 'undefined' ? document.documentElement.dataset.platform : undefined
  if (platform === 'darwin') return '在访达中显示'
  if (platform === 'win32') return '在资源管理器中显示'
  return '在文件管理器中显示'
}

/** 从灯箱预览项中提取可保存或回填输入框的标准 `DesktopImageAttachment` 载荷。 */
export function extractImageAttachmentFromPreview(
  item: ImagePreviewItem,
): DesktopImageAttachment | null {
  if (item.mediaType && item.base64) {
    const bytes = item.bytes ?? Math.floor((item.base64.replace(/=+$/u, '').length * 3) / 4)
    if (bytes > 0) {
      return { name: item.name, mediaType: item.mediaType, base64: item.base64, bytes }
    }
  }
  const match = DATA_URL_RE.exec(item.src)
  if (match?.[1] && match[2]) {
    const base64 = match[2]
    const bytes = Math.floor((base64.replace(/=+$/u, '').length * 3) / 4)
    if (bytes > 0) {
      return {
        name: item.name,
        mediaType: match[1].toLowerCase() as DesktopImageAttachmentMediaType,
        base64,
        bytes,
      }
    }
  }
  return null
}

function clampIndex(index: number, length: number): number {
  if (length <= 0) return 0
  return Math.max(0, Math.min(length - 1, index))
}

function trapDialogTabFocus(dialog: HTMLElement | null, event: KeyboardEvent): void {
  if (dialog === null) return
  const focusables = [
    ...dialog.querySelectorAll<HTMLElement>(
      'button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])',
    ),
  ]
  if (focusables.length === 0) return
  const first = focusables[0]!
  const last = focusables[focusables.length - 1]!
  const active = document.activeElement
  if (event.shiftKey) {
    if (active === first || !dialog.contains(active)) {
      event.preventDefault()
      last.focus()
    }
    return
  }
  if (active === last || !dialog.contains(active)) {
    event.preventDefault()
    first.focus()
  }
}

function LightboxToolbar(props: {
  readonly current: ImagePreviewItem
  readonly safeIndex: number
  readonly total: number
  readonly zoomed: boolean
  readonly feedback: string | null
  readonly closeBtnRef: { readonly current: HTMLButtonElement | null }
  readonly onSaveAs?: (() => void) | undefined
  readonly onReveal?: (() => void) | undefined
  readonly onSendToComposer?: (() => void) | undefined
  readonly onToggleZoom: () => void
  readonly onClose: () => void
}) {
  const {
    current,
    safeIndex,
    total,
    zoomed,
    feedback,
    closeBtnRef,
    onSaveAs,
    onReveal,
    onSendToComposer,
    onToggleZoom,
    onClose,
  } = props
  const hasMultiple = total > 1
  const revealLabel = revealInFolderLabel()
  return (
    <div className={styles.toolbar}>
      <span className={styles.titleGroup}>
        <span className={styles.name} title={current.name}>
          {current.name}
        </span>
        {current.meta && <span className={styles.meta}>{current.meta}</span>}
        {hasMultiple && (
          <span className={styles.meta}>
            {String(safeIndex + 1)} / {String(total)}
          </span>
        )}
        {feedback && (
          <span className={styles.feedback} role="status">
            <Check size={12} aria-hidden="true" />
            {feedback}
          </span>
        )}
      </span>
      <span className={styles.toolbarActions}>
        {onSendToComposer && (
          <button
            type="button"
            className={styles.actionBtn}
            aria-label="引用到输入框"
            title="引用到输入框"
            onClick={onSendToComposer}
          >
            <MessageSquarePlus size={14} aria-hidden="true" />
            <span>引用</span>
          </button>
        )}
        {onSaveAs && (
          <button
            type="button"
            className={styles.iconBtn}
            aria-label="另存为图片"
            title="另存为…"
            onClick={onSaveAs}
          >
            <Download size={15} aria-hidden="true" />
          </button>
        )}
        {onReveal && (
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={revealLabel}
            title={revealLabel}
            onClick={onReveal}
          >
            <FolderOpen size={15} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className={styles.iconBtn}
          aria-label={zoomed ? '适应窗口' : '查看原始尺寸'}
          title={zoomed ? '适应窗口' : '查看原始尺寸'}
          onClick={onToggleZoom}
        >
          {zoomed ? (
            <ZoomOut size={15} aria-hidden="true" />
          ) : (
            <ZoomIn size={15} aria-hidden="true" />
          )}
        </button>
        <button
          ref={closeBtnRef}
          type="button"
          className={styles.iconBtn}
          aria-label="关闭图片预览"
          title="关闭（Esc）"
          onClick={onClose}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </span>
    </div>
  )
}

function useLightboxKeyboard(input: {
  readonly open: boolean
  readonly dialogRef: { readonly current: HTMLDivElement | null }
  readonly closeBtnRef: { readonly current: HTMLButtonElement | null }
  readonly onCloseRef: { readonly current: () => void }
  readonly step: (delta: number) => void
}): void {
  const { open, dialogRef, closeBtnRef, onCloseRef, step } = input
  const previousFocusRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!open) return
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeBtnRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault()
        step(-1)
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        step(1)
      } else if (event.key === 'Tab') {
        trapDialogTabFocus(dialogRef.current, event)
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      if (previousFocusRef.current?.isConnected) previousFocusRef.current.focus()
      previousFocusRef.current = null
    }
  }, [closeBtnRef, dialogRef, onCloseRef, open, step])
}

/** 渲染顶层图片预览灯箱；`index` 为 `null` 或越界时不挂载任何节点。 */
export function ImagePreviewLightbox({
  items,
  index,
  onClose,
  onSendToComposer,
}: ImagePreviewLightboxProps) {
  const [trackedPropIndex, setTrackedPropIndex] = useState<number | null>(index)
  const [activeIndex, setActiveIndex] = useState(() =>
    index === null ? 0 : clampIndex(index, items.length),
  )
  const [zoomed, setZoomed] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const itemCountRef = useRef(items.length)
  itemCountRef.current = items.length
  const open = index !== null && items.length > 0

  if (index !== trackedPropIndex) {
    setTrackedPropIndex(index)
    if (index !== null && items.length > 0) {
      setActiveIndex(clampIndex(index, items.length))
      setZoomed(false)
      setFeedback(null)
    }
  }

  const step = useCallback((delta: number) => {
    const count = itemCountRef.current
    if (count <= 1) return
    setZoomed(false)
    setFeedback(null)
    setActiveIndex(current => (clampIndex(current, count) + delta + count) % count)
  }, [])

  useLightboxKeyboard({ open, dialogRef, closeBtnRef, onCloseRef, step })

  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(null), 2_200)
    return () => window.clearTimeout(timer)
  }, [feedback])

  if (!open) return null
  const safeIndex = clampIndex(activeIndex, items.length)
  const current = items[safeIndex]
  if (current === undefined) return null
  const hasMultiple = items.length > 1
  const attachment = extractImageAttachmentFromPreview(current)
  const attachmentsApi = getDesktopBridge().attachments
  const canSaveAs = attachment !== null && typeof attachmentsApi?.saveChatImageAs === 'function'
  const canReveal =
    (current.localPath !== undefined || current.acpAttachment !== undefined) &&
    typeof attachmentsApi?.revealChatAssetInFolder === 'function'

  const handleSaveAs = canSaveAs
    ? () => {
        void attachmentsApi
          ?.saveChatImageAs?.({
            name: attachment.name,
            mediaType: attachment.mediaType,
            base64: attachment.base64,
          })
          .then(result => {
            if (result?.status === 'saved') setFeedback('已保存')
          })
          .catch(() => setFeedback('保存失败'))
      }
    : undefined

  const handleReveal = canReveal
    ? () => {
        void attachmentsApi
          ?.revealChatAssetInFolder?.({
            ...(current.localPath ? { filePath: current.localPath } : {}),
            ...(current.acpAttachment ? { acpAttachment: current.acpAttachment } : {}),
          })
          .catch(() => setFeedback('定位失败'))
      }
    : undefined

  const handleSendToComposer =
    onSendToComposer && attachment
      ? () => {
          onSendToComposer(attachment)
          onCloseRef.current()
        }
      : undefined

  return createPortal(
    <div
      ref={dialogRef}
      className={styles.backdrop}
      role="dialog"
      aria-modal="true"
      aria-label={`图片预览：${current.name}`}
      data-image-preview-lightbox="true"
      onClick={event => {
        if (event.target === event.currentTarget) onCloseRef.current()
      }}
    >
      <LightboxToolbar
        current={current}
        safeIndex={safeIndex}
        total={items.length}
        zoomed={zoomed}
        feedback={feedback}
        closeBtnRef={closeBtnRef}
        onSaveAs={handleSaveAs}
        onReveal={handleReveal}
        onSendToComposer={handleSendToComposer}
        onToggleZoom={() => setZoomed(value => !value)}
        onClose={() => onCloseRef.current()}
      />
      {hasMultiple && (
        <button
          type="button"
          className={`${styles.navBtn} ${styles.navPrev}`}
          aria-label="上一张图片"
          title="上一张（←）"
          onClick={() => step(-1)}
        >
          <ChevronLeft size={20} aria-hidden="true" />
        </button>
      )}
      <div
        className={styles.stage}
        onClick={event => {
          if (event.target === event.currentTarget) onCloseRef.current()
        }}
      >
        <img
          src={current.src}
          alt={current.name}
          className={zoomed ? `${styles.image} ${styles.imageZoomed}` : styles.image}
          onClick={() => setZoomed(value => !value)}
        />
      </div>
      {hasMultiple && (
        <button
          type="button"
          className={`${styles.navBtn} ${styles.navNext}`}
          aria-label="下一张图片"
          title="下一张（→）"
          onClick={() => step(1)}
        >
          <ChevronRight size={20} aria-hidden="true" />
        </button>
      )}
    </div>,
    document.body,
  )
}
