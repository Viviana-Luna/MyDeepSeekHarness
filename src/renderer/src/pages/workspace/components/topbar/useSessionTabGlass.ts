/**
 * 顶部工作标签液态玻璃与轨道滚屏 Hook：统一装配标签宽度变量、液态透镜物理渲染、
 * 指针拖拽重排/分屏拖出及溢出滚轨翻页控制。
 * 运行在 renderer；持有 ResizeObserver、滚轮/滚动/聚焦监听以及底层透镜引擎与拖拽控制器，隐藏或卸载时统一释放。
 */
import { useLayoutEffect, useRef, useState } from 'react'
import {
  attachSessionTabDragController,
  type SessionTabDragHandler,
} from './session-tab-drag-controller.ts'
import {
  createSessionTabGlassRuntime,
  type SessionTabGlassNodes,
} from './session-tab-glass-engine.ts'
import {
  computeTabStripScrollState,
  handleTabStripWheel,
  readAncestorTranslateX,
  revealTabInStrip,
} from './tab-glass-physics.ts'
import type { TabCloseLockView } from './useTabCloseLock.ts'

/** 顶部标签轨道溢出与左右滚动边界状态。 */
export interface TabStripScrollState {
  readonly overflow: boolean
  readonly canScrollLeft: boolean
  readonly canScrollRight: boolean
}

type SessionTabGlassTailArgs = [
  onMove: (id: string, index: number) => void,
  onDrag?: SessionTabDragHandler,
  closeLock?: TabCloseLockView,
]

const INITIAL_SCROLL_STATE: TabStripScrollState = {
  overflow: false,
  canScrollLeft: false,
  canScrollRight: false,
}

function isSameScrollState(left: TabStripScrollState, right: TabStripScrollState): boolean {
  return (
    left.overflow === right.overflow &&
    left.canScrollLeft === right.canScrollLeft &&
    left.canScrollRight === right.canScrollRight
  )
}

function mountSessionTabGlassSession(options: {
  readonly nodes: SessionTabGlassNodes
  readonly onReorder: (id: string, index: number) => void
  readonly getDragHandler: () => SessionTabDragHandler | undefined
  readonly getCloseLock: () => TabCloseLockView | undefined
  readonly onScrollStateChange: (next: TabStripScrollState) => void
}) {
  const { nodes, onReorder, getDragHandler, getCloseLock, onScrollStateChange } = options
  const reducedMedia = matchMedia('(prefers-reduced-motion: reduce)')
  const refreshScrollState = () => {
    onScrollStateChange(
      computeTabStripScrollState({
        strip: nodes.strip,
        tabCount: nodes.root.querySelectorAll('.session-tab').length,
        lockedOverflow: getCloseLock()?.lockedOverflow ?? null,
      }),
    )
  }

  const runtime = createSessionTabGlassRuntime({
    nodes,
    reducedMedia,
    getCloseLock,
    onRefreshScrollState: refreshScrollState,
  })
  const dragController = attachSessionTabDragController({
    nodes,
    runtime,
    onReorder,
    getDragHandler,
  })

  const resync = (fromResize: boolean) => {
    if (dragController.isPointerActive()) return
    runtime.syncTabWidthVariable()
    runtime.syncTarget(fromResize)
  }
  const onObservedResize = () => {
    getCloseLock()?.onResizeUnlock()
    resync(true)
  }
  const scrollSurface = nodes.strip.parentElement ?? nodes.strip
  const onWheel = (event: WheelEvent) => handleTabStripWheel(nodes.strip, event)
  const onFocusIn = (event: FocusEvent) => {
    if (!(event.target instanceof HTMLElement)) return
    const shell = event.target.closest<HTMLElement>('.session-tab-shell')
    if (shell !== null) {
      revealTabInStrip(nodes.strip, shell, readAncestorTranslateX(shell, nodes.root))
    }
  }
  const onMotionChange = () => runtime.wake()

  resync(false)
  const observer = new ResizeObserver(onObservedResize)
  observer.observe(nodes.filtered)
  observer.observe(nodes.strip)
  nodes.strip.addEventListener('scroll', refreshScrollState, { passive: true })
  nodes.strip.addEventListener('scrollend', refreshScrollState, { passive: true })
  scrollSurface.addEventListener('wheel', onWheel, { passive: false })
  nodes.strip.addEventListener('focusin', onFocusIn)
  reducedMedia.addEventListener('change', onMotionChange)

  return {
    sync: () => resync(false),
    dispose() {
      observer.disconnect()
      reducedMedia.removeEventListener('change', onMotionChange)
      nodes.strip.removeEventListener('scroll', refreshScrollState)
      nodes.strip.removeEventListener('scrollend', refreshScrollState)
      scrollSurface.removeEventListener('wheel', onWheel)
      nodes.strip.removeEventListener('focusin', onFocusIn)
      dragController.dispose()
      runtime.dispose()
    },
  }
}

/**
 * 驱动顶部工作标签栏的液态玻璃透镜、横向滚轨与拖拽排序/分屏拖出。
 * 透镜与标签共享同一次指针拖动；仅在松手时提交新顺序，普通点击继续交给标签导航。
 */
export function useSessionTabGlass(
  visible: boolean,
  selectedId: string | null,
  tabLayout: string,
  ...tail: SessionTabGlassTailArgs
) {
  const [onMove, onDrag, closeLock] = tail
  const stripRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const materialRef = useRef<HTMLDivElement>(null)
  const defsRef = useRef<HTMLDivElement>(null)
  const lensRef = useRef<HTMLDivElement>(null)
  const [scrollState, setScrollState] = useState<TabStripScrollState>(INITIAL_SCROLL_STATE)

  const syncRef = useRef<(() => void) | null>(null)
  const moveRef = useRef(onMove)
  moveRef.current = onMove
  const dragRef = useRef(onDrag)
  dragRef.current = onDrag
  const closeLockRef = useRef(closeLock)
  closeLockRef.current = closeLock

  useLayoutEffect(() => {
    const strip = stripRef.current
    const root = rootRef.current
    const filtered = materialRef.current
    const defsHost = defsRef.current
    const lens = lensRef.current
    if (!visible || !strip || !root || !filtered || !defsHost || !lens) return

    const session = mountSessionTabGlassSession({
      nodes: { strip, root, filtered, defsHost, lens },
      onReorder: (id, index) => moveRef.current(id, index),
      getDragHandler: () => dragRef.current,
      getCloseLock: () => closeLockRef.current,
      onScrollStateChange: next => {
        setScrollState(current => (isSameScrollState(current, next) ? current : next))
      },
    })
    syncRef.current = session.sync
    return () => {
      syncRef.current = null
      session.dispose()
    }
  }, [visible])

  useLayoutEffect(() => {
    syncRef.current?.()
  }, [selectedId, tabLayout, closeLock?.lockedWidth, closeLock?.lockedOverflow])

  const scrollByPage = (direction: -1 | 1) => {
    const strip = stripRef.current
    const instant = matchMedia('(prefers-reduced-motion: reduce)').matches
    strip?.scrollBy({
      left: direction * Math.max(150, strip.clientWidth * 0.75),
      behavior: instant ? 'instant' : 'smooth',
    })
  }

  return { stripRef, rootRef, materialRef, defsRef, lensRef, ...scrollState, scrollByPage }
}
