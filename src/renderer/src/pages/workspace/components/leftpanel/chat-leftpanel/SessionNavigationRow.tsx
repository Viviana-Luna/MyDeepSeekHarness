/**
 * 单条原生会话导航行组件：展示会话标题、运行状态、相对时间，以及置顶、归档、重命名、分叉与拖拽排序操作。
 * 运行在 renderer；仅处理局部菜单与提示开关，业务动作全部通过回调上抛。
 */
import type { SessionArchiveCapability } from '../../../../../models/workspace/store.ts'
import { Tooltip } from 'antd'
import {
  Archive,
  ArrowUpRight,
  Copy,
  Ellipsis,
  GitFork,
  ListTree,
  LoaderCircle,
  Pencil,
  Pin,
  PinOff,
} from 'lucide-react'
import { useRef, useState, type DragEvent, type MouseEvent } from 'react'
import { sessionTitle, relativeTime, type SessionSummary } from '../../../../../domain/session.ts'
import { writeClipboard } from '../../../../../features/conversation/clipboard.ts'
import { useOptionalSessionHandoff } from '../../../../../features/session-handoff/SessionHandoffProvider.tsx'
import { useOptionalTrajectoryTabs } from '../../../../../features/trajectory/TrajectoryTabsProvider.tsx'
import { AnchoredMenu } from '../../../../../shared/ui/AnchoredMenu.tsx'
import {
  resolveContextMenuPoint,
  useContextMenu,
  type ContextMenuEntry,
} from '../../../../../shared/ui/AppContextMenu.tsx'
import { SessionRunningIndicator } from '../../../../../shared/ui/SessionRunningIndicator.tsx'

/** 单条会话行的渲染与交互参数。 */
export interface SessionNavigationRowProps {
  readonly session: SessionSummary
  readonly projectId: string
  readonly pathBadge?: string | null | undefined
  readonly selected: boolean
  readonly pinned: boolean
  readonly archiveCapability: SessionArchiveCapability
  readonly archiving: boolean
  readonly reorderable?: boolean
  readonly dragging?: boolean
  readonly dropPlacement?: 'before' | 'after' | undefined
  readonly onSelectSession: (sessionId: string) => void
  readonly onTogglePinnedSession: (sessionId: string) => void
  readonly onArchiveSession: (sessionId: string) => void
  readonly onOpenTrajectory?: ((sessionId: string) => void) | undefined
  readonly onRenameRequest: (sessionId: string) => void
  readonly onForkSession: (sessionId: string) => void
  readonly onDragSession?: (event: DragEvent<HTMLDivElement>, sessionId: string) => void
  readonly onDragSessionOver?: (event: DragEvent<HTMLDivElement>) => void
  readonly onDropSession?: (event: DragEvent<HTMLDivElement>, sessionId: string) => void
  readonly onDragSessionEnd?: () => void
}

function resolveArchiveTooltip(
  archiveCapability: SessionArchiveCapability,
  archiving: boolean,
): string {
  if (archiving) return '正在归档聊天'
  if (archiveCapability === 'available') return '归档聊天'
  if (archiveCapability === 'checking') return '正在确认归档能力'
  return '会话归档暂不可用'
}

