/**
 * 侧栏弹性选择指示条控制器 Hook：监听激活项变化与容器尺寸变动，以无 React 重渲染方式
 * 直接驱动指示条的「前缘先冲、后缘收缩」动画。
 * 运行在 renderer；持有 ResizeObserver 与 requestAnimationFrame 句柄，在卸载时统一释放。
 */
import { useLayoutEffect, useRef, type RefObject } from 'react'

import { prefersReducedMotion } from './elasticPressSession.ts'
import {
  computeSelectionWormSpan,
  SELECTION_WORM_DURATION_MS,
  SELECTION_WORM_REST_SIZE,
  type SelectionWormSpan,
} from './selectionWormMath.ts'

/** 启用弹性选择指示条所需的容器、激活选择器与选中键配置。 */
export interface UseSelectionWormOptions {
  /** 指示条绝对定位所依赖的相对定位容器引用。 */
  readonly containerRef: RefObject<HTMLElement | null>
  /** 容器内唯一匹配当前选中导航项的 CSS 选择器。 */
  readonly activeSelector: string
  /** 当前选中标识；仅在该键变化时触发拉伸过渡，避免普通尺寸重排产生抖动。 */
  readonly activeKey: string | number | null | undefined
  /** 静止态指示条长度（像素），默认 16。 */
  readonly restingSize?: number | undefined
}

interface WormSyncConfig {
  readonly activeSelector: string
  readonly activeKey: string | number | null | undefined
  readonly restingSize: number
}

const MAX_OFFSET_HOPS = 16
const MAX_FRAME_DELTA_MS = 100
const INITIAL_FRAME_STEP_MS = 1000 / 60
const SNAP_DISTANCE_THRESHOLD_PX = 0.5

/** 沿 `offsetParent` 链累加相对容器的静态纵坐标，不受弹性按压 `transform` 影响。 */
function computeStaticOffsetTop(element: HTMLElement, container: HTMLElement): number {
  let offsetTop = 0
  let current: HTMLElement | null = element
  for (let hop = 0; hop < MAX_OFFSET_HOPS && current !== null && current !== container; hop += 1) {
    offsetTop += current.offsetTop
    const parent: Element | null = current.offsetParent
    current = parent instanceof HTMLElement && container.contains(parent) ? parent : null
  }
  return offsetTop
}

function measureActiveItemSpan(
  container: HTMLElement,
  selector: string,
  restingSize: number,
): SelectionWormSpan | null {
  const activeItem = container.querySelector<HTMLElement>(selector)
  if (activeItem === null) return null

  if (activeItem.offsetHeight > 0 && activeItem.offsetParent !== null) {
    const start =
      computeStaticOffsetTop(activeItem, container) + (activeItem.offsetHeight - restingSize) / 2
    return { start, end: start + restingSize, size: restingSize }
  }

  const itemRect = activeItem.getBoundingClientRect()
  const containerRect = container.getBoundingClientRect()
  if (itemRect.height <= 0 || containerRect.height <= 0) return null
  const relativeTop = itemRect.top - containerRect.top - container.clientTop
  const start = relativeTop + (itemRect.height - restingSize) / 2
  return { start, end: start + restingSize, size: restingSize }
}

function writeWormGeometry(worm: HTMLSpanElement, span: SelectionWormSpan | null): void {
  if (span === null) {
    worm.hidden = true
    return
  }
  worm.hidden = false
  worm.style.top = `${Math.round(span.start * 100) / 100}px`
  worm.style.height = `${Math.round(span.size * 100) / 100}px`
}

function isNegligibleMove(origin: SelectionWormSpan, target: SelectionWormSpan): boolean {
  return (
    Math.abs(origin.start - target.start) < SNAP_DISTANCE_THRESHOLD_PX &&
    Math.abs(origin.end - target.end) < SNAP_DISTANCE_THRESHOLD_PX
  )
}

class SelectionWormDriver {
  private currentSpan: SelectionWormSpan | null = null
  private fromSpan: SelectionWormSpan | null = null
  private targetSpan: SelectionWormSpan | null = null
  private lastKey: string | number | null | undefined
  private elapsedMs = 0
  private lastFrameTimestamp: number | null = null
  private hasStepped = false
  private rafHandle: number | null = null
  private activeWorm: HTMLSpanElement | null = null

  constructor(initialKey: string | number | null | undefined) {
    this.lastKey = initialKey
  }

