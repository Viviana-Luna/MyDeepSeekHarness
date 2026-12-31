/**
 * 锚点信息面板组件：按触发元素定位并自动避让视口边缘，支持可选液态收回动画与内容快照保留，
 * 并在点击外部或按下 Escape 时关闭，同时避让嵌套的 Ant Design Select 下拉层。
 * 运行在 renderer；持有 ResizeObserver、全局指针/键盘监听、动画帧以及液态形变句柄，在关闭或卸载时清理。
 */
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'

import { usePopupMorph } from './usePopupMorph.ts'

const VIEWPORT_MARGIN_PX = 8
const ANCHOR_GAP_PX = 7
const AUTO_TOP_PREFER_PX = 160
/** 面板超出可用高度时允许压缩的最小滚动高度，避免低矮窗口中被压成零高。 */
const MIN_USABLE_HEIGHT_PX = 120

const HIDDEN_PANEL_STYLE: CSSProperties = {
  position: 'fixed',
  visibility: 'hidden',
}

/** `AnchoredPanel` 锚点信息面板属性定义。 */
export interface AnchoredPanelProps {
  readonly open: boolean
  readonly anchor: HTMLElement | null
  readonly align?: 'start' | 'end'
  readonly side?: 'top' | 'bottom' | 'auto'
  readonly motion?: 'fold' | 'morph' | undefined
  readonly focusOnOpen?: boolean | undefined
  readonly onExited?: (() => void) | undefined
  readonly className?: string | undefined
  readonly label: string
  readonly onDismiss: () => void
  readonly children: ReactNode
}

interface RetainedPanelContent {
  readonly anchor: HTMLElement
  readonly label: string
  readonly children: ReactNode
}

interface PanelLayoutOptions {
  readonly open: boolean
  readonly present: boolean
  readonly activeAnchor: HTMLElement | null
  readonly panelRef: RefObject<HTMLDivElement | null>
  readonly align: 'start' | 'end'
  readonly side: 'top' | 'bottom' | 'auto'
  readonly focusOnOpen: boolean
  readonly onDismiss: () => void
}

function resolvePanelVerticalSide(
  requestedSide: 'top' | 'bottom' | 'auto',
  spaceAbove: number,
  spaceBelow: number,
): 'top' | 'bottom' {
  if (requestedSide !== 'auto') return requestedSide
  if (spaceAbove >= AUTO_TOP_PREFER_PX || spaceAbove >= spaceBelow) return 'top'
  return 'bottom'
}

function resolvePanelMotionState(
  isMorph: boolean,
  open: boolean,
  visibility: CSSProperties['visibility'],
): 'open' | 'closing' | undefined {
  if (!isMorph) return undefined
  if (open && visibility === 'visible') return 'open'
  return 'closing'
}

function computePanelStyle(
  anchorRect: DOMRect,
  panelRect: DOMRect,
  placement: { readonly align: 'start' | 'end'; readonly side: 'top' | 'bottom' | 'auto' },
): CSSProperties {
  const spaceAbove = anchorRect.top - ANCHOR_GAP_PX - VIEWPORT_MARGIN_PX
  const spaceBelow = window.innerHeight - anchorRect.bottom - ANCHOR_GAP_PX - VIEWPORT_MARGIN_PX
  const resolvedSide = resolvePanelVerticalSide(placement.side, spaceAbove, spaceBelow)
  const availableHeight = resolvedSide === 'top' ? spaceAbove : spaceBelow
  const maxHeight = Math.max(MIN_USABLE_HEIGHT_PX, availableHeight)
  const renderedHeight = Math.min(panelRect.height, maxHeight)

  const rawLeft = placement.align === 'start' ? anchorRect.left : anchorRect.right - panelRect.width
  const maxLeft = Math.max(
    VIEWPORT_MARGIN_PX,
    window.innerWidth - panelRect.width - VIEWPORT_MARGIN_PX,
  )
  const left = Math.min(Math.max(VIEWPORT_MARGIN_PX, rawLeft), maxLeft)
  const top =
    resolvedSide === 'top'
      ? Math.max(VIEWPORT_MARGIN_PX, anchorRect.top - ANCHOR_GAP_PX - renderedHeight)
      : Math.min(
          window.innerHeight - VIEWPORT_MARGIN_PX - renderedHeight,
          anchorRect.bottom + ANCHOR_GAP_PX,
        )

  return { position: 'fixed', left, top, maxHeight, visibility: 'visible' }
}

function samePanelStyle(prev: CSSProperties, next: CSSProperties): boolean {
  return (
    prev.visibility === next.visibility &&
    prev.left === next.left &&
    prev.top === next.top &&
    prev.maxHeight === next.maxHeight
  )
}