function SessionRowActions({
  sessionId,
  title,
  blank,
  pinned,
  archiveCapability,
  archiving,
  menuOpen,
  menuAnchor,
  onTogglePinned,
  onArchive,
  onToggleMenu,
}: {
  readonly sessionId: string
  readonly title: string
  readonly blank: boolean
  readonly pinned: boolean
  readonly archiveCapability: SessionArchiveCapability
  readonly archiving: boolean
  readonly menuOpen: boolean
  readonly menuAnchor: React.RefObject<HTMLButtonElement | null>
  onTogglePinned(): void
  onArchive(): void
  onToggleMenu(): void
}) {
  const archiveTitle = resolveArchiveTooltip(archiveCapability, archiving)
  const pinTitle = pinned ? '取消置顶' : '置顶聊天（仅在此设备显示）'
  return (
    <div className="session-row__actions" role="group" aria-label={`${title}的会话操作`}>
      <button
        className={`session-row__action${pinned ? ' is-active' : ''}`}
        type="button"
        data-pin-focus-key={`native:${sessionId}`}
        aria-label={pinned ? '取消置顶聊天' : '置顶聊天'}
        title={pinTitle}
        onClick={event => {
          event.stopPropagation()
          onTogglePinned()
        }}
      >
        {pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
      </button>
      <span className="session-row__action-tooltip" title={archiveTitle}>
        <button
          className="session-row__action"
          type="button"
          disabled={archiveCapability !== 'available' || archiving}
          aria-label={archiving ? '正在归档聊天' : '归档聊天'}
          onClick={event => {
            event.stopPropagation()
            onArchive()
          }}
        >
          {archiving ? (
            <LoaderCircle className="spin" size={14} aria-hidden="true" />
          ) : (
            <Archive size={14} aria-hidden="true" />
          )}
        </button>
      </span>
      {!blank && (
        <button
          ref={menuAnchor}
          className="session-row__action"
          type="button"
          aria-label="更多聊天操作"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={event => {
            event.stopPropagation()
            onToggleMenu()
          }}
        >
          <Ellipsis size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

function SessionRowContextMenu({
  open,
  anchorRef,
  sessionId,
  title,
  pinned,
  onDismiss,
  onTogglePinned,
  onOpenTrajectory,
  onContinueInNewSession,
  onRename,
  onFork,
}: {
  readonly open: boolean
  readonly anchorRef: React.RefObject<HTMLButtonElement | null>
  readonly sessionId: string
  readonly title: string
  readonly pinned: boolean
  onDismiss(): void
  onTogglePinned(): void
  onOpenTrajectory?: (() => void) | undefined
  onContinueInNewSession?: (() => void) | undefined
  onRename(): void
  onFork(): void
}) {
  return (
    <AnchoredMenu
      open={open}
      anchorRef={anchorRef}
      align="end"
      className="project-menu"
      label={`${title}的更多聊天操作`}
      onDismiss={onDismiss}
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onTogglePinned()
          onDismiss()
        }}
      >
        {pinned ? <PinOff size={15} aria-hidden="true" /> : <Pin size={15} aria-hidden="true" />}
        {pinned ? '取消置顶' : '置顶聊天'}
      </button>
      {onOpenTrajectory !== undefined && (
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            onOpenTrajectory()
            onDismiss()
          }}
        >
          <ListTree size={15} aria-hidden="true" />
          查看轨迹
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          void writeClipboard(sessionId)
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
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onRename()
          onDismiss()
        }}
      >
        <Pencil size={15} aria-hidden="true" />
        重命名聊天
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onFork()
          onDismiss()
        }}
      >
        <GitFork size={15} aria-hidden="true" />
        分叉聊天
      </button>
    </AnchoredMenu>
  )
}