  bind(container: HTMLElement, worm: HTMLSpanElement, config: WormSyncConfig): () => void {
    this.activeWorm = worm
    const sync = (allowAnimate: boolean) => this.reconcile(container, worm, config, allowAnimate)

    sync(true)
    const resizeObserver =
      typeof ResizeObserver === 'function' ? new ResizeObserver(() => sync(false)) : undefined
    resizeObserver?.observe(container)

    return () => {
      resizeObserver?.disconnect()
      this.cancelAnimation()
      if (!container.isConnected) this.currentSpan = null
      if (this.activeWorm === worm) this.activeWorm = null
    }
  }

  private reconcile(
    container: HTMLElement,
    worm: HTMLSpanElement,
    config: WormSyncConfig,
    allowAnimate: boolean,
  ): void {
    const nextSpan =
      config.activeKey === null || config.activeKey === undefined
        ? null
        : measureActiveItemSpan(container, config.activeSelector, config.restingSize)

    if (nextSpan === null) {
      this.lastKey = config.activeKey
      this.snapTo(worm, null)
      return
    }
    if (!allowAnimate && this.rafHandle !== null) {
      // 动画途中容器尺寸变化时平滑改写终点，避免中途硬跳帧。
      this.targetSpan = nextSpan
      return
    }

    const keyChanged = this.lastKey !== config.activeKey
    this.lastKey = config.activeKey
    const origin = this.currentSpan
    const shouldSnap =
      !allowAnimate ||
      !keyChanged ||
      origin === null ||
      prefersReducedMotion() ||
      isNegligibleMove(origin, nextSpan)

    if (shouldSnap) {
      this.snapTo(worm, nextSpan)
      return
    }

    this.startTransition(origin, nextSpan)
  }

  private snapTo(worm: HTMLSpanElement, span: SelectionWormSpan | null): void {
    this.cancelAnimation()
    this.fromSpan = null
    this.targetSpan = span
    this.elapsedMs = 0
    this.lastFrameTimestamp = null
    this.hasStepped = false
    this.currentSpan = span
    writeWormGeometry(worm, span)
  }

  private startTransition(origin: SelectionWormSpan, target: SelectionWormSpan): void {
    this.cancelAnimation()
    this.fromSpan = origin
    this.targetSpan = target
    this.elapsedMs = 0
    this.lastFrameTimestamp = null
    this.hasStepped = false
    this.rafHandle = window.requestAnimationFrame(this.onFrame)
  }

  private cancelAnimation(): void {
    if (this.rafHandle !== null) {
      window.cancelAnimationFrame(this.rafHandle)
      this.rafHandle = null
    }
  }

  private readonly onFrame = (now: number): void => {
    this.rafHandle = null
    const worm = this.activeWorm
    if (worm === null || !worm.isConnected) return
    if (this.fromSpan === null || this.targetSpan === null) return

    const stepMs = this.hasStepped
      ? Math.min(MAX_FRAME_DELTA_MS, Math.max(0, now - (this.lastFrameTimestamp ?? now)))
      : INITIAL_FRAME_STEP_MS
    this.hasStepped = true
    this.lastFrameTimestamp = now
    this.elapsedMs = Math.min(SELECTION_WORM_DURATION_MS, this.elapsedMs + stepMs)

    const span = computeSelectionWormSpan({
      fromStart: this.fromSpan.start,
      fromEnd: this.fromSpan.end,
      toStart: this.targetSpan.start,
      toEnd: this.targetSpan.end,
      progress: this.elapsedMs / SELECTION_WORM_DURATION_MS,
    })
    this.currentSpan = span
    writeWormGeometry(worm, span)

    if (this.elapsedMs < SELECTION_WORM_DURATION_MS) {
      this.rafHandle = window.requestAnimationFrame(this.onFrame)
    } else {
      this.fromSpan = null
    }
  }
}

/**
 * 为侧栏导航容器提供弹性选择指示条控制器。
 * @returns 挂载到绝对定位指示条 `<span>` 元素上的 ref。
 */
export function useSelectionWorm(
  options: UseSelectionWormOptions,
): RefObject<HTMLSpanElement | null> {
  const {
    containerRef,
    activeSelector,
    activeKey,
    restingSize = SELECTION_WORM_REST_SIZE,
  } = options
  const wormRef = useRef<HTMLSpanElement>(null)
  const driverRef = useRef<SelectionWormDriver | null>(null)
  driverRef.current ??= new SelectionWormDriver(activeKey)
  const driver = driverRef.current

  useLayoutEffect(() => {
    const container = containerRef.current
    const worm = wormRef.current
    if (container === null || worm === null) return
    return driver.bind(container, worm, { activeSelector, activeKey, restingSize })
  }, [activeKey, activeSelector, containerRef, driver, restingSize])

  return wormRef
}
