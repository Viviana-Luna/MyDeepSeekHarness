/**
 * 对话内容框架容器：负责正文双侧宽度拖动、悬浮底栏输入区留白同步，
 * 以及对话顶缘的渐进模糊与窗口拖拽滚轮透传。
 * 运行在 renderer；持有 ResizeObserver、MutationObserver 与防抖定时器，卸载时释放。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { CONVERSATION_WIDTH_RANGE, clampConversationWidth } from '../../domain/panel-layout.ts'
import styles from './ConversationView.module.css'
import { OverlayScrollbar } from './OverlayScrollbar.tsx'

const DOCK_EXTRA_BREATHING_PX = 24
const WIDTH_DEBOUNCE_MS = 140
const WHEEL_LINE_PX = 16
const KEYBOARD_STEP_PX = 20
const KEYBOARD_FINE_SHIFT_STEP_PX = 80
const HANDLE_SIDES = ['left', 'right'] as const

type HandleSide = (typeof HANDLE_SIDES)[number]

interface DragSnapshot {
  readonly pointerId: number
  readonly originX: number
  readonly originWidth: number
  readonly direction: -1 | 1
  latestWidth: number
}

interface FrameBounds {
  readonly maximum: number
  readonly effective: number
}

function resolveWheelPixels(delta: number, deltaMode: number, pageExtent: number): number {
  if (deltaMode === 1) return delta * WHEEL_LINE_PX
  if (deltaMode === 2) return delta * pageExtent
  return delta
}

function forwardWheelToWorkspace(
  frame: HTMLDivElement | null,
  event: ReactWheelEvent<HTMLDivElement>,
): void {
  const viewport = frame?.querySelector<HTMLElement>('.workspace-view') ?? null
  if (viewport === null) return

  const deltaY = resolveWheelPixels(event.deltaY, event.deltaMode, viewport.clientHeight)
  if (deltaY !== 0 && viewport.scrollHeight > viewport.clientHeight) {
    viewport.scrollTop += deltaY
  }
  const deltaX = resolveWheelPixels(event.deltaX, event.deltaMode, viewport.clientWidth)
  if (deltaX !== 0 && viewport.scrollWidth > viewport.clientWidth) {
    viewport.scrollLeft += deltaX
  }
}

function computeFrameBounds(availableWidth: number, savedWidth: number | null): FrameBounds {
  const maximum = Math.min(CONVERSATION_WIDTH_RANGE.maximum, Math.max(640, availableWidth - 176))
  const adaptive = Math.max(680, Math.min(availableWidth * 0.64, 920))
  const effective = Math.min(savedWidth ?? adaptive, maximum, Math.max(0, availableWidth - 88))
  return { maximum, effective }
}

function useComposerDockSpacing(
  frameRef: RefObject<HTMLDivElement | null>,
  overlayComposer: boolean,
): void {
  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!overlayComposer || frame === null || typeof ResizeObserver === 'undefined') return

    let activeDock: HTMLElement | null = null
    const syncDockVariable = () => {
      if (activeDock === null) return
      const marginBottom = parseFloat(getComputedStyle(activeDock).marginBottom || '0')
      const totalSpace =
        activeDock.getBoundingClientRect().height + marginBottom + DOCK_EXTRA_BREATHING_PX
      frame.style.setProperty('--conversation-dock-space', `${String(totalSpace)}px`)
    }

    const sizeObserver = new ResizeObserver(syncDockVariable)
    const rebindDock = () => {
      const candidate = frame.querySelector<HTMLElement>(':scope > .composer-dock')
      if (candidate === activeDock) return
      sizeObserver.disconnect()
      activeDock = candidate
      if (activeDock !== null) {
        sizeObserver.observe(activeDock)
        syncDockVariable()
      } else {
        frame.style.removeProperty('--conversation-dock-space')
      }
    }

    const childrenObserver = new MutationObserver(rebindDock)
    childrenObserver.observe(frame, { childList: true })
    rebindDock()

    return () => {
      childrenObserver.disconnect()
      sizeObserver.disconnect()
      frame.style.removeProperty('--conversation-dock-space')
    }
  }, [frameRef, overlayComposer])
}

function useFrameAvailableWidth(frameRef: RefObject<HTMLDivElement | null>): {
  readonly available: number
  readonly readLiveAvailable: () => number
} {
  const [available, setAvailable] = useState(0)
  const liveRef = useRef(0)

  useEffect(() => {
    const frame = frameRef.current
    if (frame === null || typeof ResizeObserver === 'undefined') return

    let debounceTimer = 0
    const observer = new ResizeObserver(([entry]) => {
      if (entry === undefined) return
      const measured = Math.round(entry.contentRect.width)
      const isFirstMeasure = liveRef.current === 0 && measured > 0
      liveRef.current = measured
      if (isFirstMeasure) {
        setAvailable(measured)
        return
      }
      // 侧栏过渡动画期间先更新 ref 供手柄即时读取，尺寸稳定后再同步 ARIA 范围，避免逐帧重渲染对话。
      if (debounceTimer !== 0) window.clearTimeout(debounceTimer)
      debounceTimer = window.setTimeout(() => {
        debounceTimer = 0
        setAvailable(liveRef.current)
      }, WIDTH_DEBOUNCE_MS)
    })

    observer.observe(frame)
    return () => {
      if (debounceTimer !== 0) window.clearTimeout(debounceTimer)
      observer.disconnect()
    }
  }, [frameRef])

  return {
    available,
    readLiveAvailable: () => liveRef.current || frameRef.current?.clientWidth || available,
  }
}

interface WidthResizeHandleProps {
  readonly side: HandleSide
  readonly bounds: FrameBounds
  readonly draftWidth: number | null
  readonly savedWidth: number | null
  readonly dragRef: RefObject<DragSnapshot | null>
  readonly frameRef: RefObject<HTMLDivElement | null>
  readonly readLiveAvailable: () => number
  readonly onDraftChange: (value: number | null) => void
  readonly onWidthChange: (width: number | null) => void
}

function WidthResizeHandle({
  side,
  bounds,
  draftWidth,
  savedWidth,
  dragRef,
  frameRef,
  readLiveAvailable,
  onDraftChange,
  onWidthChange,
}: WidthResizeHandleProps) {
  const direction: -1 | 1 = side === 'left' ? -1 : 1
  const sideLabel = side === 'left' ? '左' : '右'
  const sideClass = side === 'left' ? styles.leftHandle : styles.rightHandle

  const clampAgainstLiveFrame = (candidate: number): number => {
    const liveMaximum = computeFrameBounds(readLiveAvailable(), savedWidth).maximum
    return Math.min(liveMaximum, clampConversationWidth(candidate) ?? 800)
  }

  const cancelActiveDrag = () => {
    dragRef.current = null
    onDraftChange(null)
  }

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.focus()
    event.currentTarget.setPointerCapture(event.pointerId)
    const currentEffective = computeFrameBounds(readLiveAvailable(), savedWidth).effective
    dragRef.current = {
      pointerId: event.pointerId,
      originX: event.clientX,
      originWidth: currentEffective,
      direction,
      latestWidth: currentEffective,
    }
    onDraftChange(currentEffective)
  }

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = dragRef.current
    if (active === null || active.pointerId !== event.pointerId) return
    const nextWidth = clampAgainstLiveFrame(
      active.originWidth + (event.clientX - active.originX) * active.direction * 2,
    )
    active.latestWidth = nextWidth
    onDraftChange(nextWidth)
  }

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const active = dragRef.current
    if (active === null || active.pointerId !== event.pointerId) return
    dragRef.current = null
    onWidthChange(active.latestWidth)
    onDraftChange(null)
    event.currentTarget.releasePointerCapture(event.pointerId)
    event.currentTarget.blur()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      const active = dragRef.current
      if (active !== null && event.currentTarget.hasPointerCapture(active.pointerId)) {
        event.currentTarget.releasePointerCapture(active.pointerId)
      }
      cancelActiveDrag()
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      onWidthChange(null)
      return
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const keySign = event.key === 'ArrowRight' ? 1 : -1
    const delta = event.shiftKey ? KEYBOARD_FINE_SHIFT_STEP_PX : KEYBOARD_STEP_PX
    const currentEffective = computeFrameBounds(readLiveAvailable(), savedWidth).effective
    onWidthChange(clampAgainstLiveFrame(currentEffective + keySign * direction * delta))
  }

  return (
    <div
      className={`${styles.widthHandle} ${sideClass}`}
      role="separator"
      tabIndex={0}
      aria-label={`调整对话内容宽度（${sideLabel}侧）`}
      aria-orientation="vertical"
      aria-valuemin={Math.min(640, bounds.effective)}
      aria-valuemax={bounds.maximum}
      aria-valuenow={Math.round(draftWidth ?? bounds.effective)}
      aria-description="拖动调整正文宽度；双击或 Home 恢复自适应，方向键微调"
      onDoubleClick={() => {
        onDraftChange(null)
        onWidthChange(null)
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onLostPointerCapture={cancelActiveDrag}
      onPointerCancel={cancelActiveDrag}
      onWheel={event => {
        if (dragRef.current === null) forwardWheelToWorkspace(frameRef.current, event)
      }}
      onKeyDown={handleKeyDown}
    />
  )
}

/** 对话与空会话主区布局容器，支持自适应与手动调宽、悬浮输入区留白及顶部渐进模糊。 */
export function ConversationFrame({
  width,
  onWidthChange,
  children,
  overlayComposer = false,
}: {
  width: number | null
  onWidthChange: ((width: number | null) => void) | undefined
  children: ReactNode
  overlayComposer?: boolean
}) {
  const frameRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<DragSnapshot | null>(null)
  const [draftWidth, setDraftWidth] = useState<number | null>(null)
  const { available, readLiveAvailable } = useFrameAvailableWidth(frameRef)

  useComposerDockSpacing(frameRef, overlayComposer)

  const bounds = computeFrameBounds(available, width)
  const preferredWidth = draftWidth ?? width
  const frameStyle: CSSProperties | undefined =
    preferredWidth === null
      ? undefined
      : ({ '--conversation-preferred-width': `${String(preferredWidth)}px` } as CSSProperties)

  return (
    <div
      ref={frameRef}
      className={styles.frame}
      data-conversation-frame="true"
      data-resizing-content={draftWidth !== null}
      data-composer-overlay={overlayComposer || undefined}
      style={frameStyle}
    >
      {children}
      {overlayComposer && (
        <>
          <div
            className={styles.topProgressiveBlur}
            data-top-progressive-blur="true"
            aria-hidden="true"
          />
          <div
            className={styles.topWindowDragStrip}
            data-conversation-drag-strip="true"
            aria-hidden="true"
            onWheel={event => {
              forwardWheelToWorkspace(frameRef.current, event)
            }}
          />
          <OverlayScrollbar frameRef={frameRef} />
        </>
      )}
      {onWidthChange !== undefined &&
        HANDLE_SIDES.map(side => (
          <WidthResizeHandle
            key={side}
            side={side}
            bounds={bounds}
            draftWidth={draftWidth}
            savedWidth={width}
            dragRef={dragRef}
            frameRef={frameRef}
            readLiveAvailable={readLiveAvailable}
            onDraftChange={setDraftWidth}
            onWidthChange={onWidthChange}
          />
        ))}
    </div>
  )
}
