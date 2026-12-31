/**
 * ACP 会话时间轴消息列表：装配轮次过程折叠、连续只读探索聚合、动态行高虚拟化与防回流自动吸底。
 * 运行在 renderer；仅维护自动滚动、展开集合与虚拟窗口，卸载时清理全部定时器与事件监听。
 */
import { ArrowDown } from 'lucide-react'
import { memo, useCallback, useMemo, useRef, useState, type MouseEvent } from 'react'
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import { resolveContextMenuPoint, useContextMenu } from '../../shared/ui/AppContextMenu.tsx'
import { CompactionCard } from '../conversation/CompactionCard.tsx'
import { buildConversationContextMenuItems } from '../conversation/conversation-context-menu.tsx'
import convStyles from '../conversation/ConversationView.module.css'
import {
  useDynamicVirtualList,
  type VirtualItemDescriptor,
} from '../conversation/useDynamicVirtualList.ts'
import { AcpConversationNavigator } from './AcpConversationNavigator.tsx'
import {
  AcpTurnActivity,
  estimateAcpRowHeight,
  flattenAcpEntries,
  renderFlatAcpRow,
  type AcpOpenFileHandler,
} from './AcpMessageRows.tsx'
import { buildAcpDisplayEntries } from './acp-turn-grouping.ts'
import { buildAcpTurnNavModel } from './acp-turn-nav.ts'
import type { AcpTimelineItem } from './acp-types.ts'
import { useAcpScrollFollow } from './useAcpScrollFollow.ts'

const DEFAULT_ROW_GAP = 16
const COMPACT_EVENT_ROW_GAP = 8

function isLatestTurnCompacting(items: readonly AcpTimelineItem[]): boolean {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (item.kind === 'user') {
      return /^\/compact(?:\s|$)/iu.test(item.text.trim())
    }
  }
  return false
}

function findLatestRetryableAcpErrorId(
  items: readonly AcpTimelineItem[],
  running: boolean,
  hasRetryHandler: boolean,
): string | null {
  if (running || !hasRetryHandler) return null
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const candidate = items[index]!
    if (candidate.kind === 'notice' && candidate.tone === 'error') return candidate.id
    if (
      candidate.kind === 'user' ||
      (candidate.kind === 'assistant' && !candidate.streaming && candidate.text.trim() !== '')
    ) {
      return null
    }
  }
  return null
}

function isCompactEventRow(row: ReturnType<typeof flattenAcpEntries>[number]): boolean {
  return (
    row.kind !== 'item' ||
    (row.item.kind !== 'user' && row.item.kind !== 'assistant' && row.item.kind !== 'plan')
  )
}

const ACP_ACTIVE_TOOL_STATUSES = new Set(['in_progress', 'running', 'pending'])

/**
 * 判断当前最新轮次中是否存在仍在运行的思考或工具步骤（含并发工具与等待权限工具）。
 * 仅扫描最后一条用户消息之后的条目，避免末尾被收进停靠栏的纯步骤计划掩盖上方运行中动画。
 */
export function hasActiveAcpStep(items: readonly AcpTimelineItem[]): boolean {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (item.kind === 'user') break
    if (item.kind === 'thought' && item.streaming === true) return true
    if (item.kind === 'tool' && ACP_ACTIVE_TOOL_STATUSES.has(item.status)) return true
  }
  return false
}

