/**
 * 对话内容浮层滚动条：位于顶部与底部渐进模糊层之上，避免滚动条被光学模糊遮盖或裁淡；
 * 悬停与按下拖动时平滑变宽并直接按比例同步 `.workspace-view` 的滚动位置，卸载或失焦时自动释放监听与指针捕获。
 */
import { useEffect, useRef, type PointerEvent, type RefObject, type WheelEvent } from 'react'
import styles from './ConversationView.module.css'

const MIN_THUMB_HEIGHT = 32
const WHEEL_DELTA_LINE = 1
const WHEEL_DELTA_PAGE = 2

interface DragState {
  readonly pointerId: number
  readonly startY: number
  readonly startScrollTop: number
  readonly maxScroll: number
  readonly thumbTravel: number
}

interface ThumbMetrics {
  readonly visible: boolean
  readonly thumbHeight: number
  readonly thumbTop: number
  readonly maxScroll: number
  readonly thumbTravel: number
}

function normalizeWheelDelta(delta: number, deltaMode: number, pageSize: number): number {
  if (deltaMode === WHEEL_DELTA_LINE) return delta * 16
  if (deltaMode === WHEEL_DELTA_PAGE) return delta * pageSize
  return delta
}

function computeThumbMetrics(scrollport: HTMLElement, trackHeight: number): ThumbMetrics {
  const maxScroll = scrollport.scrollHeight - scrollport.clientHeight
  if (trackHeight <= 0 || maxScroll <= 1 || scrollport.clientHeight <= 0) {
    return { visible: false, thumbHeight: 0, thumbTop: 0, maxScroll: 0, thumbTravel: 0 }
  }
  const ratio = scrollport.clientHeight / scrollport.scrollHeight
  const thumbHeight = Math.min(
    trackHeight,
    Math.max(MIN_THUMB_HEIGHT, Math.round(trackHeight * ratio)),
  )
  const thumbTravel = Math.max(0, trackHeight - thumbHeight)
  const progress = Math.min(1, Math.max(0, scrollport.scrollTop / maxScroll))
  return {
    visible: true,
    thumbHeight,
    thumbTop: thumbTravel * progress,
    maxScroll,
    thumbTravel,
  }
}

function applyThumbGeometry(
  track: HTMLDivElement | null,
  thumb: HTMLDivElement | null,
  scrollport: HTMLElement | null,
): void {
  if (track === null || thumb === null || scrollport === null) {
    if (track !== null) track.dataset.visible = 'false'
    return
  }
  const metrics = computeThumbMetrics(scrollport, track.clientHeight)
  track.dataset.visible = metrics.visible ? 'true' : 'false'
  if (!metrics.visible) return
  thumb.style.height = `${String(metrics.thumbHeight)}px`
  thumb.style.transform = `translate3d(0, ${String(metrics.thumbTop)}px, 0)`
}

function releaseThumbDrag(
  track: HTMLDivElement | null,
  dragRef: RefObject<DragState | null>,
): void {
  const active = dragRef.current
  if (active === null) return
  dragRef.current = null
  if (track !== null) {
    delete track.dataset.dragging
    if (track.hasPointerCapture(active.pointerId)) {
      track.releasePointerCapture(active.pointerId)
    }
  }
}