function buildSessionRowContextMenuItems(options: {
  readonly session: SessionSummary
  readonly pinned: boolean
  readonly archiveCapability: SessionArchiveCapability
  readonly archiving: boolean
  readonly onTogglePinnedSession: (sessionId: string) => void
  readonly onOpenTrajectory?: (() => void) | undefined
  readonly onContinueInNewSession?: (() => void) | undefined
  readonly onRenameRequest: (sessionId: string) => void
  readonly onForkSession: (sessionId: string) => void
  readonly onArchiveSession: (sessionId: string) => void
}): readonly ContextMenuEntry[] {
  const {
    session,
    pinned,
    archiveCapability,
    archiving,
    onTogglePinnedSession,
    onOpenTrajectory,
    onContinueInNewSession,
    onRenameRequest,
    onForkSession,
    onArchiveSession,
  } = options
  const items: ContextMenuEntry[] = [
    {
      kind: 'item',
      id: 'session-pin',
      label: pinned ? '取消置顶' : '置顶聊天',
      icon: pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />,
      onSelect: () => onTogglePinnedSession(session.sessionId),
    },
  ]
  if (!session.blank && onOpenTrajectory !== undefined) {
    items.push({
      kind: 'item',
      id: 'session-open-trajectory',
      label: '查看轨迹',
      icon: <ListTree size={14} aria-hidden="true" />,
      onSelect: onOpenTrajectory,
    })
  }
  items.push({
    kind: 'item',
    id: 'session-copy-id',
    label: '复制 Session ID',
    icon: <Copy size={14} aria-hidden="true" />,
    onSelect: async () => {
      await writeClipboard(session.sessionId)
    },
  })
  if (!session.blank && onContinueInNewSession !== undefined) {
    items.push({
      kind: 'item',
      id: 'session-continue-handoff',
      label: '在新会话中继续…',
      icon: <ArrowUpRight size={14} aria-hidden="true" />,
      onSelect: onContinueInNewSession,
    })
  }
  if (!session.blank) {
    items.push(
      { kind: 'separator', id: 'session-sep-edit' },
      {
        kind: 'item',
        id: 'session-rename',
        label: '重命名聊天',
        icon: <Pencil size={14} aria-hidden="true" />,
        onSelect: () => onRenameRequest(session.sessionId),
      },
      {
        kind: 'item',
        id: 'session-fork',
        label: '分叉聊天',
        icon: <GitFork size={14} aria-hidden="true" />,
        onSelect: () => {
          void onForkSession(session.sessionId)
        },
      },
    )
  }
  items.push(
    { kind: 'separator', id: 'session-sep-archive' },
    {
      kind: 'item',
      id: 'session-archive',
      label: archiving ? '正在归档聊天' : '归档聊天',
      icon: <Archive size={14} aria-hidden="true" />,
      disabled: archiveCapability !== 'available' || archiving,
      onSelect: () => onArchiveSession(session.sessionId),
    },
  )
  return items
}

function createSessionDragHandlers(props: SessionNavigationRowProps) {
  const {
    reorderable = false,
    session,
    onDragSession,
    onDragSessionOver,
    onDropSession,
    onDragSessionEnd,
  } = props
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
      onDragSession?.(event, session.sessionId)
    },
    onDragOver: (event: DragEvent<HTMLDivElement>) => {
      if (!reorderable) return
      event.stopPropagation()
      onDragSessionOver?.(event)
    },
    onDrop: (event: DragEvent<HTMLDivElement>) => {
      if (!reorderable) return
      event.stopPropagation()
      onDropSession?.(event, session.sessionId)
    },
    onDragEnd: (event: DragEvent<HTMLDivElement>) => {
      event.stopPropagation()
      onDragSessionEnd?.()
    },
  }
}

function useSessionRowSecondaryActions(
  session: SessionSummary,
  projectId: string,
  title: string,
  onOpenTrajectoryProp: ((sessionId: string) => void) | undefined,
) {
  const handoff = useOptionalSessionHandoff()
  const trajectoryTabs = useOptionalTrajectoryTabs()
  const handleOpenTrajectory =
    !session.blank && (onOpenTrajectoryProp !== undefined || trajectoryTabs !== null)
      ? () => {
          if (onOpenTrajectoryProp !== undefined) {
            onOpenTrajectoryProp(session.sessionId)
            return
          }
          trajectoryTabs?.openTrajectoryTab(session.sessionId, { projectId })
        }
      : undefined
  const handleContinueInNewSession =
    handoff !== null && !session.blank
      ? () => {
          handoff.openHandoff({
            refId: session.sessionId,
            kind: 'native',
            title,
            projectId,
            cwd: session.cwd ?? null,
          })
        }
      : undefined
  return { handleOpenTrajectory, handleContinueInNewSession }
}