function hasPendingTool(items: readonly AcpTimelineItem[]): boolean {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    if (item.kind === 'user') break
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
  const planStamp =
    last?.kind === 'plan'
      ? `${String(last.entries.length)}:${String(last.markdown?.length ?? 0)}:${String(last.updatedAt)}`
      : ''
  return `${String(items.length)}:${last?.id ?? ''}:${String(len)}:${String(userImages)}:${toolStamp}:${planStamp}:${String(running)}`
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

interface AcpMessageListProps {
  readonly sessionKey?: string | null | undefined
  readonly profileId?: string | null | undefined
  readonly engineName?: string | undefined
  readonly parentModelLabel?: string | null | undefined
  readonly projectId?: string | null | undefined
  readonly items: readonly AcpTimelineItem[]
  readonly projectCwd: string
  readonly running: boolean
  readonly visible?: boolean
  readonly onOpenFile?: AcpOpenFileHandler | undefined
  readonly onSendImageToComposer?: ((image: DesktopImageAttachment) => void) | undefined
  readonly onQuoteMessage?: ((quoted: string) => void) | undefined
  readonly onRetryLastTurn?: (() => Promise<boolean> | void) | undefined
  readonly viewportHeightOverride?: number | undefined
}

function useAcpMessageContextMenu(onQuoteMessage: ((quoted: string) => void) | undefined) {
  const { openContextMenu, contextMenuNode } = useContextMenu()
  const handleMessageContextMenu = useCallback(
    (event: MouseEvent<HTMLLIElement>, messageMarkdown: string) => {
      const menuItems = buildConversationContextMenuItems({
        container: event.currentTarget,
        target: event.target,
        messageMarkdown,
        onQuote: onQuoteMessage,
      })
      if (menuItems.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      const point = resolveContextMenuPoint(event)
      openContextMenu({
        x: point.x,
        y: point.y,
        label: 'ACP 消息右键菜单',
        restoreFocusTo: event.currentTarget,
        items: menuItems,
      })
    },
    [onQuoteMessage, openContextMenu],
  )
  return { handleMessageContextMenu, contextMenuNode }
}

function buildAcpVirtualDescriptors(
  flatRows: ReturnType<typeof flattenAcpEntries>,
): readonly VirtualItemDescriptor[] {
  return flatRows.map((row, index) => {
    const nextRow = flatRows[index + 1]
    const gapAfter =
      nextRow !== undefined && isCompactEventRow(row) && isCompactEventRow(nextRow)
        ? COMPACT_EVENT_ROW_GAP
        : DEFAULT_ROW_GAP
    return { key: row.key, estimatedHeight: estimateAcpRowHeight(row), gapAfter }
  })
}

/** 渲染当前 ACP 会话的时间轴条目（含轮次过程折叠、探索聚合与动态虚拟化），停留在底部时平滑跟随。 */
export const AcpMessageList = memo(function AcpMessageList({
  sessionKey = null,
  profileId = null,
  engineName,
  parentModelLabel = null,
  projectId = null,
  items,
  projectCwd,
  running,
  visible = true,
  onOpenFile,
  onSendImageToComposer,
  onQuoteMessage,
  onRetryLastTurn,
  viewportHeightOverride,
}: AcpMessageListProps) {
  const { handleMessageContextMenu, contextMenuNode } = useAcpMessageContextMenu(onQuoteMessage)
  const containerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLOListElement>(null)
  const expandedTurns = useToggleKeySet()
  const expandedExplore = useToggleKeySet()
  const collapsedPlans = useToggleKeySet()
  const last = items.at(-1)
  const tailVersion = buildTailVersion(items, last, running)
  const scroll = useAcpScrollFollow({ containerRef, listRef, tailVersion, visible })

  const displayEntries = useMemo(() => buildAcpDisplayEntries(items, running), [items, running])
  const flatRows = useMemo(
    () => flattenAcpEntries(displayEntries, expandedTurns.keys, expandedExplore.keys),
    [displayEntries, expandedExplore.keys, expandedTurns.keys],
  )
  const turnNav = useMemo(() => buildAcpTurnNavModel(items, flatRows), [flatRows, items])
  const virtualDescriptors = useMemo(() => buildAcpVirtualDescriptors(flatRows), [flatRows])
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
    onRevealScroll: scroll.scrollToOffset,
  })
  const revealTurn = useCallback(
    (turn: number) => {
      const index = turnNav.firstRowIndexByTurn.get(turn)
      if (index === undefined) return false
      virtual.revealIndex(index)
      return true
    },
    [turnNav.firstRowIndexByTurn, virtual],
  )

  const waitingPermission = running && hasPendingTool(items)
  const assistantStreaming = last?.kind === 'assistant' && last.streaming && running
  const hasActiveStep = running && hasActiveAcpStep(items)
  const compactingTurn = running && !assistantStreaming && isLatestTurnCompacting(items)
  const latestRetryableErrorId = useMemo(
    () => findLatestRetryableAcpErrorId(items, running, onRetryLastTurn !== undefined),
    [items, onRetryLastTurn, running],
  )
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
      {scroll.showLatestButton && (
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
              turn: turnNav.rowTurns.get(row.key),
              sessionId: sessionKey,
              profileId,
              engineName,
              parentModelLabel,
              projectId,
              projectCwd,
              running: running && visible,
              onToggleTurn: expandedTurns.toggle,
              onToggleExplore: expandedExplore.toggle,
              collapsedPlanIds: collapsedPlans.keys,
              onTogglePlan: collapsedPlans.toggle,
              onOpenFile,
              onSendImageToComposer,
              onMessageContextMenu: handleMessageContextMenu,
              canRetryError:
                row.kind === 'item' &&
                row.item.kind === 'notice' &&
                row.item.id === latestRetryableErrorId,
              onRetryLastTurn,
            }),
          )}
          {running && !assistantStreaming && compactingTurn && (
            <li className={convStyles.eventRow} data-row-status="active">
              <CompactionCard status="running" summary="正在压缩会话上下文…" details={null} />
            </li>
          )}
          {running && !assistantStreaming && !compactingTurn && (
            <AcpTurnActivity
              running={running}
              waitingPermission={waitingPermission}
              hasActiveStep={hasActiveStep}
              visible={visible}
            />
          )}
        </ol>
      </div>
      <AcpConversationNavigator
        key={sessionKey ?? 'acp'}
        marks={turnNav.marks}
        scrollRef={containerRef}
        isAtBottom={scroll.isAtBottom}
        running={running}
        onJump={scroll.scrollToElement}
        onRevealTurn={revealTurn}
      />
      {contextMenuNode}
    </div>
  )
})
