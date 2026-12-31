import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
  type UIEventHandler,
} from 'react'
import {
  MIN_SCROLLABLE_OVERFLOW,
  isLayoutShrinkClamp,
  measureScrollDistance,
  shouldShowLatestButton,
} from './scroll-follow-policy.ts'
import { useScrollActivityFlag } from './useScrollActivityFlag.ts'

const DEFAULT_BOTTOM_THRESHOLD = 32
const READING_ANCHOR_IDLE_MS = 160
const UNINITIALIZED_SESSION = Symbol('uninitialized-session')

export interface ConversationScrollPosition {
  scrollTop: number
  anchorSeq: string | undefined
  anchorTop: number
  atBottom: boolean
}

export interface ConversationScrollOptions {
  /** 当前会话身份；首次进入定位最新，再次进入恢复阅读位置。 */
  readonly sessionKey: string | null
  readonly positions?: Map<string, ConversationScrollPosition>
  /** 最早内容的稳定版本，例如第一条原始事件的 seq。 */
  readonly headVersion: unknown
  /** 最新内容的稳定版本；只有尾部内容真正变化时才应改变。 */
  readonly tailVersion: unknown
  /** 距离滚动底部多少像素仍视为“位于最新处”。 */
  readonly bottomThreshold?: number
}

export interface ConversationScrollController {
  /** 必须挂到真正拥有 overflow 的滚动容器。 */
  readonly scrollRef: RefObject<HTMLElement | null>
  /** 挂到同一个滚动容器，用来识别读者是否离开最新位置。 */
  readonly onScroll: UIEventHandler<HTMLElement>
  readonly isAtBottom: boolean
  readonly hasUnread: boolean
  /** 是否应展示「回到最新」悬浮按钮（经过非溢出保护与双阈值滞回，避免贴底误显）。 */
  readonly showLatestButton: boolean
  /** 显式返回最新内容，同时清除未读标记。 */
  readonly scrollToBottom: () => void
  /** 仅当实时 ref 仍处于吸底跟随时才贴底，避免覆盖刚恢复的非吸底会话阅读位。 */
  readonly pinToBottomIfFollowing: () => void
  /** 同步滚动到目标像素偏移并立即更新吸底态，供虚拟列表轮次导航使用。 */
  readonly scrollToOffset: (targetTop: number) => void
  /** 由虚拟列表锚点补偿调用的程序化滚动写入，避免误判为用户主动滚回底部。 */
  readonly adjustScroll: (element: HTMLElement, nextScrollTop: number) => void
  readonly scrollToElement: (element: HTMLElement) => void
  /**
   * 在请求更早历史前调用。若传入当前可见的稳定消息节点，前插后会优先保持该节点；
   * 节点不可用时退回到滚动高度差补偿。
   */
  readonly capturePrependAnchor: (anchor?: HTMLElement | null) => void
  /** 更早历史请求失败或没有改变 headVersion 时，丢弃待恢复锚点。 */
  readonly cancelPrependAnchor: () => void
}

interface PendingPrependAnchor {
  readonly headVersion: unknown
  readonly element: HTMLElement | null
  readonly elementTop: number | null
  readonly scrollHeight: number
  readonly scrollTop: number
}

function normalizedThreshold(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_BOTTOM_THRESHOLD
}

function bottomOffset(element: HTMLElement): number {
  return Math.max(0, element.scrollHeight - element.clientHeight)
}

function nearBottom(element: HTMLElement, threshold: number): boolean {
  return bottomOffset(element) - element.scrollTop <= threshold
}

