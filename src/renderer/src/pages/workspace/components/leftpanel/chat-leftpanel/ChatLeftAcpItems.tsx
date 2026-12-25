/**
 * 对话左栏内嵌的 ACP 会话行、删除确认弹窗与项目内时间序混排工具。
 * 运行在 renderer；仅接收来自 `ChatLeftPanel` 的只读快照与回调，不持有独立后台订阅。
 */
import { Tooltip } from 'antd'
import { ArrowUpRight, Copy, Ellipsis, Pin, PinOff, Trash2 } from 'lucide-react'
import { memo, useRef, useState, type DragEvent } from 'react'
import {
  projectContainsPath,
  WORK_PROJECT_ID,
  type ProjectSummary,
} from '../../../../../domain/project.ts'
import { relativeTime, type SessionSummary } from '../../../../../domain/session.ts'
import type { AcpLiveSessionMeta } from '../../../../../features/acp/acp-session-store.ts'
import type { AcpHistorySessionItem } from '../../../../../features/acp/acp-types.ts'
import { writeClipboard } from '../../../../../features/conversation/clipboard.ts'
import { useOptionalSessionHandoff } from '../../../../../features/session-handoff/SessionHandoffProvider.tsx'
import { AnchoredMenu } from '../../../../../shared/ui/AnchoredMenu.tsx'
import {
  resolveContextMenuPoint,
  useContextMenu,
  type ContextMenuEntry,
} from '../../../../../shared/ui/AppContextMenu.tsx'
import { SessionRunningIndicator } from '../../../../../shared/ui/SessionRunningIndicator.tsx'
import { AcpDeleteSessionDialog, type AcpDeleteTarget } from './AcpDeleteSessionDialog.tsx'

export { AcpDeleteSessionDialog, type AcpDeleteTarget }

/** 归一化后的单条 ACP 侧栏会话条目（活动态与历史态统一呈现）。 */
export type AcpUnifiedEntry =
  | {
      readonly kind: 'live'
      readonly key: string
      readonly id: string
      readonly profileId: string
      readonly remoteSessionId: string | null
      readonly title: string
      readonly updatedAt: number
      readonly running: boolean
      readonly unread: boolean
    }
  | {
      readonly kind: 'history'
      readonly key: string
      readonly item: AcpHistorySessionItem
      readonly title: string
      readonly updatedAt: number
    }

/** 项目下普通对话与 ACP 对话混排后的单行联合类型。 */
export type MixedProjectEntry =
  | { readonly kind: 'native'; readonly session: SessionSummary }
  | { readonly kind: 'acp'; readonly entry: AcpUnifiedEntry }

function hasExplicitSpaceOwnership(projectId: string): boolean {
  if (projectId === WORK_PROJECT_ID) return true
  return projectId !== '' && projectId !== 'unassigned' && !projectId.startsWith('project:')
}

function belongsToProject(projectId: string, cwd: string, project: ProjectSummary): boolean {
  if (projectId === project.id) return true
  // 已绑定到明确受管工作区 UUID 或 Work 的 ACP 会话只认归属工作区，不靠共享或中性路径跨区认领。
  if (hasExplicitSpaceOwnership(projectId)) return false
  return Boolean(cwd) && projectContainsPath(project, cwd)
}

