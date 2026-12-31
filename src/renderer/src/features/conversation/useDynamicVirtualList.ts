/**
 * 动态行高虚拟列表 Hook：面向超长对话与高频工具调用流，按真实测量行高维护前缀偏移与上下留白，
 * 仅在视口与缓冲区范围内挂载行节点；短列表及无布局视口（如 jsdom）自动直通全量渲染。
 * 运行在 renderer；持有滚动监听、动画帧与 ResizeObserver，卸载时全部释放。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react'

const DEFAULT_THRESHOLD = 48
// 覆盖高刷触控板惯性快滑单次大跨度位移，避免快速甩滑撞入尚未挂载 DOM 的空白缓冲区。
const DEFAULT_OVERSCAN_PX = 1400
const DEFAULT_ROW_GAP = 16
const MIN_TAIL_ITEMS = 16
const CACHE_PRUNE_SLACK = 128

/** 虚拟列表的单行描述符，提供稳定行键、未测量前的预估像素高度与可选行后间距。 */
export interface VirtualItemDescriptor {
  readonly key: string
  readonly estimatedHeight: number
  readonly gapAfter?: number | undefined
}

/** 动态虚拟列表配置项。 */
export interface DynamicVirtualListOptions {
  readonly containerRef: RefObject<HTMLElement | null>
  readonly listRef: RefObject<HTMLElement | null>
  readonly items: readonly VirtualItemDescriptor[]
  readonly sessionKey?: string | null | undefined
  readonly threshold?: number | undefined
  readonly overscanPx?: number | undefined
  readonly rowGap?: number | undefined
  readonly pinTail?: boolean | undefined
  readonly visible?: boolean | undefined
  readonly viewportHeightOverride?: number | undefined
  readonly onPinBottom?: ((container: HTMLElement) => void) | undefined
  readonly onAdjustScroll?: ((container: HTMLElement, nextScrollTop: number) => void) | undefined
  readonly onRevealScroll?: ((nextScrollTop: number) => void) | undefined
}

/** 动态虚拟列表输出的可见切片范围与留白补偿信息。 */
export interface DynamicVirtualListResult {
  readonly virtualized: boolean
  readonly startIndex: number
  readonly endIndex: number
  readonly paddingTop: number
  readonly paddingBottom: number
  readonly totalHeight: number
  readonly scrollOffsetForIndex: (index: number) => number
  readonly revealIndex: (index: number) => void
}

interface VirtualRange {
  readonly start: number
  readonly end: number
}

function buildPrefixOffsets(
  items: readonly VirtualItemDescriptor[],
  measured: ReadonlyMap<string, number>,
  rowGap: number,
): Float64Array {
  const count = items.length
  const offsets = new Float64Array(count + 1)
  for (let index = 0; index < count; index += 1) {
    const item = items[index]!
    const height = measured.get(item.key) ?? item.estimatedHeight
    const gap = index < count - 1 ? (item.gapAfter ?? rowGap) : 0
    offsets[index + 1] = offsets[index]! + Math.max(1, height) + gap
  }
  return offsets
}