/** 渲染单条可点击、可置顶、可拖拽排序的聊天会话行。 */
export function SessionNavigationRow(props: SessionNavigationRowProps) {
  const {
    session,
    projectId,
    pathBadge,
    selected,
    pinned,
    archiveCapability,
    archiving,
    reorderable = false,
    dragging = false,
    dropPlacement,
  } = props
  const [menuOpen, setMenuOpen] = useState(false)
  const [titleOpen, setTitleOpen] = useState(false)
  const menuAnchor = useRef<HTMLButtonElement>(null)
  const { openContextMenu, contextMenuNode } = useContextMenu()
  const title = sessionTitle(session)
  const placementClass = dropPlacement === undefined ? '' : ` is-drop-${dropPlacement}`
  const dragHandlers = createSessionDragHandlers(props)
  const { handleOpenTrajectory, handleContinueInNewSession } = useSessionRowSecondaryActions(
    session,
    projectId,
    title,
    props.onOpenTrajectory,
  )

  const handleRowContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setTitleOpen(false)
    const point = resolveContextMenuPoint(event)
    openContextMenu({
      x: point.x,
      y: point.y,
      label: `${title}的会话操作`,
      restoreFocusTo: event.currentTarget.querySelector<HTMLElement>('.session-row'),
      items: buildSessionRowContextMenuItems({
        session,
        pinned,
        archiveCapability,
        archiving,
        onTogglePinnedSession: props.onTogglePinnedSession,
        onOpenTrajectory: handleOpenTrajectory,
        onContinueInNewSession: handleContinueInNewSession,
        onRenameRequest: props.onRenameRequest,
        onForkSession: props.onForkSession,
        onArchiveSession: props.onArchiveSession,
      }),
    })
  }

  return (
    <div
      className={`session-row-shell${pinned ? ' is-pinned' : ''}${dragging ? ' is-dragging' : ''}${placementClass}`}
      data-project-id={projectId}
      data-session-id={session.sessionId}
      data-pinned={pinned ? 'true' : undefined}
      draggable={reorderable}
      onContextMenu={handleRowContextMenu}
      {...dragHandlers}
    >
      <Tooltip
        title={title}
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
          data-session-id={session.sessionId}
          aria-current={selected ? 'page' : undefined}
          onClick={() => props.onSelectSession(session.sessionId)}
          onKeyDown={event => {
            if (event.key === 'Escape') setTitleOpen(false)
          }}
        >
          <span className="session-row__title">
            {session.running ? (
              <SessionRunningIndicator />
            ) : (
              pinned && (
                <Pin
                  className="session-row__leading-icon session-row__pin-icon"
                  size={13}
                  aria-hidden="true"
                  data-pin-indicator="true"
                />
              )
            )}
            <strong>{title}</strong>
          </span>
          {pathBadge != null && pathBadge !== '' && (
            <span className="session-row__path-badge" title={session.cwd ?? pathBadge}>
              {pathBadge}
            </span>
          )}
          {!session.blank && (
            <time>{session.running ? '进行中' : relativeTime(session.updatedAt)}</time>
          )}
        </button>
      </Tooltip>
      <SessionRowActions
        sessionId={session.sessionId}
        title={title}
        blank={Boolean(session.blank)}
        pinned={pinned}
        archiveCapability={archiveCapability}
        archiving={archiving}
        menuOpen={menuOpen}
        menuAnchor={menuAnchor}
        onTogglePinned={() => props.onTogglePinnedSession(session.sessionId)}
        onArchive={() => props.onArchiveSession(session.sessionId)}
        onToggleMenu={() => setMenuOpen(open => !open)}
      />
      <SessionRowContextMenu
        open={menuOpen}
        anchorRef={menuAnchor}
        sessionId={session.sessionId}
        title={title}
        pinned={pinned}
        onDismiss={() => setMenuOpen(false)}
        onTogglePinned={() => props.onTogglePinnedSession(session.sessionId)}
        onOpenTrajectory={handleOpenTrajectory}
        onContinueInNewSession={handleContinueInNewSession}
        onRename={() => props.onRenameRequest(session.sessionId)}
        onFork={() => props.onForkSession(session.sessionId)}
      />
      {contextMenuNode}
    </div>
  )
}
