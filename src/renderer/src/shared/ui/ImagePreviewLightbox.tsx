/**
 * 通用图片灯箱预览弹层：通过 Portal 在视口顶层居中呈现高清图片，
 * 支持适应窗口/原始尺寸切换、多图左右导航、Tab 焦点围栏、点击遮罩与 Escape 关闭并恢复触发焦点。
 * 运行在 renderer；打开期间注册全局键盘监听并在关闭或卸载时彻底移除。
 */
import { ChevronLeft, ChevronRight, X, ZoomIn, ZoomOut } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import styles from './ImagePreviewLightbox.module.css'

/** 单张待预览图片的展示信息。 */
export interface ImagePreviewItem {
  readonly src: string
  readonly name: string
  readonly meta?: string | undefined
}

/** 图片灯箱预览弹层属性。 */
export interface ImagePreviewLightboxProps {
  readonly items: readonly ImagePreviewItem[]
  readonly index: number | null
  readonly onClose: () => void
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
  readonly closeBtnRef: { readonly current: HTMLButtonElement | null }
  readonly onToggleZoom: () => void
  readonly onClose: () => void
}) {
  const { current, safeIndex, total, zoomed, closeBtnRef, onToggleZoom, onClose } = props
  const hasMultiple = total > 1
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
      </span>
      <span className={styles.toolbarActions}>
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

/** 渲染顶层图片预览灯箱；`index` 为 `null` 或越界时不挂载任何节点。 */
export function ImagePreviewLightbox({ items, index, onClose }: ImagePreviewLightboxProps) {
  const [trackedPropIndex, setTrackedPropIndex] = useState<number | null>(index)
  const [activeIndex, setActiveIndex] = useState(() =>
    index === null ? 0 : clampIndex(index, items.length),
  )
  const [zoomed, setZoomed] = useState(false)
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const itemCountRef = useRef(items.length)
  itemCountRef.current = items.length
  const open = index !== null && items.length > 0

  // 渲染期同步外部传入的起始索引，避免打开 index > 0 时首帧闪出上一张或第 0 张图。
  if (index !== trackedPropIndex) {
    setTrackedPropIndex(index)
    if (index !== null && items.length > 0) {
      setActiveIndex(clampIndex(index, items.length))
      setZoomed(false)
    }
  }

  const step = useCallback((delta: number) => {
    const count = itemCountRef.current
    if (count <= 1) return
    setZoomed(false)
    setActiveIndex(current => {
      const clamped = clampIndex(current, count)
      return (clamped + delta + count) % count
    })
  }, [])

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
      if (previousFocusRef.current?.isConnected) {
        previousFocusRef.current.focus()
      }
      previousFocusRef.current = null
    }
  }, [open, step])

  if (!open) return null
  const safeIndex = clampIndex(activeIndex, items.length)
  const current = items[safeIndex]
  if (current === undefined) return null
  const hasMultiple = items.length > 1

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
        closeBtnRef={closeBtnRef}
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