function findStartIndex(offsets: Float64Array, count: number, targetY: number): number {
  let low = 0
  let high = count - 1
  let result = 0
  while (low <= high) {
    const mid = (low + high) >> 1
    if (offsets[mid + 1]! >= targetY) {
      result = mid
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  return result
}

function findEndIndex(
  offsets: Float64Array,
  count: number,
  targetY: number,
  startIndex: number,
): number {
  let low = startIndex
  let high = count
  let result = count
  while (low < high) {
    const mid = (low + high) >> 1
    if (offsets[mid]! > targetY) {
      result = mid
      high = mid
    } else {
      low = mid + 1
    }
  }
  return Math.min(count, Math.max(startIndex + 1, result))
}

function computeRange(input: {
  readonly offsets: Float64Array
  readonly count: number
  readonly scrollTop: number
  readonly viewportHeight: number
  readonly overscanPx: number
  readonly pinTail: boolean
}): VirtualRange {
  const { offsets, count, scrollTop, viewportHeight, overscanPx, pinTail } = input
  if (count === 0) return { start: 0, end: 0 }
  const totalHeight = offsets[count]!
  const effectiveTop = pinTail
    ? Math.max(scrollTop, Math.max(0, totalHeight - viewportHeight))
    : scrollTop
  const minY = Math.max(0, effectiveTop - overscanPx)
  const maxY = effectiveTop + viewportHeight + overscanPx
  let start = findStartIndex(offsets, count, minY)
  let end = findEndIndex(offsets, count, maxY, start)
  if (pinTail) {
    end = count
    start = Math.min(start, Math.max(0, count - MIN_TAIL_ITEMS))
  }
  return { start, end }
}

function readBorderBoxHeight(entry: ResizeObserverEntry): number {
  const box = entry.borderBoxSize
  if (Array.isArray(box) && box.length > 0 && box[0]!.blockSize > 0) {
    return box[0]!.blockSize
  }
  return entry.contentRect.height
}

function pruneMeasuredCache(
  cache: Map<string, number>,
  items: readonly VirtualItemDescriptor[],
): void {
  if (cache.size <= items.length + CACHE_PRUNE_SLACK) return
  const activeKeys = new Set(items.map(item => item.key))
  for (const key of cache.keys()) {
    if (!activeKeys.has(key)) cache.delete(key)
  }
}

function syncObservedNodes(
  observer: ResizeObserver,
  observed: Set<Element>,
  currentNodes: ReadonlySet<Element>,
): void {
  for (const element of observed) {
    if (!currentNodes.has(element)) {
      observer.unobserve(element)
      observed.delete(element)
    }
  }
  for (const element of currentNodes) {
    if (!observed.has(element)) {
      observer.observe(element)
      observed.add(element)
    }
  }
}

function measureMountedRows(input: {
  readonly list: HTMLElement
  readonly container: HTMLElement | null
  readonly items: readonly VirtualItemDescriptor[]
  readonly range: VirtualRange
  readonly firstVisibleIndex: number
  readonly pinTail: boolean
  readonly measured: Map<string, number>
  readonly observed: ReadonlySet<Element>
}): {
  readonly currentNodes: Set<Element>
  readonly anchorDelta: number
  readonly changed: boolean
} {
  const { list, container, items, range, firstVisibleIndex, pinTail, measured, observed } = input
  const indexByKey = new Map<string, number>()
  for (let index = range.start; index < range.end; index += 1) {
    const item = items[index]
    if (item !== undefined) indexByKey.set(item.key, index)
  }
  const currentNodes = new Set<Element>()
  let anchorDelta = 0
  let changed = false
  const canCompensate = !pinTail && container !== null && container.scrollTop > 0

  for (const child of Array.from(list.children)) {
    if (!(child instanceof HTMLElement)) continue
    const key = child.dataset.virtualKey
    if (!key) continue
    currentNodes.add(child)
    // 已由 ResizeObserver 持续追踪且已有缓存高度的存量行跳过同步读取，仅测量新挂入或尚无实测值的行。
    const previous = measured.get(key)
    if (previous !== undefined && observed.has(child)) continue
    const height = child.getBoundingClientRect().height
    if (height <= 0) continue
    if (previous !== undefined && Math.abs(previous - height) < 1) continue
    measured.set(key, height)
    changed = true
    const itemIndex = indexByKey.get(key)
    if (canCompensate && itemIndex !== undefined && itemIndex < firstVisibleIndex) {
      const baseline = previous ?? items[itemIndex]?.estimatedHeight
      if (baseline !== undefined) anchorDelta += height - baseline
    }
  }
  return { currentNodes, anchorDelta, changed }
}

function createRowResizeObserver(input: {
  readonly measuredRef: MutableRefObject<Map<string, number>>
  readonly rangeRef: MutableRefObject<VirtualRange>
  readonly itemsRef: MutableRefObject<readonly VirtualItemDescriptor[]>
  readonly onDirty: () => void
}): ResizeObserver {
  const { measuredRef, rangeRef, itemsRef, onDirty } = input
  return new ResizeObserver(entries => {
    let dirty = false
    for (const entry of entries) {
      const target = entry.target
      if (!(target instanceof HTMLElement)) continue
      const key = target.dataset.virtualKey
      if (!key) continue
      const nextHeight = readBorderBoxHeight(entry)
      if (nextHeight <= 0) continue
      const prev = measuredRef.current.get(key)
      if (prev === undefined || Math.abs(prev - nextHeight) >= 1) {
        measuredRef.current.set(key, nextHeight)
        dirty = true
      }
    }
    const currentRange = rangeRef.current
    if (dirty && (currentRange.start > 0 || currentRange.end < itemsRef.current.length)) {
      onDirty()
    }
  })
}

function useContainerScrollMetrics(input: {
  readonly containerRef: RefObject<HTMLElement | null>
  readonly listRef: RefObject<HTMLElement | null>
  readonly enabled: boolean
  readonly visible: boolean
  readonly viewportHeightOverride?: number | undefined
}) {
  const { containerRef, listRef, enabled, visible, viewportHeightOverride } = input
  const [metrics, setMetrics] = useState(() => ({
    scrollTop: 0,
    viewportHeight: viewportHeightOverride ?? 0,
  }))

  const syncMetrics = useCallback(() => {
    const container = containerRef.current
    if (container === null) return
    const nextViewport = viewportHeightOverride ?? container.clientHeight
    const listOffset = listRef.current?.offsetTop ?? 0
    const nextScrollTop = Math.max(0, container.scrollTop - listOffset)
    setMetrics(current =>
      current.scrollTop === nextScrollTop && current.viewportHeight === nextViewport
        ? current
        : { scrollTop: nextScrollTop, viewportHeight: nextViewport },
    )
  }, [containerRef, listRef, viewportHeightOverride])

  useEffect(() => {
    if (viewportHeightOverride === undefined) return
    setMetrics(current =>
      current.viewportHeight === viewportHeightOverride
        ? current
        : { ...current, viewportHeight: viewportHeightOverride },
    )
  }, [viewportHeightOverride])

  // 在首帧绘制前同步测量容器可视高度与滚动位置，避免初始切换虚拟化时出现 paddingTop 空白帧。
  useLayoutEffect(() => {
    const container = containerRef.current
    if (container === null || !enabled || !visible) return
    syncMetrics()
    let frame = 0
    const schedule = () => {
      if (frame !== 0) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        syncMetrics()
      })
    }
    container.addEventListener('scroll', schedule, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    observer?.observe(container)
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame)
      container.removeEventListener('scroll', schedule)
      observer?.disconnect()
    }
  }, [containerRef, enabled, syncMetrics, visible])

  return { metrics, syncMetrics }
}