/** 汇总归属于指定项目的活动 ACP 会话与去重历史记录，按最近更新时间倒序排列。 */
export function buildProjectAcpEntries(
  project: ProjectSummary,
  liveSessions: readonly AcpLiveSessionMeta[],
  history: readonly AcpHistorySessionItem[],
): readonly AcpUnifiedEntry[] {
  const matchedLive = liveSessions.filter(entry =>
    belongsToProject(entry.projectId, entry.cwd, project),
  )
  const liveRemoteKeys = new Set(
    matchedLive
      .filter(entry => entry.remoteSessionId !== null)
      .map(entry => `${entry.profileId}:${entry.remoteSessionId!}`),
  )
  const entries: AcpUnifiedEntry[] = matchedLive.map(entry => ({
    kind: 'live',
    key: `live:${entry.id}`,
    id: entry.id,
    profileId: entry.profileId,
    remoteSessionId: entry.remoteSessionId,
    title: entry.title,
    updatedAt: entry.updatedAt,
    running: entry.running,
    unread: entry.unread,
  }))
  for (const item of history) {
    if (liveRemoteKeys.has(`${item.profileId}:${item.remoteSessionId}`)) continue
    if (!belongsToProject(item.projectId, item.cwd, project)) continue
    entries.push({
      kind: 'history',
      key: `history:${item.profileId}:${item.remoteSessionId}`,
      item,
      title: item.title,
      updatedAt: item.updatedAt,
    })
  }
  return entries.toSorted((left, right) => right.updatedAt - left.updatedAt)
}

/**
 * 将同项目的普通会话与 ACP 会话按时间混排：保留普通会话既有顺序（兼容手动拖拽排序），
 * 同时将倒序排列的 ACP 条目按更新时间穿插到对应位置。
 */
export function mergeProjectConversationEntries(
  nativeSessions: readonly SessionSummary[],
  acpEntries: readonly AcpUnifiedEntry[],
): readonly MixedProjectEntry[] {
  if (acpEntries.length === 0) {
    return nativeSessions.map(session => ({ kind: 'native', session }))
  }
  const merged: MixedProjectEntry[] = []
  let acpIndex = 0
  for (const session of nativeSessions) {
    while (acpIndex < acpEntries.length && acpEntries[acpIndex]!.updatedAt >= session.updatedAt) {
      merged.push({ kind: 'acp', entry: acpEntries[acpIndex]! })
      acpIndex += 1
    }
    merged.push({ kind: 'native', session })
  }
  while (acpIndex < acpEntries.length) {
    merged.push({ kind: 'acp', entry: acpEntries[acpIndex]! })
    acpIndex += 1
  }
  return merged
}

function formatEntryTime(entry: AcpUnifiedEntry): string {
  if (entry.kind === 'live' && entry.running) return '进行中'
  if (entry.updatedAt > 0) return relativeTime(entry.updatedAt)
  return ''
}

function toDeleteTarget(entry: AcpUnifiedEntry): AcpDeleteTarget {
  if (entry.kind === 'live') {
    return {
      profileId: entry.profileId,
      sessionId: entry.id,
      remoteSessionId: entry.remoteSessionId,
      title: entry.title,
    }
  }
  return {
    profileId: entry.item.profileId,
    sessionId: null,
    remoteSessionId: entry.item.remoteSessionId,
    title: entry.title,
  }
}

function renderAcpLeadingIndicator(isRunning: boolean, pinned: boolean) {
  if (isRunning) return <SessionRunningIndicator />
  if (!pinned) return null
  return (
    <Pin
      className="session-row__leading-icon session-row__pin-icon"
      size={13}
      aria-hidden="true"
      data-pin-indicator="true"
    />
  )
}

