/**
 * 双栏分屏中央分隔条与合并分屏胶囊：
 * 位于两个分屏工作区浮岛之间的缝隙中，支持拖动调整左右比例、双击恢复等宽，
 * 并在缝隙中部提供合并分屏胶囊按钮（拖动胶囊调整比例，轻点胶囊合并分屏）。
 * 运行在 renderer；卸载或窗口失焦时自动清理 `data-workbench-resizing` 状态。
 */
import { Columns2 } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useRef,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from 'react'

/** 区分胶囊点击与拖拽调整分屏比例的最小水平位移阈值（像素）。 */
const POINTER_RESIZE_THRESHOLD = 3

/** 分屏中央分隔条所需的容器引用、比例约束与状态回调。 */
export interface WorkbenchSplitDividerProps {
  readonly surfaceRef: RefObject<HTMLDivElement | null>
  readonly ratio: number
  readonly minimumRatio: number
  readonly clampRatio: (value: number) => number
  readonly onRatioChange: (ratio: number) => void
  readonly onMergeSplit: () => void
  readonly onResizeStateChange?: (resizing: boolean) => void
}

/** 分屏模式下位于左右浮岛缝隙中的分隔拖动条与合并分屏胶囊。 */
export function WorkbenchSplitDivider({
  surfaceRef,
  ratio,
  minimumRatio,
  clampRatio,
  onRatioChange,
  onMergeSplit,
  onResizeStateChange,
}: WorkbenchSplitDividerProps) {
  const resizeStartRatioRef = useRef<number | null>(null)
  const resizeStartClientXRef = useRef<number | null>(null)
  const resizedDuringGestureRef = useRef(false)
  const resizeStartedOnCapsuleRef = useRef(false)
  const suppressNextMergeRef = useRef(false)

  const finishResize = useCallback(
    (cancelled: boolean, allowCapsuleMerge: boolean) => {
      if (resizeStartRatioRef.current === null) return
      const initialRatio = resizeStartRatioRef.current
      const startedOnCapsule = resizeStartedOnCapsuleRef.current
      const resized = resizedDuringGestureRef.current
      resizeStartRatioRef.current = null
      resizeStartClientXRef.current = null
      resizedDuringGestureRef.current = false
      resizeStartedOnCapsuleRef.current = false
      delete document.body.dataset.workbenchResizing
      if (cancelled && resized) onRatioChange(initialRatio)
      onResizeStateChange?.(false)
      if (startedOnCapsule) {
        suppressNextMergeRef.current = true
        if (!resized && !cancelled && allowCapsuleMerge) onMergeSplit()
        queueMicrotask(() => {
          suppressNextMergeRef.current = false
        })
      }
    },
    [onMergeSplit, onRatioChange, onResizeStateChange],
  )

  useEffect(() => {
    const cancel = () => {
      finishResize(true, false)
    }
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('blur', cancel)
      delete document.body.dataset.workbenchResizing
      onResizeStateChange?.(false)
    }
  }, [finishResize, onResizeStateChange])

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const startedOnCapsule =
      event.target instanceof Element &&
      event.target.closest('.workbench-divider__capsule') !== null
    resizeStartRatioRef.current = ratio
    resizeStartClientXRef.current = event.clientX
    resizedDuringGestureRef.current = false
    resizeStartedOnCapsuleRef.current = startedOnCapsule
    suppressNextMergeRef.current = false
    event.preventDefault()
    if (!startedOnCapsule) event.currentTarget.focus()
    event.currentTarget.setPointerCapture(event.pointerId)
    if (!startedOnCapsule) {
      document.body.dataset.workbenchResizing = 'true'
      onResizeStateChange?.(true)
    }
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (resizeStartRatioRef.current === null || resizeStartClientXRef.current === null) return
    const delta = event.clientX - resizeStartClientXRef.current
    if (!resizedDuringGestureRef.current && Math.abs(delta) < POINTER_RESIZE_THRESHOLD) return
    if (!resizedDuringGestureRef.current) {
      resizedDuringGestureRef.current = true
      document.body.dataset.workbenchResizing = 'true'
      onResizeStateChange?.(true)
    }
    const bounds = surfaceRef.current?.getBoundingClientRect()
    if (!bounds || bounds.width <= 0) return
    onRatioChange(clampRatio((event.clientX - bounds.left) / bounds.width))
  }

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const cancelled = event.type === 'pointercancel'
    const allowMerge = event.type === 'pointerup'
    finishResize(cancelled, allowMerge)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      finishResize(true, false)
      return
    }
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    if (event.key === 'Home') onRatioChange(minimumRatio)
    else if (event.key === 'End') onRatioChange(1 - minimumRatio)
    else onRatioChange(clampRatio(ratio + (event.key === 'ArrowLeft' ? -0.02 : 0.02)))
  }

  return (
    <div
      role="separator"
      aria-label="调整分屏比例"
      aria-orientation="vertical"
      tabIndex={0}
      aria-valuemin={Math.round(minimumRatio * 100)}
      aria-valuemax={Math.round((1 - minimumRatio) * 100)}
      aria-valuenow={Math.round(ratio * 100)}
      className="workbench-divider"
      onDoubleClick={event => {
        if ((event.target as HTMLElement).closest('button') === null) onRatioChange(0.5)
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onLostPointerCapture={onPointerEnd}
      onKeyDown={onKeyDown}
    >
      <button
        type="button"
        className="panel-divider__capsule workbench-divider__capsule"
        aria-label="合并分屏"
        title="合并分屏；拖动分隔线或胶囊调整比例，双击分隔线恢复等宽"
        onClick={event => {
          if (suppressNextMergeRef.current) {
            suppressNextMergeRef.current = false
            event.preventDefault()
            return
          }
          onMergeSplit()
        }}
      >
        <Columns2 size={14} aria-hidden="true" />
      </button>
    </div>
  )
}