function usePinTailSync(input: {
  readonly containerRef: RefObject<HTMLElement | null>
  readonly virtualized: boolean
  readonly pinTail: boolean
  readonly visible: boolean
  readonly layoutSignature: string
  readonly onPinBottom?: ((container: HTMLElement) => void) | undefined
  readonly syncMetrics: () => void
}): void {
  const { containerRef, virtualized, pinTail, visible, layoutSignature, onPinBottom, syncMetrics } =
    input
  useLayoutEffect(() => {
    if (!virtualized || !pinTail || !visible) return
    const container = containerRef.current
    if (container === null) return
    const targetTop = Math.max(0, container.scrollHeight - container.clientHeight)
    if (Math.abs(targetTop - container.scrollTop) <= 1) return
    if (onPinBottom) onPinBottom(container)
    else container.scrollTop = targetTop
    syncMetrics()
  }, [containerRef, layoutSignature, onPinBottom, pinTail, syncMetrics, virtualized, visible])
}

interface VirtualRowMeasurementInput {
  readonly containerRef: RefObject<HTMLElement | null>
  readonly listRef: RefObject<HTMLElement | null>
  readonly items: readonly VirtualItemDescriptor[]
  readonly range: VirtualRange
  readonly virtualized: boolean
  readonly scrollTopRef: MutableRefObject<number>
  readonly pinTailRef: MutableRefObject<boolean>
  readonly measuredRef: MutableRefObject<Map<string, number>>
  readonly offsetsRef: MutableRefObject<Float64Array>
  readonly rangeRef: MutableRefObject<VirtualRange>
  readonly itemsRef: MutableRefObject<readonly VirtualItemDescriptor[]>
  readonly onAdjustScroll?: ((container: HTMLElement, nextScrollTop: number) => void) | undefined
  readonly syncMetrics: () => void
  readonly onDirty: () => void
}

