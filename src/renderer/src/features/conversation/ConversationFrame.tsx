/**
 * 对话内容框架：负责正文双侧宽度拖动、底栏输入区留白同步，以及对话顶部的单层平滑渐隐遮罩。
 * 运行在 renderer；持有 ResizeObserver 与 MutationObserver，在组件卸载时断开清理。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { CONVERSATION_WIDTH_RANGE, clampConversationWidth } from '../../domain/panel-layout.ts'
import styles from './ConversationView.module.css'
import { OverlayScrollbar } from './OverlayScrollbar.tsx'

function useComposerDock(frame: RefObject<HTMLDivElement | null>, overlayComposer: boolean) {
  useLayoutEffect(() => {
    const element = frame.current
    if (!overlayComposer || !element || typeof ResizeObserver === 'undefined') return
    let dock: HTMLElement | null = null
    const update = () => {
      if (dock === null) return
      const style = getComputedStyle(dock)
      element.style.setProperty(
        '--conversation-dock-space',
        `${dock.getBoundingClientRect().height + parseFloat(style.marginBottom || '0') + 24}px`,
      )
    }
    const observer = new ResizeObserver(update)
    const bindDock = () => {
      const current = element.querySelector<HTMLElement>(':scope > .composer-dock')
      if (current === dock) return
      observer.disconnect()
      dock = current
      if (dock !== null) {
        observer.observe(dock)
        update()
      } else element.style.removeProperty('--conversation-dock-space')
    }
    const childObserver = new MutationObserver(bindDock)
    childObserver.observe(element, { childList: true })
    bindDock()
    return () => {
      childObserver.disconnect()
      observer.disconnect()
      element.style.removeProperty('--conversation-dock-space')
    }
  }, [frame, overlayComposer])
}

function useDebouncedAvailableWidth(frame: RefObject<HTMLDivElement | null>): {
  available: number
  liveAvailable: () => number
} {
  const [available, setAvailable] = useState(0)
  const availableRef = useRef(0)
  useEffect(() => {
    if (frame.current === null || typeof ResizeObserver === 'undefined') return
    let timer = 0
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      const next = Math.round(entry.contentRect.width)
      const isInitial = availableRef.current === 0 && next > 0
      availableRef.current = next
      if (isInitial) {
        setAvailable(next)
        return
      }
      // 侧栏过渡期仅刷新 ref 供拖动手柄即时读取，待尺寸稳定后再同步 ARIA 属性，避免逐帧重渲染整条对话。
      if (timer !== 0) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = 0
        setAvailable(availableRef.current)
      }, 140)
    })
    observer.observe(frame.current)
    return () => {
      if (timer !== 0) window.clearTimeout(timer)
      observer.disconnect()
    }
  }, [frame])
  return {
    available,
    liveAvailable: () => availableRef.current || frame.current?.clientWidth || available,
  }
}

const WHEEL_DELTA_LINE = 1
const WHEEL_DELTA_PAGE = 2

function normalizeWheelDelta(delta: number, deltaMode: number, pageSize: number): number {
  if (deltaMode === WHEEL_DELTA_LINE) return delta * 16
  if (deltaMode === WHEEL_DELTA_PAGE) return delta * pageSize
  return delta
}

function forwardHandleWheel(
  frame: HTMLDivElement | null,
  event: ReactWheelEvent<HTMLDivElement>,
): void {
  const scrollView = frame?.querySelector<HTMLElement>('.workspace-view') ?? null
  if (scrollView === null) return
  const deltaY = normalizeWheelDelta(event.deltaY, event.deltaMode, scrollView.clientHeight)
  if (deltaY !== 0 && scrollView.scrollHeight > scrollView.clientHeight) {
    scrollView.scrollTop += deltaY
  }
  const deltaX = normalizeWheelDelta(event.deltaX, event.deltaMode, scrollView.clientWidth)
  if (deltaX !== 0 && scrollView.scrollWidth > scrollView.clientWidth) {
    scrollView.scrollLeft += deltaX
  }
}

function computeConversationBounds(available: number, width: number | null) {
  const maximum = Math.min(CONVERSATION_WIDTH_RANGE.maximum, Math.max(640, available - 176))
  const effective = Math.min(
    width ?? Math.max(680, Math.min(available * 0.64, 920)),
    maximum,
    Math.max(0, available - 88),
  )
  return { maximum, effective }
}

/** 对话与空会话主区布局容器，支持自适应/手动调宽及悬浮输入区与顶部渐进模糊。 */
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
  const frame = useRef<HTMLDivElement>(null)
  const [draft, setDraft] = useState<number | null>(null)
  const drag = useRef<{
    pointer: number
    x: number
    width: number
    direction: number
    value: number
  } | null>(null)
  const { available, liveAvailable } = useDebouncedAvailableWidth(frame)
  useComposerDock(frame, overlayComposer)
  const { maximum, effective } = computeConversationBounds(available, width)
  const constrained = (value: number) => {
    const liveMaximum = computeConversationBounds(liveAvailable(), width).maximum
    return Math.min(liveMaximum, clampConversationWidth(value) ?? 800)
  }
  const preferred = draft ?? width
  return (
    <div
      ref={frame}
      className={styles.frame}
      data-conversation-frame="true"
      data-resizing-content={draft !== null}
      data-composer-overlay={overlayComposer || undefined}
      style={
        preferred === null
          ? undefined
          : ({ '--conversation-preferred-width': `${String(preferred)}px` } as CSSProperties)
      }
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
              forwardHandleWheel(frame.current, event)
            }}
          />
        </>
      )}
      {overlayComposer && <OverlayScrollbar frameRef={frame} />}
      {onWidthChange &&
        (['left', 'right'] as const).map(side => (
          <div
            className={`${styles.widthHandle} ${styles[`${side}Handle`]}`}
            key={side}
            role="separator"
            tabIndex={0}
            aria-label={`调整对话内容宽度（${side === 'left' ? '左' : '右'}侧）`}
            aria-orientation="vertical"
            aria-valuemin={Math.min(640, effective)}
            aria-valuemax={maximum}
            aria-valuenow={Math.round(draft ?? effective)}
            aria-description="拖动调整正文宽度；双击或 Home 恢复自适应，方向键微调"
            onDoubleClick={() => {
              setDraft(null)
              onWidthChange(null)
            }}
            onPointerDown={event => {
              if (event.button !== 0) return
              event.preventDefault()
              event.currentTarget.focus()
              event.currentTarget.setPointerCapture(event.pointerId)
              const currentEffective = computeConversationBounds(liveAvailable(), width).effective
              drag.current = {
                pointer: event.pointerId,
                x: event.clientX,
                width: currentEffective,
                direction: side === 'left' ? -1 : 1,
                value: currentEffective,
              }
              setDraft(currentEffective)
            }}
            onPointerMove={event => {
              const start = drag.current
              if (start === null || start.pointer !== event.pointerId) return
              start.value = constrained(
                start.width + (event.clientX - start.x) * start.direction * 2,
              )
              setDraft(start.value)
            }}
            onPointerUp={event => {
              if (drag.current?.pointer !== event.pointerId) return
              const value = drag.current.value
              drag.current = null
              onWidthChange(value)
              setDraft(null)
              event.currentTarget.releasePointerCapture(event.pointerId)
              event.currentTarget.blur()
            }}
            onLostPointerCapture={() => {
              drag.current = null
              setDraft(null)
            }}
            onPointerCancel={() => {
              drag.current = null
              setDraft(null)
            }}
            onWheel={event => {
              if (drag.current === null) forwardHandleWheel(frame.current, event)
            }}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                if (drag.current && event.currentTarget.hasPointerCapture(drag.current.pointer)) {
                  event.currentTarget.releasePointerCapture(drag.current.pointer)
                }
                drag.current = null
                setDraft(null)
              } else if (event.key === 'Home') {
                event.preventDefault()
                onWidthChange(null)
              } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                event.preventDefault()
                const direction = (event.key === 'ArrowRight' ? 1 : -1) * (side === 'left' ? -1 : 1)
                const currentEffective = computeConversationBounds(liveAvailable(), width).effective
                onWidthChange(
                  constrained(currentEffective + direction * (event.shiftKey ? 80 : 20)),
                )
              }
            }}
          />
        ))}
    </div>
  )
}