function observeFrameScrollport(options: {
  readonly frame: HTMLDivElement
  readonly track: HTMLDivElement
  readonly thumb: HTMLDivElement
  readonly scrollportRef: RefObject<HTMLElement | null>
  readonly dragRef: RefObject<DragState | null>
}): () => void {
  const { frame, track, thumb, scrollportRef, dragRef } = options
  let boundPort: HTMLElement | null = null
  let boundContent: Element | null = null
  let observedWrappers = new Set<Element>()
  let rafId = 0

  const scheduleSync = () => {
    if (rafId !== 0) return
    rafId = requestAnimationFrame(() => {
      rafId = 0
      applyThumbGeometry(track, thumb, scrollportRef.current)
    })
  }
  const onBlur = () => {
    releaseThumbDrag(track, dragRef)
  }
  const resizeObserver =
    typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleSync)
  resizeObserver?.observe(track)

  const syncWrapperObservation = (observer: MutationObserver) => {
    // 仅监听 frame 及其直接壳层子节点的 childList，绝不对整棵对话列表挂 subtree: true，避免虚拟滚动时高频触发。
    const nextWrappers = new Set<Element>()
    for (const child of Array.from(frame.children)) {
      if (
        child !== track &&
        !child.classList.contains('workspace-view') &&
        !child.hasAttribute('data-top-progressive-blur') &&
        !child.hasAttribute('data-conversation-drag-strip') &&
        child.getAttribute('role') !== 'separator'
      ) {
        nextWrappers.add(child)
      }
    }
    let changed = nextWrappers.size !== observedWrappers.size
    if (!changed) {
      for (const node of nextWrappers) {
        if (!observedWrappers.has(node)) {
          changed = true
          break
        }
      }
    }
    if (!changed) return
    observedWrappers = nextWrappers
    observer.disconnect()
    observer.observe(frame, { childList: true })
    for (const wrapper of observedWrappers) {
      observer.observe(wrapper, { childList: true })
    }
  }

  const bindScrollport = () => {
    syncWrapperObservation(mutationObserver)
    const nextPort = frame.querySelector<HTMLElement>('.workspace-view')
    const nextContent = nextPort?.firstElementChild ?? null
    if (nextPort === boundPort && nextContent === boundContent) return
    if (boundPort !== null) {
      boundPort.removeEventListener('scroll', scheduleSync)
      resizeObserver?.unobserve(boundPort)
    }
    if (boundContent !== null) resizeObserver?.unobserve(boundContent)
    boundPort = nextPort
    boundContent = nextContent
    scrollportRef.current = nextPort
    if (boundPort !== null) {
      boundPort.addEventListener('scroll', scheduleSync, { passive: true })
      resizeObserver?.observe(boundPort)
    }
    if (boundContent !== null) resizeObserver?.observe(boundContent)
    scheduleSync()
  }

  const mutationObserver = new MutationObserver(bindScrollport)
  mutationObserver.observe(frame, { childList: true })
  window.addEventListener('blur', onBlur)
  bindScrollport()

  return () => {
    releaseThumbDrag(track, dragRef)
    if (rafId !== 0) cancelAnimationFrame(rafId)
    if (boundPort !== null) boundPort.removeEventListener('scroll', scheduleSync)
    mutationObserver.disconnect()
    resizeObserver?.disconnect()
    window.removeEventListener('blur', onBlur)
    scrollportRef.current = null
  }
}

/** 在对话框架右上至右下浮层绘制高优先级滚动条，支持悬停/拖拽变宽、滑块拖曳与轨道点击跳转。 */
export function OverlayScrollbar({
  frameRef,
}: {
  readonly frameRef: RefObject<HTMLDivElement | null>
}) {
  const trackRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLDivElement>(null)
  const scrollportRef = useRef<HTMLElement | null>(null)
  const dragRef = useRef<DragState | null>(null)

  useEffect(() => {
    const frame = frameRef.current
    const track = trackRef.current
    const thumb = thumbRef.current
    if (frame === null || track === null || thumb === null) return
    return observeFrameScrollport({ frame, track, thumb, scrollportRef, dragRef })
  }, [frameRef])

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const track = trackRef.current
    const thumb = thumbRef.current
    const scrollport = scrollportRef.current
    if (track === null || thumb === null || scrollport === null) return
    const trackRect = track.getBoundingClientRect()
    const metrics = computeThumbMetrics(scrollport, trackRect.height)
    if (!metrics.visible || metrics.thumbTravel <= 0) return

    event.preventDefault()
    const onThumb = event.target === thumb || thumb.contains(event.target as Node)
    if (!onThumb) {
      const clickOffset = event.clientY - trackRect.top - metrics.thumbHeight / 2
      const ratio = Math.min(1, Math.max(0, clickOffset / metrics.thumbTravel))
      scrollport.scrollTop = ratio * metrics.maxScroll
      applyThumbGeometry(track, thumb, scrollport)
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startScrollTop: scrollport.scrollTop,
      maxScroll: metrics.maxScroll,
      thumbTravel: metrics.thumbTravel,
    }
    track.dataset.dragging = 'true'
    track.setPointerCapture(event.pointerId)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = dragRef.current
    const scrollport = scrollportRef.current
    if (active === null || active.pointerId !== event.pointerId || scrollport === null) return
    const deltaY = event.clientY - active.startY
    const nextScrollTop = active.startScrollTop + (deltaY / active.thumbTravel) * active.maxScroll
    scrollport.scrollTop = Math.min(active.maxScroll, Math.max(0, nextScrollTop))
    applyThumbGeometry(trackRef.current, thumbRef.current, scrollport)
  }

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return
    releaseThumbDrag(trackRef.current, dragRef)
  }

  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    const scrollport = scrollportRef.current
    if (scrollport === null) return
    const deltaY = normalizeWheelDelta(event.deltaY, event.deltaMode, scrollport.clientHeight)
    if (deltaY !== 0) scrollport.scrollTop += deltaY
  }

  return (
    <div
      ref={trackRef}
      className={styles.overlayScrollbar}
      data-overlay-scrollbar="true"
      data-visible="false"
      aria-hidden="true"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onLostPointerCapture={onPointerEnd}
      onWheel={onWheel}
    >
      <div ref={thumbRef} className={styles.overlayScrollbarThumb} />
    </div>
  )
}