function buildAcpRowContextMenuItems(options: {
  readonly entry: AcpUnifiedEntry
  readonly entryOrderKey: string
  readonly pinned: boolean
  readonly disabled: boolean
  readonly onTogglePinned?: ((entryOrderKey: string) => void) | undefined
  readonly onContinueInNewSession?: (() => void) | undefined
  readonly onRequestDelete: (target: AcpDeleteTarget) => void
}): readonly ContextMenuEntry[] {
  const {
    entry,
    entryOrderKey,
    pinned,
    disabled,
    onTogglePinned,
    onContinueInNewSession,
    onRequestDelete,
  } = options
  const items: ContextMenuEntry[] = []
  if (onTogglePinned !== undefined) {
    items.push({
      kind: 'item',
      id: 'acp-session-pin',
      label: pinned ? '取消置顶' : '置顶会话',
      icon: pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />,
      onSelect: () => onTogglePinned(entryOrderKey),
    })
  }
  items.push({
    kind: 'item',
    id: 'acp-session-copy-id',
    label: '复制 Session ID',
    icon: <Copy size={14} aria-hidden="true" />,
    onSelect: async () => {
      await writeClipboard(entryOrderKey)
    },
  })
  if (onContinueInNewSession !== undefined) {
    items.push({
      kind: 'item',
      id: 'acp-session-continue-handoff',
      label: '在新会话中继续…',
      icon: <ArrowUpRight size={14} aria-hidden="true" />,
      onSelect: onContinueInNewSession,
    })
  }
  items.push(
    { kind: 'separator', id: 'acp-session-sep-delete' },
    {
      kind: 'item',
      id: 'acp-session-delete',
      label: '删除会话',
      icon: <Trash2 size={14} aria-hidden="true" />,
      danger: true,
      disabled,
      onSelect: () => onRequestDelete(toDeleteTarget(entry)),
    },
  )
  return items
}

function AcpRowActions({
  entry,
  entryOrderKey,
  pinned,
  disabled,
  menuOpen,
  menuAnchor,
  onTogglePinned,
  onToggleMenu,
  onRequestDelete,
}: {
  readonly entry: AcpUnifiedEntry
  readonly entryOrderKey: string
  readonly pinned: boolean
  readonly disabled: boolean
  readonly menuOpen: boolean
  readonly menuAnchor: React.RefObject<HTMLButtonElement | null>
  readonly onTogglePinned?: ((entryOrderKey: string) => void) | undefined
  readonly onToggleMenu: () => void
  readonly onRequestDelete: (target: AcpDeleteTarget) => void
}) {
  return (
    <div className="session-row__actions" role="group" aria-label={`${entry.title}的会话操作`}>
      {onTogglePinned !== undefined && (
        <button
          className={`session-row__action${pinned ? ' is-active' : ''}`}
          type="button"
          data-pin-focus-key={entryOrderKey}
          aria-label={pinned ? `取消置顶 ACP 会话 ${entry.title}` : `置顶 ACP 会话 ${entry.title}`}
          title={pinned ? '取消置顶' : '置顶会话（仅在此设备显示）'}
          onClick={event => {
            event.stopPropagation()
            onTogglePinned(entryOrderKey)
          }}
        >
          {pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
        </button>
      )}
      <button
        className="session-row__action"
        type="button"
        aria-label={`删除 ACP 会话 ${entry.title}`}
        title="删除会话"
        disabled={disabled}
        onClick={event => {
          event.stopPropagation()
          onRequestDelete(toDeleteTarget(entry))
        }}
      >
        <Trash2 size={14} aria-hidden="true" />
      </button>
      <button
        ref={menuAnchor}
        className="session-row__action"
        type="button"
        aria-label="更多 ACP 会话操作"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={event => {
          event.stopPropagation()
          onToggleMenu()
        }}
      >
        <Ellipsis size={14} aria-hidden="true" />
      </button>
    </div>
  )
}

function AcpRowMoreMenu({
  open,
  anchorRef,
  entryOrderKey,
  title,
  pinned,
  onDismiss,
  onTogglePinned,
  onContinueInNewSession,
}: {
  readonly open: boolean
  readonly anchorRef: React.RefObject<HTMLButtonElement | null>
  readonly entryOrderKey: string
  readonly title: string
  readonly pinned: boolean
  readonly onDismiss: () => void
  readonly onTogglePinned?: ((entryOrderKey: string) => void) | undefined
  readonly onContinueInNewSession?: (() => void) | undefined
}) {
  return (
    <AnchoredMenu
      open={open}
      anchorRef={anchorRef}
      align="end"
      className="project-menu"
      label={`${title}的更多 ACP 会话操作`}
      onDismiss={onDismiss}
    >
      {onTogglePinned !== undefined && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onTogglePinned(entryOrderKey)
            onDismiss()
          }}
        >
          {pinned ? <PinOff size={15} aria-hidden="true" /> : <Pin size={15} aria-hidden="true" />}
          {pinned ? '取消置顶' : '置顶会话'}
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          void writeClipboard(entryOrderKey)
          onDismiss()
        }}
      >
        <Copy size={15} aria-hidden="true" />
        复制 Session ID
      </button>
      {onContinueInNewSession !== undefined && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onContinueInNewSession()
            onDismiss()
          }}
        >
          <ArrowUpRight size={15} aria-hidden="true" />
          在新会话中继续…
        </button>
      )}
    </AnchoredMenu>
  )
}