function useVirtualRowMeasurement(input: VirtualRowMeasurementInput): void {
  const {
    containerRef,
    listRef,
    items,
    range,
    virtualized,
    scrollTopRef,
    onAdjustScroll,
    syncMetrics,
    onDirty,
  } = input
  const observedRef = useRef<Set<Element>>(new Set())
  const rowObserverRef = useRef<ResizeObserver | null>(null)

  useEffect(
    () => () => {
      rowObserverRef.current?.disconnect()
      rowObserverRef.current = null
      observedRef.current.clear()
    },
    [],
  )

  useLayoutEffect(() => {
    const list = listRef.current
    if (!virtualized || list === null) {
      rowObserverRef.current?.disconnect()
      observedRef.current.clear()
      return
    }
    const container = containerRef.current
    const firstVisibleIndex =
      container !== null
        ? findStartIndex(input.offsetsRef.current, items.length, scrollTopRef.current)
        : range.start
    const { currentNodes, anchorDelta, changed } = measureMountedRows({
      list,
      container,
      items,
      range,
      firstVisibleIndex,
      pinTail: input.pinTailRef.current,
      measured: input.measuredRef.current,
      observed: observedRef.current,
    })
    if (container !== null && Math.abs(anchorDelta) >= 1) {
      const nextTop = Math.max(0, container.scrollTop + anchorDelta)
      if (onAdjustScroll) onAdjustScroll(container, nextTop)
      else container.scrollTop = nextTop
      // 同步刷新虚拟列表记录的 scrollTop，避免下一次渲染仍用补偿前坐标引发上下震荡。
      syncMetrics()
    }
    if (typeof ResizeObserver !== 'undefined') {
      rowObserverRef.current ??= createRowResizeObserver({
        measuredRef: input.measuredRef,
        rangeRef: input.rangeRef,
        itemsRef: input.itemsRef,
        onDirty,
      })
      syncObservedNodes(rowObserverRef.current, observedRef.current, currentNodes)
    }
    if (changed && (range.start > 0 || range.end < items.length)) onDirty()
  }, [
    containerRef,
    input.itemsRef,
    input.measuredRef,
    input.offsetsRef,
    input.pinTailRef,
    input.rangeRef,
    items,
    listRef,
    onAdjustScroll,
    onDirty,
    range.end,
    range.start,
    scrollTopRef,
    syncMetrics,
    virtualized,
  ])
}

function buildVirtualPadding(input: {
  readonly items: readonly VirtualItemDescriptor[]
  readonly offsets: Float64Array
  readonly count: number
  readonly range: VirtualRange
  readonly virtualized: boolean
  readonly rowGap: number
}): { readonly totalHeight: number; readonly paddingTop: number; readonly paddingBottom: number } {
  const { items, offsets, count, range, virtualized, rowGap } = input
  const totalHeight = offsets[count] ?? 0
  const paddingTop = virtualized && range.start > 0 ? Math.round(offsets[range.start]!) : 0
  const trailingGap = range.end > 0 ? (items[range.end - 1]?.gapAfter ?? rowGap) : rowGap
  const paddingBottom =
    virtualized && range.end < count
      ? Math.max(0, Math.round(totalHeight - offsets[range.end]! + trailingGap))
      : 0
  return { totalHeight, paddingTop, paddingBottom }
}

function useVirtualGeometry(input: {
  readonly items: readonly VirtualItemDescriptor[]
  readonly measuredRef: MutableRefObject<Map<string, number>>
  readonly measureVersion: number
  readonly shouldEnable: boolean
  readonly scrollTop: number
  readonly viewportHeight: number
  readonly overscanPx: number
  readonly rowGap: number
  readonly pinTail: boolean
}) {
  const {
    items,
    measuredRef,
    measureVersion,
    shouldEnable,
    scrollTop,
    viewportHeight,
    overscanPx,
    rowGap,
    pinTail,
  } = input
  const offsets = useMemo(() => {
    void measureVersion
    return buildPrefixOffsets(items, measuredRef.current, rowGap)
  }, [items, measureVersion, measuredRef, rowGap])
  const virtualized = shouldEnable && viewportHeight > 0
  const range = useMemo(
    () =>
      virtualized
        ? computeRange({
            offsets,
            count: items.length,
            scrollTop,
            viewportHeight,
            overscanPx,
            pinTail,
          })
        : { start: 0, end: items.length },
    [items.length, offsets, overscanPx, pinTail, scrollTop, viewportHeight, virtualized],
  )
  const padding = buildVirtualPadding({
    items,
    offsets,
    count: items.length,
    range,
    virtualized,
    rowGap,
  })
  return { offsets, virtualized, range, padding }
}