function findFirstVisibleRow(
  rows: NodeListOf<HTMLElement>,
  thresholdTop: number,
): HTMLElement | undefined {
  let low = 0
  let high = rows.length - 1
  let found: HTMLElement | undefined
  while (low <= high) {
    const mid = (low + high) >> 1
    const row = rows[mid]!
    if (row.getBoundingClientRect().bottom > thresholdTop) {
      found = row
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  return found
}

function relativeTop(element: HTMLElement, scrollport: HTMLElement): number {
  return element.getBoundingClientRect().top - scrollport.getBoundingClientRect().top
}

/**
 * 管理顺序会话列表的滚动约定：首次进入吸底、只在读者仍位于底部时跟随尾部、
 * 离底后累计一个未读提示，并在向列表头部前插历史时保持阅读位置。
 */
export function useConversationScroll({
  sessionKey,
  headVersion,
  tailVersion,
  bottomThreshold,
  positions,
}: ConversationScrollOptions): ConversationScrollController {
  const threshold = normalizedThreshold(bottomThreshold)
  const scrollRef = useRef<HTMLElement>(null)
  const mountedScrollportRef = useRef<HTMLElement | null>(null)
  const sessionRef = useRef<string | null | typeof UNINITIALIZED_SESSION>(UNINITIALIZED_SESSION)
  const tailVersionRef = useRef<unknown>(tailVersion)
  const initialSaved = sessionKey === null ? undefined : positions?.get(sessionKey)
  const initialAtBottom = initialSaved === undefined ? true : initialSaved.atBottom
  const atBottomRef = useRef(initialAtBottom)
  const lastScrollTopRef = useRef(0)
  const lastBottomOffsetRef = useRef(0)
  const pendingPrependRef = useRef<PendingPrependAnchor | null>(null)
  const readingAnchorRef = useRef<{ element: HTMLElement; top: number; width: number } | null>(null)
  const readingAnchorTimerRef = useRef<number | null>(null)
  const programmaticScrollTopRef = useRef<number | null>(null)
  const programmaticResetTimerRef = useRef<number | null>(null)
  const [isAtBottom, setIsAtBottom] = useState(initialAtBottom)
  const [hasUnread, setHasUnread] = useState(false)
  const [showLatestButton, setShowLatestButton] = useState(false)
  const hasUnreadRef = useRef(false)
  const showLatestButtonRef = useRef(false)
  const markScrolling = useScrollActivityFlag()

  const syncLatestButton = useCallback(
    (element: HTMLElement | null, nextAtBottom: boolean, nextHasUnread: boolean) => {
      const nextShown =
        element === null || element.clientHeight <= 0
          ? false
          : (() => {
              const { maxScrollTop, distanceToBottom } = measureScrollDistance(element)
              return shouldShowLatestButton({
                isAtBottom: nextAtBottom,
                hasUnread: nextHasUnread,
                distanceToBottom,
                maxScrollTop,
                currentlyShown: showLatestButtonRef.current,
                hideThreshold: threshold,
              })
            })()
      if (nextShown !== showLatestButtonRef.current) {
        showLatestButtonRef.current = nextShown
        setShowLatestButton(nextShown)
      }
    },
    [threshold],
  )

  const applyProgrammaticScroll = useCallback((element: HTMLElement, targetTop: number) => {
    element.scrollTop = targetTop
    lastScrollTopRef.current = element.scrollTop
    lastBottomOffsetRef.current = bottomOffset(element)
    programmaticScrollTopRef.current = element.scrollTop
    if (programmaticResetTimerRef.current !== null) {
      window.clearTimeout(programmaticResetTimerRef.current)
    }
    programmaticResetTimerRef.current = window.setTimeout(() => {
      programmaticScrollTopRef.current = null
      programmaticResetTimerRef.current = null
    }, 80)
  }, [])

  const cancelPendingReadingAnchor = useCallback(() => {
    if (readingAnchorTimerRef.current !== null) {
      window.clearTimeout(readingAnchorTimerRef.current)
      readingAnchorTimerRef.current = null
    }
  }, [])

  useEffect(
    () => () => {
      if (programmaticResetTimerRef.current !== null) {
        window.clearTimeout(programmaticResetTimerRef.current)
        programmaticResetTimerRef.current = null
      }
      cancelPendingReadingAnchor()
    },
    [cancelPendingReadingAnchor],
  )

  const scrollToBottom = useCallback(() => {
    const element = scrollRef.current
    if (element === null) return
    cancelPendingReadingAnchor()
    readingAnchorRef.current = null
    pendingPrependRef.current = null
    const bottom = bottomOffset(element)
    applyProgrammaticScroll(element, bottom)
    lastScrollTopRef.current = element.scrollTop
    lastBottomOffsetRef.current = bottom
    atBottomRef.current = true
    hasUnreadRef.current = false
    showLatestButtonRef.current = false
    setIsAtBottom(true)
    setHasUnread(false)
    setShowLatestButton(false)
    if (sessionKey !== null)
      positions?.set(sessionKey, {
        scrollTop: element.scrollTop,
        anchorSeq: undefined,
        anchorTop: 0,
        atBottom: true,
      })
  }, [applyProgrammaticScroll, positions, sessionKey])

  const pinToBottomIfFollowing = useCallback(() => {
    if (!atBottomRef.current) return
    scrollToBottom()
  }, [scrollToBottom])

  const capturePrependAnchor = useCallback(
    (anchor?: HTMLElement | null) => {
      const scrollport = scrollRef.current
      if (scrollport === null) return
      const usableAnchor =
        anchor !== undefined && anchor !== null && scrollport.contains(anchor) ? anchor : null
      pendingPrependRef.current = {
        headVersion,
        element: usableAnchor,
        elementTop: usableAnchor === null ? null : relativeTop(usableAnchor, scrollport),
        scrollHeight: scrollport.scrollHeight,
        scrollTop: scrollport.scrollTop,
      }
    },
    [headVersion],
  )

  const cancelPrependAnchor = useCallback(() => {
    pendingPrependRef.current = null
  }, [])

  const rememberReadingAnchor = useCallback(() => {
    const port = scrollRef.current
    if (port === null) return
    // 吸底跟随态无需遍历长列表读取 DOM 矩形，避免流式换行时每帧 O(N) 强制回流。
    if (atBottomRef.current) {
      readingAnchorRef.current = null
      if (sessionKey !== null && sessionRef.current === sessionKey) {
        positions?.set(sessionKey, {
          scrollTop: port.scrollTop,
          anchorSeq: undefined,
          anchorTop: 0,
          atBottom: true,
        })
      }
      return
    }
    const portTop = port.getBoundingClientRect().top
    const rows = port.querySelectorAll<HTMLElement>('[data-conversation-seq]')
    const element = findFirstVisibleRow(rows, portTop + 64)
    const offsetTop = element === undefined ? 0 : element.getBoundingClientRect().top - portTop
    readingAnchorRef.current =
      element === undefined
        ? null
        : {
            element,
            top: offsetTop,
            width: port.querySelector('ol')?.getBoundingClientRect().width ?? 0,
          }
    if (sessionKey !== null && sessionRef.current === sessionKey) {
      positions?.set(sessionKey, {
        scrollTop: port.scrollTop,
        anchorSeq: element?.dataset.conversationSeq,
        anchorTop: offsetTop,
        atBottom: false,
      })
    }
  }, [positions, sessionKey])

  const scheduleRememberReadingAnchor = useCallback(() => {
    cancelPendingReadingAnchor()
    readingAnchorTimerRef.current = window.setTimeout(() => {
      readingAnchorTimerRef.current = null
      rememberReadingAnchor()
    }, READING_ANCHOR_IDLE_MS)
  }, [cancelPendingReadingAnchor, rememberReadingAnchor])

  const onScroll = useCallback<UIEventHandler<HTMLElement>>(() => {
    const element = scrollRef.current
    if (element === null) return
    const currentScrollTop = element.scrollTop
    // 程序自动吸底或虚拟化锚点补偿触发的 scroll 不写入 data-scrolling，也不改变吸底意图。
    const isProgrammatic =
      programmaticScrollTopRef.current !== null &&
      Math.abs(currentScrollTop - programmaticScrollTopRef.current) <= 2
    if (isProgrammatic) {
      programmaticScrollTopRef.current = null
      lastScrollTopRef.current = currentScrollTop
      lastBottomOffsetRef.current = bottomOffset(element)
      return
    }
    // 先完成本帧全部几何读取，再写入 data-scrolling 属性，避免写后即读引发强制同步回流。
    const pending = pendingPrependRef.current
    if (pending !== null) {
      const anchoredElement = pending.element
      const usableAnchor =
        anchoredElement !== null && element.contains(anchoredElement) ? anchoredElement : null
      pendingPrependRef.current = {
        ...pending,
        element: usableAnchor,
        elementTop: usableAnchor === null ? null : relativeTop(usableAnchor, element),
        scrollHeight: element.scrollHeight,
        scrollTop: currentScrollTop,
      }
    }
    // 侧栏展开等连续宽度动画会在异步 scroll 事件到达前拉高 scrollHeight；
    // 只要此前已在可滚动底部且 scrollTop 未向上回退，保持吸底并交由 ResizeObserver 继续贴底。
    const { maxScrollTop: currentBottom, distanceToBottom } = measureScrollDistance(element)
    const previousBottom = lastBottomOffsetRef.current
    const previousScrollTop = lastScrollTopRef.current
    lastBottomOffsetRef.current = currentBottom
    lastScrollTopRef.current = currentScrollTop
    const clampedByShrink = isLayoutShrinkClamp({
      currentMaxScroll: currentBottom,
      previousMaxScroll: previousBottom,
      distanceToBottom,
      threshold,
    })
    const movedUp = !clampedByShrink && currentScrollTop < previousScrollTop - 0.5
    const stillFollowingExpandingBottom =
      atBottomRef.current &&
      previousBottom > 0 &&
      currentBottom > previousBottom &&
      currentScrollTop >= previousScrollTop - 2
    let nextAtBottom: boolean
    if (currentBottom <= MIN_SCROLLABLE_OVERFLOW) {
      nextAtBottom = true
    } else if (movedUp) {
      nextAtBottom = false
    } else {
      nextAtBottom = distanceToBottom <= threshold || stillFollowingExpandingBottom
    }
    atBottomRef.current = nextAtBottom
    setIsAtBottom(nextAtBottom)
    const nextUnread = nextAtBottom ? false : hasUnreadRef.current
    if (nextAtBottom) {
      hasUnreadRef.current = false
      setHasUnread(false)
    }
    syncLatestButton(element, nextAtBottom, nextUnread)
    markScrolling(element)
    // 滚动热路径仅保存标量滚动位，DOM 节点阅读锚点延后至滚动静止后采集，避免每帧 querySelectorAll + 强制回流。
    if (sessionKey !== null && sessionRef.current === sessionKey) {
      positions?.set(sessionKey, {
        scrollTop: currentScrollTop,
        anchorSeq: undefined,
        anchorTop: 0,
        atBottom: nextAtBottom,
      })
    }
    if (nextAtBottom) {
      cancelPendingReadingAnchor()
      readingAnchorRef.current = null
    } else {
      scheduleRememberReadingAnchor()
    }
  }, [
    cancelPendingReadingAnchor,
    markScrolling,
    positions,
    scheduleRememberReadingAnchor,
    sessionKey,
    syncLatestButton,
    threshold,
  ])

  const scrollToElement = useCallback(
    (target: HTMLElement) => {
      const port = scrollRef.current
      if (port === null || !port.contains(target)) return
      pendingPrependRef.current = null
      port.scrollTop += relativeTop(target, port) - 28
      lastScrollTopRef.current = port.scrollTop
      lastBottomOffsetRef.current = bottomOffset(port)
      const nextAtBottom = nearBottom(port, threshold)
      atBottomRef.current = nextAtBottom
      setIsAtBottom(nextAtBottom)
      const nextUnread = nextAtBottom ? false : hasUnreadRef.current
      if (nextAtBottom) {
        hasUnreadRef.current = false
        setHasUnread(false)
      }
      syncLatestButton(port, nextAtBottom, nextUnread)
      rememberReadingAnchor()
    },
    [threshold, rememberReadingAnchor, syncLatestButton],
  )

  const scrollToOffset = useCallback(
    (targetTop: number) => {
      const port = scrollRef.current
      if (port === null) return
      pendingPrependRef.current = null
      applyProgrammaticScroll(port, Math.max(0, targetTop))
      const nextAtBottom = nearBottom(port, threshold)
      atBottomRef.current = nextAtBottom
      setIsAtBottom(nextAtBottom)
      const nextUnread = nextAtBottom ? false : hasUnreadRef.current
      if (nextAtBottom) {
        hasUnreadRef.current = false
        setHasUnread(false)
      }
      syncLatestButton(port, nextAtBottom, nextUnread)
      rememberReadingAnchor()
    },
    [applyProgrammaticScroll, threshold, rememberReadingAnchor, syncLatestButton],
  )

  // 宽度变化会重新排版整段历史；离底时保留可见消息的位置，吸底时继续跟随最新。
  // loading 或空状态占位切换会让滚动节点晚于 headVersion 挂载，每次提交核对实际 DOM 引用以免漏绑观察器。
  const observerRef = useRef<ResizeObserver | null>(null)
  const observedPortRef = useRef<HTMLElement | null>(null)
  const observedListRef = useRef<HTMLElement | null>(null)
  const lastObservedWidthRef = useRef(0)
  const scrollToBottomRef = useRef(scrollToBottom)
  scrollToBottomRef.current = scrollToBottom
  const rememberReadingAnchorRef = useRef(rememberReadingAnchor)
  rememberReadingAnchorRef.current = rememberReadingAnchor
  const syncLatestButtonRef = useRef(syncLatestButton)
  syncLatestButtonRef.current = syncLatestButton
  useEffect(
    () => () => {
      observerRef.current?.disconnect()
      observerRef.current = null
      observedPortRef.current = null
      observedListRef.current = null
    },
    [],
  )

  // 每次提交后核对版本，而不是依赖某个加载布尔值；这样 loading 占位导致滚动节点
  // 重新挂载时，首次可用的真实节点仍会执行会话吸底。
  useLayoutEffect(() => {
    const scrollport = scrollRef.current
    if (scrollport === null) {
      if (observedPortRef.current !== null) {
        observerRef.current?.disconnect()
        observedPortRef.current = null
        observedListRef.current = null
      }
      return
    }
    const list = scrollport.querySelector<HTMLElement>('ol')
    if (
      typeof ResizeObserver !== 'undefined' &&
      (observedPortRef.current !== scrollport || observedListRef.current !== list)
    ) {
      observerRef.current?.disconnect()
      lastObservedWidthRef.current = list?.getBoundingClientRect().width ?? scrollport.clientWidth
      const observer = new ResizeObserver(() => {
        const port = scrollRef.current
        if (port === null || port.clientHeight <= 0 || pendingPrependRef.current !== null) return
        if (atBottomRef.current) {
          scrollToBottomRef.current()
          return
        }
        const currentWidth =
          port.querySelector('ol')?.getBoundingClientRect().width ?? port.clientWidth
        if (Math.abs(currentWidth - lastObservedWidthRef.current) >= 0.5) {
          lastObservedWidthRef.current = currentWidth
          const anchor = readingAnchorRef.current
          if (anchor && port.contains(anchor.element) && anchor.width !== currentWidth) {
            port.scrollTop += relativeTop(anchor.element, port) - anchor.top
          }
          rememberReadingAnchorRef.current()
        }
        const { maxScrollTop } = measureScrollDistance(port)
        lastBottomOffsetRef.current = maxScrollTop
        lastScrollTopRef.current = port.scrollTop
        if (maxScrollTop <= MIN_SCROLLABLE_OVERFLOW) {
          scrollToBottomRef.current()
          return
        }
        syncLatestButtonRef.current(port, false, hasUnreadRef.current)
      })
      observer.observe(scrollport)
      if (list !== null) observer.observe(list)
      observerRef.current = observer
      observedPortRef.current = scrollport
      observedListRef.current = list
      rememberReadingAnchor()
    }

    const scrollportChanged = mountedScrollportRef.current !== scrollport
    const firstMount = sessionRef.current === UNINITIALIZED_SESSION
    const sessionChanged = !firstMount && !Object.is(sessionRef.current, sessionKey)
    if (scrollportChanged || firstMount || sessionChanged) {
      cancelPendingReadingAnchor()
      mountedScrollportRef.current = scrollport
      sessionRef.current = sessionKey
      tailVersionRef.current = tailVersion
      pendingPrependRef.current = null
      const saved = sessionKey === null ? undefined : positions?.get(sessionKey)
      if (saved !== undefined && !saved.atBottom) {
        applyProgrammaticScroll(scrollport, saved.scrollTop)
        const anchor = [
          ...scrollport.querySelectorAll<HTMLElement>('[data-conversation-seq]'),
        ].find(element => element.dataset.conversationSeq === saved.anchorSeq)
        if (anchor !== undefined) {
          applyProgrammaticScroll(
            scrollport,
            scrollport.scrollTop + relativeTop(anchor, scrollport) - saved.anchorTop,
          )
        }
        atBottomRef.current = false
        hasUnreadRef.current = false
        setIsAtBottom(false)
        setHasUnread(false)
        syncLatestButton(scrollport, false, false)
        if (anchor !== undefined || saved.anchorSeq === undefined) {
          rememberReadingAnchor()
        }
      } else scrollToBottom()
      return
    }

    const pending = pendingPrependRef.current
    if (pending !== null && !Object.is(pending.headVersion, headVersion)) {
      const anchoredElement = pending.element
      const nextTop =
        anchoredElement !== null &&
        scrollport.contains(anchoredElement) &&
        pending.elementTop !== null
          ? scrollport.scrollTop + relativeTop(anchoredElement, scrollport) - pending.elementTop
          : pending.scrollTop + (scrollport.scrollHeight - pending.scrollHeight)
      applyProgrammaticScroll(scrollport, nextTop)
      pendingPrependRef.current = null
      const nextAtBottom = nearBottom(scrollport, threshold)
      atBottomRef.current = nextAtBottom
      setIsAtBottom(nextAtBottom)
      syncLatestButton(scrollport, nextAtBottom, hasUnreadRef.current)
    }

    const tailChanged = !Object.is(tailVersionRef.current, tailVersion)
    tailVersionRef.current = tailVersion
    if (!tailChanged) return

    if (atBottomRef.current) {
      scrollToBottom()
    } else {
      hasUnreadRef.current = true
      setHasUnread(true)
      syncLatestButton(scrollport, false, true)
    }
  })

  const sessionSwitchPending =
    sessionRef.current !== UNINITIALIZED_SESSION && !Object.is(sessionRef.current, sessionKey)
  const reportedAtBottom = sessionSwitchPending
    ? sessionKey === null || (positions?.get(sessionKey)?.atBottom ?? true)
    : isAtBottom

  return {
    scrollRef,
    onScroll,
    isAtBottom: reportedAtBottom,
    hasUnread,
    showLatestButton: sessionSwitchPending ? false : showLatestButton,
    scrollToBottom,
    pinToBottomIfFollowing,
    scrollToOffset,
    adjustScroll: applyProgrammaticScroll,
    scrollToElement,
    capturePrependAnchor,
    cancelPrependAnchor,
  }
}
