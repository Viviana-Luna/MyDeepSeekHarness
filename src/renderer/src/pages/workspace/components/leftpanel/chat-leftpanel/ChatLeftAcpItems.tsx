/**
 * 对话左栏内嵌的 ACP 会话行、删除确认弹窗与项目内时间序混排工具。
 * 运行在 renderer；仅接收来自 `ChatLeftPanel` 的只读快照与回调，不持有独立后台订阅。
 */
import { Tooltip } from 'antd'
import { Copy, LoaderCircle, Pin, PinOff, Trash2, X } from 'lucide-react'
import { memo, useEffect, useRef, useState, type DragEvent } from 'react'
import { projectContainsPath, type ProjectSummary } from '../../../../../domain/project.ts'
import { relativeTime, type SessionSummary } from '../../../../../domain/session.ts'
import type { AcpLiveSessionMeta } from '../../../../../features/acp/acp-session-store.ts'
import type { AcpHistorySessionItem } from '../../../../../features/acp/acp-types.ts'
import { writeClipboard } from '../../../../../features/conversation/clipboard.ts'
import {
  resolveContextMenuPoint,
  useContextMenu,
  type ContextMenuEntry,
} from '../../../../../shared/ui/AppContextMenu.tsx'
import { ElasticPress } from '../../../../../shared/ui/ElasticPress.tsx'
import { SessionRunningIndicator } from '../../../../../shared/ui/SessionRunningIndicator.tsx'

/** 待删除的 ACP 会话定位目标（覆盖活动会话与历史记录）。 */
export interface AcpDeleteTarget {
  readonly profileId: string
  readonly sessionId: string | null
  readonly remoteSessionId: string | null
  readonly title: string
}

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

function belongsToProject(projectId: string, cwd: string, project: ProjectSummary): boolean {
  if (cwd && projectContainsPath(project, cwd)) {
    return true
  }
  return projectId === project.id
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

function showDeleteDialog(dialog: HTMLDialogElement): void {
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
}

function closeDeleteDialog(dialog: HTMLDialogElement | null, onClose: () => void): void {
  if (dialog?.open !== true) {
    onClose()
    return
  }
  if (typeof dialog.close === 'function') dialog.close()
  else {
    dialog.removeAttribute('open')
    onClose()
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
  readonly onRequestDelete: (target: AcpDeleteTarget) => void
}): readonly ContextMenuEntry[] {
  const { entry, entryOrderKey, pinned, disabled, onTogglePinned, onRequestDelete } = options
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
  items.push(
    {
      kind: 'item',
      id: 'acp-session-copy-id',
      label: '复制 Session ID',
      icon: <Copy size={14} aria-hidden="true" />,
      onSelect: async () => {
        await writeClipboard(entryOrderKey)
      },
    },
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
  onTogglePinned,
  onRequestDelete,
}: {
  readonly entry: AcpUnifiedEntry
  readonly entryOrderKey: string
  readonly pinned: boolean
  readonly disabled: boolean
  readonly onTogglePinned?: ((entryOrderKey: string) => void) | undefined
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
    </div>
  )
}

/** 渲染单条内嵌于普通对话项目列表中的 ACP 会话行，支持按项目置顶与统一的手动拖拽排序。 */
export const AcpSessionRow = memo(function AcpSessionRow(props: {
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
}) {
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
    onSelectLive,
    onOpenHistory,
    onTogglePinned,
    onRequestDelete,
    onDragEntry,
    onDragEntryOver,
    onDropEntry,
    onDragEntryEnd,
  } = props
  const [titleOpen, setTitleOpen] = useState(false)
  const { openContextMenu, contextMenuNode } = useContextMenu()
  const timeText = formatEntryTime(entry)
  const isRunning = entry.kind === 'live' && entry.running
  const isUnread = entry.kind === 'live' && !entry.running && entry.unread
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
            onTogglePinned,
            onRequestDelete,
          }),
        })
      }}
      onDragStart={event => {
        event.stopPropagation()
        if (
          !reorderable ||
          (event.target instanceof Element &&
            event.target.closest('.session-row__actions') !== null)
        ) {
          event.preventDefault()
          return
        }
        onDragEntry?.(event, entryOrderKey)
      }}
      onDragOver={event => {
        if (!reorderable) return
        event.stopPropagation()
        onDragEntryOver?.(event)
      }}
      onDrop={event => {
        if (!reorderable) return
        event.stopPropagation()
        onDropEntry?.(event, entryOrderKey)
      }}
      onDragEnd={event => {
        event.stopPropagation()
        onDragEntryEnd?.()
      }}
    >
      <Tooltip
        title={entry.title}
        placement="right"
        trigger={['hover', 'focus']}
        open={titleOpen && !dragging}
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
            if (entry.kind === 'live') onSelectLive(entry.id)
            else onOpenHistory(entry.item)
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
        onTogglePinned={onTogglePinned}
        onRequestDelete={onRequestDelete}
      />
      {contextMenuNode}
    </div>
  )
})

/** 确认删除单条 ACP 活动或历史会话的原生模态弹窗。 */
export function AcpDeleteSessionDialog(props: {
  readonly target: AcpDeleteTarget | null
  readonly onClose: () => void
  readonly onConfirm: (target: AcpDeleteTarget) => Promise<boolean>
}) {
  const { target, onClose, onConfirm } = props
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    setDeleting(false)
  }, [target])

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) return
    if (target !== null && !dialog.open) showDeleteDialog(dialog)
    if (target === null && dialog.open) closeDeleteDialog(dialog, onClose)
  }, [onClose, target])

  const close = (): void => {
    if (deleting) return
    closeDeleteDialog(dialogRef.current, onClose)
  }

  const submit = async (): Promise<void> => {
    if (target === null || deleting) return
    setDeleting(true)
    const done = await onConfirm(target)
    setDeleting(false)
    if (done) closeDeleteDialog(dialogRef.current, onClose)
  }

  return (
    <dialog
      ref={dialogRef}
      className="project-action-dialog"
      aria-labelledby="acp-delete-session-dialog-title"
      onCancel={event => {
        event.preventDefault()
        close()
      }}
      onClose={onClose}
      onClick={event => {
        if (event.target !== event.currentTarget) return
        const bounds = event.currentTarget.getBoundingClientRect()
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        ) {
          close()
        }
      }}
    >
      <div className="project-action-dialog__frame">
        <header>
          <div>
            <h2 id="acp-delete-session-dialog-title">删除 ACP 会话</h2>
          </div>
          <ElasticPress>
            <button
              className="icon-button"
              type="button"
              aria-label="关闭删除确认弹窗"
              disabled={deleting}
              onClick={close}
            >
              <X size={17} aria-hidden="true" />
            </button>
          </ElasticPress>
        </header>
        <div className="project-action-dialog__content">
          <strong>要删除“{target?.title ?? ''}”吗？</strong>
          <p>会从会话列表中移除，并清理对应的会话历史记录。</p>
        </div>
        <footer>
          <button type="button" disabled={deleting} onClick={close}>
            取消
          </button>
          <button
            className="project-action-dialog__danger"
            type="button"
            disabled={deleting}
            onClick={() => {
              void submit()
            }}
          >
            {deleting && <LoaderCircle className="spin" size={14} aria-hidden="true" />}
            删除会话
          </button>
        </footer>
      </div>
    </dialog>
  )
}
