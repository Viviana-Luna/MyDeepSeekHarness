/**
 * ACP 会话消息列表滚动跟随 Hook：
 * 结合滚轮意图检测、`ResizeObserver` 贴底同步、布局收缩钳位识别与双阈值滞回，
 * 避免流式输出拉锯或在底栏高度变化、列表收缩时误显「回到最新」按钮。
 * 运行在 renderer；卸载时自动清理定时器、滚轮监听与尺寸观察器。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import {
  DEFAULT_BOTTOM_THRESHOLD,
  MIN_SCROLLABLE_OVERFLOW,
  hasNestedScrollableWheelTarget,
  isLayoutShrinkClamp,
  measureScrollDistance,
  shouldShowLatestButton,
} from '../conversation/scroll-follow-policy.ts'
import { useScrollActivityFlag } from '../conversation/useScrollActivityFlag.ts'

const UPWARD_SCROLL_COOLDOWN_MS = 260

interface AcpScrollRefs {
  readonly atBottom: { current: boolean }
  readonly hasUnread: { current: boolean }
  readonly showLatestButton: { current: boolean }
  readonly lastScrollTop: { current: number }
  readonly lastMaxScrollTop: { current: number }
  readonly upwardIntentUntil: { current: number }
  readonly programmaticTop: { current: number | null }
  readonly programmaticTimer: { current: number | null }
}

interface ResolveAcpFollowInput {
  readonly wasAtBottom: boolean
  readonly currentTop: number
  readonly previousTop: number
  readonly maxScrollTop: number
  readonly previousMaxScroll: number
  readonly distanceToBottom: number
  readonly upwardCooldownUntil: number
}

function resolveNextAcpAtBottom(input: ResolveAcpFollowInput): boolean {
  if (input.maxScrollTop <= MIN_SCROLLABLE_OVERFLOW) return true
  const clampedByShrink = isLayoutShrinkClamp({
    currentMaxScroll: input.maxScrollTop,
    previousMaxScroll: input.previousMaxScroll,
    distanceToBottom: input.distanceToBottom,
    threshold: DEFAULT_BOTTOM_THRESHOLD,
  })
  const movedUp = !clampedByShrink && input.currentTop < input.previousTop - 0.5
  const movedDown = input.currentTop > input.previousTop + 0.5
  if (movedUp) return false
  if (!input.wasAtBottom) {
    return (
      movedDown &&
      input.distanceToBottom <= DEFAULT_BOTTOM_THRESHOLD &&
      performance.now() >= input.upwardCooldownUntil
    )
  }
  return input.distanceToBottom <= DEFAULT_BOTTOM_THRESHOLD
}

function useAcpProgrammaticScroll(refs: AcpScrollRefs) {
  const applyProgrammaticScroll = useCallback(
    (el: HTMLElement, targetTop: number) => {
      el.scrollTop = targetTop
      refs.lastScrollTop.current = el.scrollTop
      refs.lastMaxScrollTop.current = Math.max(0, el.scrollHeight - el.clientHeight)
      refs.programmaticTop.current = el.scrollTop
      if (refs.programmaticTimer.current !== null) {
        window.clearTimeout(refs.programmaticTimer.current)
      }
      refs.programmaticTimer.current = window.setTimeout(() => {
        refs.programmaticTop.current = null
        refs.programmaticTimer.current = null
      }, 80)
    },
    [refs],
  )
  useEffect(
    () => () => {
      if (refs.programmaticTimer.current !== null) {
        window.clearTimeout(refs.programmaticTimer.current)
        refs.programmaticTimer.current = null
      }
    },
    [refs],
  )
  return applyProgrammaticScroll
}

function useAcpWheelDetach(input: {
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly refs: AcpScrollRefs
  readonly setIsAtBottom: (value: boolean) => void
  readonly syncLatestButton: (el: HTMLElement | null, atBottom: boolean, unread: boolean) => void
}): void {
  const { containerRef, refs, setIsAtBottom, syncLatestButton } = input
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    // 上滚手势一触发即刻解除吸底并设置短暂冷却，防止 Windows 平滑滚轮首帧未出 36px 阈值被拉回底部。
    const onWheel = (event: WheelEvent): void => {
      if (event.deltaY > 0) {
        refs.upwardIntentUntil.current = 0
        return
      }
      if (event.deltaY >= 0 || el.scrollHeight <= el.clientHeight + MIN_SCROLLABLE_OVERFLOW) return
      if (hasNestedScrollableWheelTarget(event.target, el, event.deltaY)) return
      refs.upwardIntentUntil.current = performance.now() + UPWARD_SCROLL_COOLDOWN_MS
      if (!refs.atBottom.current) return
      refs.atBottom.current = false
      setIsAtBottom(false)
      syncLatestButton(el, false, refs.hasUnread.current)
    }
    el.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      el.removeEventListener('wheel', onWheel)
    }
  }, [containerRef, refs, setIsAtBottom, syncLatestButton])
}

function useAcpResizeFollow(input: {
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly listRef: RefObject<HTMLOListElement | null>
  readonly visible: boolean
  readonly refs: AcpScrollRefs
  readonly applyProgrammaticScroll: (el: HTMLElement, targetTop: number) => void
  readonly scrollToBottom: () => void
  readonly syncLatestButton: (el: HTMLElement | null, atBottom: boolean, unread: boolean) => void
}): void {
  const {
    containerRef,
    listRef,
    visible,
    refs,
    applyProgrammaticScroll,
    scrollToBottom,
    syncLatestButton,
  } = input
  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const list = listRef.current
    // 底部输入区高度变化（如读数条挂起、附件栏增高）或窗口缩放会异步撑高 scrollHeight，
    // 吸底态必须随尺寸变化同步补贴底部，离底态则重新评估按钮显隐。
    const observer = new ResizeObserver(() => {
      const target = containerRef.current
      if (!target || !visible || target.clientHeight <= 0) return
      if (refs.atBottom.current) {
        applyProgrammaticScroll(target, target.scrollHeight)
        syncLatestButton(target, true, false)
        return
      }
      const { maxScrollTop } = measureScrollDistance(target)
      refs.lastMaxScrollTop.current = maxScrollTop
      refs.lastScrollTop.current = target.scrollTop
      if (maxScrollTop <= MIN_SCROLLABLE_OVERFLOW) {
        scrollToBottom()
        return
      }
      syncLatestButton(target, false, refs.hasUnread.current)
    })
    observer.observe(el)
    if (list) observer.observe(list)
    return () => {
      observer.disconnect()
    }
  }, [
    applyProgrammaticScroll,
    containerRef,
    listRef,
    refs,
    scrollToBottom,
    syncLatestButton,
    visible,
  ])
}

function useAcpTailSync(input: {
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly refs: AcpScrollRefs
  readonly tailVersion: string
  readonly visible: boolean
  readonly setHasUnread: (value: boolean) => void
  readonly applyProgrammaticScroll: (el: HTMLElement, targetTop: number) => void
  readonly syncLatestButton: (el: HTMLElement | null, atBottom: boolean, unread: boolean) => void
}): void {
  const {
    containerRef,
    refs,
    tailVersion,
    visible,
    setHasUnread,
    applyProgrammaticScroll,
    syncLatestButton,
  } = input
  const prevTailRef = useRef(tailVersion)
  const prevVisibleRef = useRef(visible)
  useLayoutEffect(() => {
    const changed = prevTailRef.current !== tailVersion
    prevTailRef.current = tailVersion
    const becameVisible = visible && !prevVisibleRef.current
    prevVisibleRef.current = visible
    if (!visible) {
      if (changed && !refs.atBottom.current) {
        refs.hasUnread.current = true
        setHasUnread(true)
      }
      return
    }
    const el = containerRef.current
    if (!refs.atBottom.current) {
      if (changed && !refs.hasUnread.current) {
        refs.hasUnread.current = true
        setHasUnread(true)
      }
      if (el && (changed || becameVisible)) {
        refs.lastScrollTop.current = el.scrollTop
        refs.lastMaxScrollTop.current = Math.max(0, el.scrollHeight - el.clientHeight)
        syncLatestButton(el, false, refs.hasUnread.current)
      }
      return
    }
    if (el) {
      applyProgrammaticScroll(el, el.scrollHeight)
      syncLatestButton(el, true, false)
    }
  }, [
    applyProgrammaticScroll,
    containerRef,
    refs,
    setHasUnread,
    syncLatestButton,
    tailVersion,
    visible,
  ])
}

function useAcpScrollHandler(input: {
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly visible: boolean
  readonly refs: AcpScrollRefs
  readonly setIsAtBottom: (value: boolean) => void
  readonly setHasUnread: (value: boolean) => void
  readonly syncLatestButton: (el: HTMLElement | null, atBottom: boolean, unread: boolean) => void
}) {
  const { containerRef, visible, refs, setIsAtBottom, setHasUnread, syncLatestButton } = input
  const markScrolling = useScrollActivityFlag()
  return useCallback(() => {
    const el = containerRef.current
    if (!el || !visible || el.clientHeight <= 0) return
    const currentTop = el.scrollTop
    const previousTop = refs.lastScrollTop.current
    const { maxScrollTop, distanceToBottom } = measureScrollDistance(el)
    const previousMaxScroll = refs.lastMaxScrollTop.current
    refs.lastScrollTop.current = currentTop
    refs.lastMaxScrollTop.current = maxScrollTop
    const isProgrammatic =
      refs.programmaticTop.current !== null &&
      Math.abs(currentTop - refs.programmaticTop.current) <= 2
    if (isProgrammatic) {
      refs.programmaticTop.current = null
      return
    }
    markScrolling(el)
    const nextAtBottom = resolveNextAcpAtBottom({
      wasAtBottom: refs.atBottom.current,
      currentTop,
      previousTop,
      maxScrollTop,
      previousMaxScroll,
      distanceToBottom,
      upwardCooldownUntil: refs.upwardIntentUntil.current,
    })
    if (nextAtBottom !== refs.atBottom.current) {
      refs.atBottom.current = nextAtBottom
      setIsAtBottom(nextAtBottom)
    }
    const nextUnread = nextAtBottom ? false : refs.hasUnread.current
    if (nextAtBottom && refs.hasUnread.current) {
      refs.hasUnread.current = false
      setHasUnread(false)
    }
    syncLatestButton(el, nextAtBottom, nextUnread)
  }, [containerRef, markScrolling, refs, setHasUnread, setIsAtBottom, syncLatestButton, visible])
}

function createAcpScrollRefs(): AcpScrollRefs {
  return {
    atBottom: { current: true },
    hasUnread: { current: false },
    showLatestButton: { current: false },
    lastScrollTop: { current: 0 },
    lastMaxScrollTop: { current: 0 },
    upwardIntentUntil: { current: 0 },
    programmaticTop: { current: null },
    programmaticTimer: { current: null },
  }
}

function useAcpLatestButtonSync(refs: AcpScrollRefs) {
  const [showLatestButton, setShowLatestButton] = useState(false)
  const syncLatestButton = useCallback(
    (el: HTMLElement | null, nextAtBottom: boolean, nextHasUnread: boolean) => {
      let nextShown = false
      if (el && el.clientHeight > 0) {
        const { maxScrollTop, distanceToBottom } = measureScrollDistance(el)
        nextShown = shouldShowLatestButton({
          isAtBottom: nextAtBottom,
          hasUnread: nextHasUnread,
          distanceToBottom,
          maxScrollTop,
          currentlyShown: refs.showLatestButton.current,
        })
      }
      if (nextShown !== refs.showLatestButton.current) {
        refs.showLatestButton.current = nextShown
        setShowLatestButton(nextShown)
      }
    },
    [refs],
  )
  return { showLatestButton, setShowLatestButton, syncLatestButton }
}

function useAcpScrollNavigation(input: {
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly refs: AcpScrollRefs
  readonly setIsAtBottom: (value: boolean) => void
  readonly applyProgrammaticScroll: (el: HTMLElement, targetTop: number) => void
  readonly syncLatestButton: (el: HTMLElement | null, atBottom: boolean, unread: boolean) => void
}) {
  const { containerRef, refs, setIsAtBottom, applyProgrammaticScroll, syncLatestButton } = input
  const scrollToOffset = useCallback(
    (targetTop: number) => {
      const el = containerRef.current
      if (!el) return
      const clampedTop = Math.max(
        0,
        Math.min(targetTop, Math.max(0, el.scrollHeight - el.clientHeight)),
      )
      refs.upwardIntentUntil.current = performance.now() + UPWARD_SCROLL_COOLDOWN_MS
      refs.atBottom.current = false
      setIsAtBottom(false)
      applyProgrammaticScroll(el, clampedTop)
      syncLatestButton(el, false, refs.hasUnread.current)
    },
    [applyProgrammaticScroll, containerRef, refs, setIsAtBottom, syncLatestButton],
  )
  const scrollToElement = useCallback(
    (element: HTMLElement) => {
      const el = containerRef.current
      if (!el) return
      const targetTop =
        el.scrollTop + (element.getBoundingClientRect().top - el.getBoundingClientRect().top) - 16
      scrollToOffset(targetTop)
    },
    [containerRef, scrollToOffset],
  )
  return { scrollToOffset, scrollToElement }
}

/** 管理 ACP 消息列表的自动吸底、未读提示与滞回「回到最新」按钮状态。 */
export function useAcpScrollFollow(input: {
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly listRef: RefObject<HTMLOListElement | null>
  readonly tailVersion: string
  readonly visible: boolean
}) {
  const { containerRef, listRef, tailVersion, visible } = input
  const [refs] = useState<AcpScrollRefs>(createAcpScrollRefs)
  const [isAtBottom, setIsAtBottom] = useState(true)
  const [hasUnread, setHasUnread] = useState(false)
  const { showLatestButton, setShowLatestButton, syncLatestButton } = useAcpLatestButtonSync(refs)
  const applyProgrammaticScroll = useAcpProgrammaticScroll(refs)
  const scrollToBottom = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    refs.upwardIntentUntil.current = 0
    applyProgrammaticScroll(el, el.scrollHeight)
    refs.atBottom.current = true
    refs.hasUnread.current = false
    refs.showLatestButton.current = false
    setIsAtBottom(true)
    setHasUnread(false)
    setShowLatestButton(false)
  }, [applyProgrammaticScroll, containerRef, refs, setShowLatestButton])
  const handleScroll = useAcpScrollHandler({
    containerRef,
    visible,
    refs,
    setIsAtBottom,
    setHasUnread,
    syncLatestButton,
  })
  useAcpWheelDetach({ containerRef, refs, setIsAtBottom, syncLatestButton })
  useAcpResizeFollow({
    containerRef,
    listRef,
    visible,
    refs,
    applyProgrammaticScroll,
    scrollToBottom,
    syncLatestButton,
  })
  useAcpTailSync({
    containerRef,
    refs,
    tailVersion,
    visible,
    setHasUnread,
    applyProgrammaticScroll,
    syncLatestButton,
  })
  const { scrollToOffset, scrollToElement } = useAcpScrollNavigation({
    containerRef,
    refs,
    setIsAtBottom,
    applyProgrammaticScroll,
    syncLatestButton,
  })
  const pinToBottom = useCallback(
    (el: HTMLElement) => {
      if (!refs.atBottom.current) return
      applyProgrammaticScroll(el, el.scrollHeight)
      syncLatestButton(el, true, false)
    },
    [applyProgrammaticScroll, refs, syncLatestButton],
  )
  return {
    isAtBottom,
    hasUnread,
    showLatestButton,
    scrollToBottom,
    scrollToOffset,
    scrollToElement,
    pinToBottom,
    adjustScroll: applyProgrammaticScroll,
    handleScroll,
  }
}