function createAcpRowDragHandlers(options: {
  readonly reorderable: boolean
  readonly entryOrderKey: string
  readonly onDragEntry?: ((event: DragEvent<HTMLDivElement>, entryKey: string) => void) | undefined
  readonly onDragEntryOver?: ((event: DragEvent<HTMLDivElement>) => void) | undefined
  readonly onDropEntry?: ((event: DragEvent<HTMLDivElement>, entryKey: string) => void) | undefined
  readonly onDragEntryEnd?: (() => void) | undefined
}) {
  const { reorderable, entryOrderKey, onDragEntry, onDragEntryOver, onDropEntry, onDragEntryEnd } =
    options
  return {
    onDragStart: (event: DragEvent<HTMLDivElement>) => {
      event.stopPropagation()
      if (
        !reorderable ||
        (event.target instanceof Element && event.target.closest('.session-row__actions') !== null)
      ) {
        event.preventDefault()
        return
      }
      onDragEntry?.(event, entryOrderKey)
    },
    onDragOver: (event: DragEvent<HTMLDivElement>) => {
      if (!reorderable) return
      event.stopPropagation()
      onDragEntryOver?.(event)
    },
    onDrop: (event: DragEvent<HTMLDivElement>) => {
      if (!reorderable) return
      event.stopPropagation()
      onDropEntry?.(event, entryOrderKey)
    },
    onDragEnd: (event: DragEvent<HTMLDivElement>) => {
      event.stopPropagation()
      onDragEntryEnd?.()
    },
  }
}

interface AcpSessionRowProps {
  readonly entry: AcpUnifiedEntry
  readonly entryOrderKey: string
  readonly projectId: string
  readonly selected: boolean
  readonly pinned?: boolean
  readonly disabled: boolean
  readonly reorderable?: boolean
  readonly dragging?: boolean
  readonly dropPlacement?: 'before' | 'after' | undefined
  readonly onSelectLive: (sessionId: string) => void
  readonly onOpenHistory: (item: AcpHistorySessionItem) => void
  readonly onTogglePinned?: (entryOrderKey: string) => void
  readonly onRequestDelete: (target: AcpDeleteTarget) => void
  readonly onDragEntry?: (event: DragEvent<HTMLDivElement>, entryKey: string) => void
  readonly onDragEntryOver?: (event: DragEvent<HTMLDivElement>) => void
  readonly onDropEntry?: (event: DragEvent<HTMLDivElement>, entryKey: string) => void
  readonly onDragEntryEnd?: () => void
}

