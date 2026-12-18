/**
 * ACP 会话时间轴消息列表：装配轮次过程折叠、连续只读探索聚合、动态行高虚拟化与防回流自动吸底。
 * 运行在 renderer；仅维护自动滚动、展开集合与虚拟窗口，卸载时清理全部定时器与事件监听。
 */
import { ArrowDown } from 'lucide-react'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import convStyles from '../conversation/ConversationView.module.css'
import {
  useDynamicVirtualList,
  type VirtualItemDescriptor,
} from '../conversation/useDynamicVirtualList.ts'
import { useScrollActivityFlag } from '../conversation/useScrollActivityFlag.ts'
import {
  AcpTurnActivity,
  estimateAcpRowHeight,
  flattenAcpEntries,
  renderFlatAcpRow,
  type AcpOpenFileHandler,
} from './AcpMessageRows.tsx'
import { buildAcpDisplayEntries } from './acp-turn-grouping.ts'
import type { AcpTimelineItem } from './acp-types.ts'

const ACP_BOTTOM_THRESHOLD = 36
const UPWARD_SCROLL_COOLDOWN_MS = 260
const DEFAULT_ROW_GAP = 16
const COMPACT_EVENT_ROW_GAP = 5

function isCompactEventRow(row: ReturnType<typeof flattenAcpEntries>[number]): boolean {
  return row.kind !== 'item' || (row.item.kind !== 'user' && row.item.kind !== 'assistant')
}

function hasPendingTool(items: readonly AcpTimelineItem[]): boolean {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (item.kind === 'tool' && item.status === 'pending') return true
  }
  return false
}

function buildTailVersion(
  items: readonly AcpTimelineItem[],
  last: AcpTimelineItem | undefined,
  running: boolean,
): string {
  const len = last?.kind === 'assistant' || last?.kind === 'thought' ? last.text.length : 0
  const userImages = last?.kind === 'user' ? (last.images?.length ?? 0) : 0
  const toolStamp = last?.kind === 'tool' ? `${last.status}:${String(last.updatedAt)}` : ''
  return `${String(items.length)}:${last?.id ?? ''}:${String(len)}:${String(userImages)}:${toolStamp}:${String(running)}`
}

function useToggleKeySet() {
  const [keys, setKeys] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = useCallback((key: string) => {
    setKeys(current => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  return { keys, toggle }
}

function useAcpScrollFollow(input: {
  readonly containerRef: RefObject<HTMLDivElement | null>
  readonly tailVersion: string
  readonly visible: boolean
}) {
  const { containerRef, tailVersion, visible } = input
  const atBottomRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const upwardIntentUntilRef = useRef(0)
  const programmaticScrollTopRef = useRef<number | null>(null)
  const programmaticResetTimerRef = useRef<number | null>(null)
  const prevTailRef = useRef(tailVersion)
  const [isAtBottom, setIsAtBottom] = useState(true)
  const [hasUnread, setHasUnread] = useState(false)
  const markScrolling = useScrollActivityFlag()

  const applyProgrammaticScroll = useCallback((el: HTMLElement, targetTop: number) => {
    el.scrollTop = targetTop
    lastScrollTopRef.current = el.scrollTop
    programmaticScrollTopRef.current = el.scrollTop
    if (programmaticResetTimerRef.current !== null) {
      window.clearTimeout(programmaticResetTimerRef.current)
    }
    programmaticResetTimerRef.current = window.setTimeout(() => {
      programmaticScrollTopRef.current = null
      programmaticResetTimerRef.current = null
    }, 80)
  }, [])

  useEffect(
    () => () => {
      if (programmaticResetTimerRef.current !== null) {
        window.clearTimeout(programmaticResetTimerRef.current)
        programmaticResetTimerRef.current = null
      }
    },
    [],
  )

  const scrollToBottom = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    upwardIntentUntilRef.current = 0
    applyProgrammaticScroll(el, el.scrollHeight)
    atBottomRef.current = true
    setIsAtBottom(true)
    setHasUnread(false)
  }, [applyProgrammaticScroll, containerRef])

  const handleScroll = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    const currentTop = el.scrollTop
    const previousTop = lastScrollTopRef.current
    lastScrollTopRef.current = currentTop
    // 忽略程序自动追底与虚拟化锚点补偿引发的 scroll，避免反复切回吸底态或触发样式重算。
    const isProgrammatic =
      programmaticScrollTopRef.current !== null &&
      Math.abs(currentTop - programmaticScrollTopRef.current) <= 2
    if (isProgrammatic) {
      programmaticScrollTopRef.current = null
      return
    }
    markScrolling(el)
    const distanceToBottom = el.scrollHeight - currentTop - el.clientHeight
    const movedUp = currentTop < previousTop - 0.5
    const movedDown = currentTop > previousTop + 0.5
    let nextAtBottom: boolean
    if (movedUp) {
      // 用户向上滚动时即使仍处于 36px 底部缓冲区内也绝不重新吸底，防止与平滑滚轮拉锯。
      nextAtBottom = false
    } else if (!atBottomRef.current) {
      nextAtBottom =
        movedDown &&
        distanceToBottom <= ACP_BOTTOM_THRESHOLD &&
        performance.now() >= upwardIntentUntilRef.current
    } else {
      nextAtBottom = distanceToBottom <= ACP_BOTTOM_THRESHOLD
    }
    if (nextAtBottom !== atBottomRef.current) {
      atBottomRef.current = nextAtBottom
      setIsAtBottom(nextAtBottom)
    }
    if (nextAtBottom) setHasUnread(false)
  }, [containerRef, markScrolling])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    // 上滚手势一触发即刻解除吸底并设置短暂冷却，防止 Windows 平滑滚轮首帧未出 36px 阈值被拉回底部。
    const onWheel = (event: WheelEvent): void => {
      if (event.deltaY > 0) {
        upwardIntentUntilRef.current = 0
        return
      }
      if (event.deltaY >= 0 || el.scrollHeight <= el.clientHeight + 2) return
      upwardIntentUntilRef.current = performance.now() + UPWARD_SCROLL_COOLDOWN_MS
      if (!atBottomRef.current) return
      atBottomRef.current = false
      setIsAtBottom(false)
    }
    el.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      el.removeEventListener('wheel', onWheel)
    }
  }, [containerRef])

  const pinToBottom = useCallback(
    (el: HTMLElement) => {
      // 二次校验实时 ref，防止用户在 React 提交间隙已开始上滚却仍被旧的 pinTail 帧拉回底部。
      if (!atBottomRef.current) return
      applyProgrammaticScroll(el, el.scrollHeight)
    },
    [applyProgrammaticScroll],
  )

  useLayoutEffect(() => {
    const changed = prevTailRef.current !== tailVersion
    prevTailRef.current = tailVersion
    if (!visible) return
    // 用户离底阅读时完全不触碰 scrollHeight/clientHeight，消除滚动期间的强制同步回流。
    if (!atBottomRef.current) {
      if (changed) setHasUnread(true)
      return
    }
    const el = containerRef.current
    if (el) applyProgrammaticScroll(el, el.scrollHeight)
  }, [applyProgrammaticScroll, containerRef, tailVersion, visible])

  return {
    isAtBottom,
    hasUnread,
    scrollToBottom,
    pinToBottom,
    adjustScroll: applyProgrammaticScroll,
    handleScroll,
  }
}