function useAnchoredPanelLayout(options: PanelLayoutOptions): {
  readonly style: CSSProperties
  readonly ready: boolean
} {
  const { open, present, activeAnchor, panelRef, align, side, focusOnOpen, onDismiss } = options
  const [style, setStyle] = useState<CSSProperties>(HIDDEN_PANEL_STYLE)
  const [positionedForOpen, setPositionedForOpen] = useState(false)
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss

  useLayoutEffect(() => {
    if (!present || activeAnchor === null) {
      setStyle(prev => (prev.visibility === 'hidden' ? prev : HIDDEN_PANEL_STYLE))
      setPositionedForOpen(false)
      return
    }
    if (!open) {
      setPositionedForOpen(false)
      return
    }
    const panel = panelRef.current
    if (panel === null) return

    const syncBounds = () => {
      if (!activeAnchor.isConnected) {
        dismissRef.current()
        return
      }
      const next = computePanelStyle(
        activeAnchor.getBoundingClientRect(),
        panel.getBoundingClientRect(),
        { align, side },
      )
      setStyle(prev => (samePanelStyle(prev, next) ? prev : next))
      setPositionedForOpen(true)
    }
    const onPointerDownOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return
      if (panel.contains(event.target) || activeAnchor.contains(event.target)) return
      // 面板内嵌的 Ant Design Select 会把下拉菜单 Portal 到 body，点选其选项时不应关闭面板。
      if (
        event.target instanceof Element &&
        event.target.closest('.ant-select-dropdown') !== null
      ) {
        return
      }
      dismissRef.current()
    }
    const onEscapeKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (
        document.querySelector('.ant-select-dropdown:not(.ant-select-dropdown-hidden)') !== null
      ) {
        return
      }
      event.preventDefault()
      dismissRef.current()
      if (focusOnOpen) activeAnchor.focus()
    }

    syncBounds()
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(syncBounds) : undefined
    observer?.observe(activeAnchor)
    observer?.observe(panel)
    window.addEventListener('resize', syncBounds)
    window.addEventListener('scroll', syncBounds, true)
    document.addEventListener('pointerdown', onPointerDownOutside)
    document.addEventListener('keydown', onEscapeKey)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', syncBounds)
      window.removeEventListener('scroll', syncBounds, true)
      document.removeEventListener('pointerdown', onPointerDownOutside)
      document.removeEventListener('keydown', onEscapeKey)
    }
  }, [activeAnchor, align, focusOnOpen, open, panelRef, present, side])

  useLayoutEffect(() => {
    if (!open || !focusOnOpen || style.visibility !== 'visible') return
    const panel = panelRef.current
    if (panel === null) return
    const frameId = requestAnimationFrame(() => panel.focus())
    return () => cancelAnimationFrame(frameId)
  }, [focusOnOpen, open, panelRef, style.visibility])

  return {
    style,
    ready: open && positionedForOpen && style.visibility === 'visible',
  }
}

/**
 * 渲染绑定在触发元素旁的非菜单语义信息面板，默认不抢占输入框焦点，
 * 开启 `motion="morph"` 时在收回动画期间保留内容快照直至彻底收口后卸载。
 */
export function AnchoredPanel({
  open,
  anchor,
  align = 'start',
  side = 'auto',
  motion = 'fold',
  focusOnOpen = false,
  onExited,
  className,
  label,
  onDismiss,
  children,
}: AnchoredPanelProps) {
  const isMorph = motion === 'morph'
  const [morphMounted, setMorphMounted] = useState(false)
  const present = isMorph ? open || morphMounted : open

  const retainedRef = useRef<RetainedPanelContent | null>(null)
  if (open && anchor !== null) {
    retainedRef.current = { anchor, label, children }
  }
  const activeAnchor = open ? anchor : (retainedRef.current?.anchor ?? anchor)
  const activeLabel = open ? label : (retainedRef.current?.label ?? label)
  const activeChildren = open ? children : (retainedRef.current?.children ?? children)

  const panelRef = useRef<HTMLDivElement>(null)
  const surfaceRef = useRef<SVGSVGElement>(null)
  const pathRef = useRef<SVGPathElement>(null)
  const anchorRef = useRef<HTMLElement | null>(null)
  anchorRef.current = activeAnchor

  const handleDismissComplete = useCallback(() => {
    setMorphMounted(false)
    retainedRef.current = null
    onExited?.()
  }, [onExited])

  useLayoutEffect(() => {
    if (!isMorph) {
      setMorphMounted(false)
      return
    }
    if (open && anchor !== null) setMorphMounted(true)
  }, [anchor, isMorph, open])

  const { style, ready } = useAnchoredPanelLayout({
    open,
    present,
    activeAnchor,
    panelRef,
    align,
    side,
    focusOnOpen,
    onDismiss,
  })

  usePopupMorph({
    enabled: isMorph,
    open,
    ready,
    anchorRef,
    menuRef: panelRef,
    surfaceRef,
    pathRef,
    onDismissComplete: handleDismissComplete,
  })

  if (!present || activeAnchor === null) return null

  const portalHost = activeAnchor.closest('dialog') ?? document.body
  return createPortal(
    <>
      {isMorph && (
        <svg ref={surfaceRef} className="anchored-menu-morph-svg" aria-hidden="true">
          <path ref={pathRef} />
        </svg>
      )}
      <div
        ref={panelRef}
        className={className ?? ''}
        style={style}
        role={open ? 'dialog' : undefined}
        aria-label={open ? activeLabel : undefined}
        tabIndex={focusOnOpen && open ? -1 : undefined}
        inert={!open || undefined}
        data-anchored-panel={open ? 'true' : undefined}
        data-menu-motion={resolvePanelMotionState(isMorph, open, style.visibility)}
        data-menu-motion-mode={isMorph ? 'morph' : undefined}
      >
        {activeChildren}
      </div>
    </>,
    portalHost,
  )
}