/** 渲染单条内嵌于普通对话项目列表中的 ACP 会话行，支持按项目置顶与统一的手动拖拽排序。 */
export const AcpSessionRow = memo(function AcpSessionRow(props: AcpSessionRowProps) {
  const {
    entry,
    entryOrderKey,
    projectId,
    selected,
    pinned = false,
    disabled,
    reorderable = false,
    dragging = false,
    dropPlacement,
  } = props
  const [titleOpen, setTitleOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const menuAnchor = useRef<HTMLButtonElement>(null)
  const { openContextMenu, contextMenuNode } = useContextMenu()
  const handoff = useOptionalSessionHandoff()
  const timeText = formatEntryTime(entry)
  const isRunning = entry.kind === 'live' && entry.running
  const isUnread = entry.kind === 'live' && !entry.running && entry.unread
  const dragHandlers = createAcpRowDragHandlers({
    reorderable,
    entryOrderKey,
    onDragEntry: props.onDragEntry,
    onDragEntryOver: props.onDragEntryOver,
    onDropEntry: props.onDropEntry,
    onDragEntryEnd: props.onDragEntryEnd,
  })
  const handleContinueInNewSession =
    handoff !== null
      ? () => {
          handoff.openHandoff({
            refId: entryOrderKey,
            kind: 'acp',
            title: entry.title,
            projectId,
            cwd: entry.kind === 'history' ? entry.item.cwd : null,
          })
        }
      : undefined
  return (
    <div
      className={`session-row-shell session-row-shell--acp${pinned ? ' is-pinned' : ''}${dragging ? ' is-dragging' : ''}${dropPlacement === undefined ? '' : ` is-drop-${dropPlacement}`}`}
      data-project-id={projectId}
      data-acp-entry={entry.key}
      data-acp-pin-key={entryOrderKey}
      data-pinned={pinned ? 'true' : undefined}
      draggable={reorderable}
      onContextMenu={event => {
        event.preventDefault()
        event.stopPropagation()
        setTitleOpen(false)
        const point = resolveContextMenuPoint(event)
        openContextMenu({
          x: point.x,
          y: point.y,
          label: `${entry.title}的 ACP 会话操作`,
          restoreFocusTo: event.currentTarget.querySelector<HTMLElement>('.session-row'),
          items: buildAcpRowContextMenuItems({
            entry,
            entryOrderKey,
            pinned,
            disabled,
            onTogglePinned: props.onTogglePinned,
            onContinueInNewSession: handleContinueInNewSession,
            onRequestDelete: props.onRequestDelete,
          }),
        })
      }}
      {...dragHandlers}
    >
      <Tooltip
        title={entry.title}
        placement="right"
        trigger={['hover', 'focus']}
        open={titleOpen && !dragging && !menuOpen}
        onOpenChange={setTitleOpen}
        mouseEnterDelay={0.5}
        classNames={{ root: 'session-title-tooltip' }}
      >
        <button
          className={`session-row${selected ? ' is-active' : ''}${pinned ? ' session-row--pinned' : ''}`}
          type="button"
          data-project-id={projectId}
          aria-current={selected ? 'page' : undefined}
          disabled={entry.kind === 'history' && disabled}
          onClick={() => {
            if (entry.kind === 'live') props.onSelectLive(entry.id)
            else props.onOpenHistory(entry.item)
          }}
          onKeyDown={event => {
            if (event.key === 'Escape') setTitleOpen(false)
          }}
        >
          <span className="session-row__title">
            {renderAcpLeadingIndicator(isRunning, pinned)}
            {isUnread && <i className="acp-dot acp-dot--accent" aria-label="未读" />}
            <strong>{entry.title}</strong>
          </span>
          {timeText && <time>{timeText}</time>}
        </button>
      </Tooltip>
      <AcpRowActions
        entry={entry}
        entryOrderKey={entryOrderKey}
        pinned={pinned}
        disabled={disabled}
        menuOpen={menuOpen}
        menuAnchor={menuAnchor}
        onTogglePinned={props.onTogglePinned}
        onToggleMenu={() => setMenuOpen(open => !open)}
        onRequestDelete={props.onRequestDelete}
      />
      <AcpRowMoreMenu
        open={menuOpen}
        anchorRef={menuAnchor}
        entryOrderKey={entryOrderKey}
        title={entry.title}
        pinned={pinned}
        onDismiss={() => setMenuOpen(false)}
        onTogglePinned={props.onTogglePinned}
        onContinueInNewSession={handleContinueInNewSession}
      />
      {contextMenuNode}
    </div>
  )
})