/** 渲染当前 ACP 会话的时间轴条目（含轮次过程折叠、探索聚合与动态虚拟化），停留在底部时平滑跟随。 */
export const AcpMessageList = memo(function AcpMessageList({
  sessionKey = null,
  profileId = null,
  items,
  projectCwd,
  running,
  visible = true,
  onOpenFile,
  viewportHeightOverride,
}: {
  readonly sessionKey?: string | null | undefined
  readonly profileId?: string | null | undefined
  readonly items: readonly AcpTimelineItem[]
  readonly projectCwd: string
  readonly running: boolean
  readonly visible?: boolean
  readonly onOpenFile?: AcpOpenFileHandler | undefined
  readonly viewportHeightOverride?: number | undefined
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLOListElement>(null)
  const expandedTurns = useToggleKeySet()
  const expandedExplore = useToggleKeySet()
  const last = items.at(-1)
  const tailVersion = buildTailVersion(items, last, running)
  const scroll = useAcpScrollFollow({ containerRef, tailVersion, visible })

  const displayEntries = useMemo(() => buildAcpDisplayEntries(items, running), [items, running])
  const flatRows = useMemo(
    () => flattenAcpEntries(displayEntries, expandedTurns.keys, expandedExplore.keys),
    [displayEntries, expandedExplore.keys, expandedTurns.keys],
  )
  const virtualDescriptors = useMemo<readonly VirtualItemDescriptor[]>(
    () =>
      flatRows.map((row, index) => {
        const nextRow = flatRows[index + 1]
        const gapAfter =
          nextRow !== undefined && isCompactEventRow(row) && isCompactEventRow(nextRow)
            ? COMPACT_EVENT_ROW_GAP
            : DEFAULT_ROW_GAP
        return { key: row.key, estimatedHeight: estimateAcpRowHeight(row), gapAfter }
      }),
    [flatRows],
  )
  const virtual = useDynamicVirtualList({
    containerRef,
    listRef,
    items: virtualDescriptors,
    sessionKey,
    pinTail: scroll.isAtBottom,
    visible,
    viewportHeightOverride,
    onPinBottom: scroll.pinToBottom,
    onAdjustScroll: scroll.adjustScroll,
  })

  const waitingPermission = running && hasPendingTool(items)
  const assistantStreaming = last?.kind === 'assistant' && last.streaming && running
  const visibleRows = virtual.virtualized
    ? flatRows.slice(virtual.startIndex, virtual.endIndex)
    : flatRows
  const listStyle = virtual.virtualized
    ? {
        paddingTop: `${String(virtual.paddingTop)}px`,
        paddingBottom: `${String(virtual.paddingBottom)}px`,
      }
    : undefined

  return (
    <div className={convStyles.content}>
      {!scroll.isAtBottom && (
        <button className={convStyles.latestButton} type="button" onClick={scroll.scrollToBottom}>
          <ArrowDown size={14} aria-hidden="true" />
          {scroll.hasUnread ? '有新内容，回到最新' : '回到最新'}
        </button>
      )}
      <div
        className={`workspace-view ${convStyles.view} acp-messages`}
        ref={containerRef}
        role="log"
        aria-label="ACP 会话对话"
        data-following-latest={String(scroll.isAtBottom)}
        data-virtualized={virtual.virtualized ? 'true' : undefined}
        onScroll={scroll.handleScroll}
      >
        <ol ref={listRef} className={convStyles.list} style={listStyle}>
          {visibleRows.map(row =>
            renderFlatAcpRow({
              row,
              sessionId: sessionKey,
              profileId,
              projectCwd,
              running: running && visible,
              onToggleTurn: expandedTurns.toggle,
              onToggleExplore: expandedExplore.toggle,
              onOpenFile,
            }),
          )}
          {running && !assistantStreaming && (
            <AcpTurnActivity
              running={running}
              waitingPermission={waitingPermission}
              visible={visible}
            />
          )}
        </ol>
      </div>
    </div>
  )
})