function useVirtualNavigation(input: {
  readonly containerRef: RefObject<HTMLElement | null>
  readonly listRef: RefObject<HTMLElement | null>
  readonly offsetsRef: MutableRefObject<Float64Array>
  readonly itemsRef: MutableRefObject<readonly VirtualItemDescriptor[]>
  readonly onRevealScroll?: ((nextScrollTop: number) => void) | undefined
  readonly syncMetrics: () => void
}) {
  const { containerRef, listRef, offsetsRef, itemsRef, onRevealScroll, syncMetrics } = input
  const scrollOffsetForIndex = useCallback(
    (index: number) =>
      (listRef.current?.offsetTop ?? 0) +
      (offsetsRef.current[Math.max(0, Math.min(index, itemsRef.current.length))] ?? 0),
    [itemsRef, listRef, offsetsRef],
  )
  const revealIndex = useCallback(
    (index: number) => {
      const container = containerRef.current
      if (container === null) return
      const nextTop = Math.max(0, scrollOffsetForIndex(index) - 28)
      if (onRevealScroll) onRevealScroll(nextTop)
      else container.scrollTop = nextTop
      syncMetrics()
    },
    [containerRef, onRevealScroll, scrollOffsetForIndex, syncMetrics],
  )
  return { scrollOffsetForIndex, revealIndex }
}

function useLatestRef<T>(value: T): MutableRefObject<T> {
  const ref = useRef(value)
  ref.current = value
  return ref
}

/** 维护动态行高对话列表的可见切片、高度测量与向上滚动锚定补偿。 */
export function useDynamicVirtualList(
  options: DynamicVirtualListOptions,
): DynamicVirtualListResult {
  const { containerRef, listRef, items, viewportHeightOverride, onPinBottom, onAdjustScroll } =
    options
  const sessionKey = options.sessionKey ?? null
  const pinTail = options.pinTail ?? false
  const visible = options.visible ?? true
  const measuredRef = useRef<Map<string, number>>(new Map())
  const prevSessionKeyRef = useRef<string | null>(sessionKey)
  const pinTailRef = useLatestRef(pinTail)
  const itemsRef = useLatestRef(items)

  if (!Object.is(prevSessionKeyRef.current, sessionKey)) {
    prevSessionKeyRef.current = sessionKey
    measuredRef.current.clear()
  }
  pruneMeasuredCache(measuredRef.current, items)

  const shouldEnable = items.length > (options.threshold ?? DEFAULT_THRESHOLD)
  const { metrics, syncMetrics } = useContainerScrollMetrics({
    containerRef,
    listRef,
    enabled: shouldEnable,
    visible,
    viewportHeightOverride,
  })
  const [measureVersion, setMeasureVersion] = useState(0)
  const bumpMeasureVersion = useCallback(() => setMeasureVersion(value => value + 1), [])
  const { offsets, virtualized, range, padding } = useVirtualGeometry({
    items,
    measuredRef,
    measureVersion,
    shouldEnable,
    scrollTop: metrics.scrollTop,
    viewportHeight: viewportHeightOverride ?? metrics.viewportHeight,
    overscanPx: options.overscanPx ?? DEFAULT_OVERSCAN_PX,
    rowGap: options.rowGap ?? DEFAULT_ROW_GAP,
    pinTail,
  })
  const offsetsRef = useLatestRef(offsets)
  const rangeRef = useLatestRef(range)
  const scrollTopRef = useLatestRef(metrics.scrollTop)

  useVirtualRowMeasurement({
    containerRef,
    listRef,
    items,
    range,
    virtualized,
    scrollTopRef,
    pinTailRef,
    measuredRef,
    offsetsRef,
    rangeRef,
    itemsRef,
    onAdjustScroll,
    syncMetrics,
    onDirty: bumpMeasureVersion,
  })
  // 虚拟化首次启用或测量刷新导致 paddingTop/总高度变化时，吸底态必须在绘制前同步对齐到底部。
  const layoutSignature = `${String(items.length)}:${String(range.start)}:${String(range.end)}:${String(padding.paddingTop)}:${String(padding.paddingBottom)}:${String(measureVersion)}`
  usePinTailSync({
    containerRef,
    virtualized,
    pinTail,
    visible,
    layoutSignature,
    onPinBottom,
    syncMetrics,
  })
  const navigation = useVirtualNavigation({
    containerRef,
    listRef,
    offsetsRef,
    itemsRef,
    onRevealScroll: options.onRevealScroll,
    syncMetrics,
  })
  return { virtualized, startIndex: range.start, endIndex: range.end, ...padding, ...navigation }
}
