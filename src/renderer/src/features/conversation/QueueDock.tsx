/**
 * 对话输入区上方的待处理消息队列停靠栏：运行在 renderer。
 * 供 Native 与 ACP 共用，展示排队与插队消息，支持折叠展开、行内编辑/撤回回填、移除、插队发送，
 * 以及针对多条 `queued` 消息的鼠标拖拽握把与 `Alt + ↑/↓` 键盘调序；不持有跨进程句柄。
 */
import {
  Check,
  ChevronDown,
  ChevronUp,
  Clock3,
  CornerDownLeft,
  GripVertical,
  ListOrdered,
  LoaderCircle,
  Pencil,
  X,
} from 'lucide-react'
import { useEffect, useId, useMemo, useState, type DragEvent, type KeyboardEvent } from 'react'

import type {
  DesktopQueueSnapshot,
  DesktopQueuedMessage,
  DesktopSessionQueueAction,
} from '../../../../shared/session-live.ts'
import { DESKTOP_QUEUE_EDIT_MAX_BYTES } from '../../../../shared/session-live.ts'
import { useListDragReorder, type ListDropPreview } from '../../hooks/useListDragReorder.ts'
import { IconButton } from '../../shared/ui/IconButton.tsx'
import styles from './QueueDock.module.css'

/** `QueueDock` 组件属性：由 Native 或 ACP 输入区注入当前队列快照与变更回调。 */
export interface QueueDockProps {
  readonly queue: DesktopQueueSnapshot
  readonly running: boolean
  readonly updatingIds: readonly string[]
  readonly allowPromoteWhenIdle?: boolean
  readonly onUpdate: (itemId: string, action: DesktopSessionQueueAction) => Promise<boolean>
  /** 传入后点击编辑按钮将撤回队列条目，并将文字与图片一并回填至输入框重新编辑。 */
  readonly onRecallToComposer?: (itemId: string) => Promise<boolean>
}

function joinClasses(...names: readonly (string | false | null | undefined)[]): string {
  return names.filter((name): name is string => typeof name === 'string' && name !== '').join(' ')
}

function readOnlyReason(reason: 'non-text' | 'multiple-blocks' | 'text-too-large'): string {
  if (reason === 'multiple-blocks') return '消息由多个内容块组成，不能在桌面端无损编辑'
  if (reason === 'text-too-large') return '消息过长，只能移除或插入，不能在桌面端编辑'
  return '消息包含非文本内容，不能在桌面端编辑'
}

function resolveQueueEditControl(
  item: DesktopQueuedMessage,
  hasRecall: boolean,
): { readonly canEdit: boolean; readonly title: string } {
  if (hasRecall) {
    const canRecall = item.recallable === true || item.edit.kind === 'editable-text'
    if (canRecall) return { canEdit: true, title: '拉回输入框重新编辑' }
    if (item.edit.kind === 'read-only') {
      return { canEdit: false, title: readOnlyReason(item.edit.reason) }
    }
    return { canEdit: false, title: '无法编辑排队消息' }
  }
  if (item.edit.kind === 'editable-text') {
    return { canEdit: true, title: '编辑排队消息' }
  }
  return { canEdit: false, title: readOnlyReason(item.edit.reason) }
}

function QueueDockEditor({
  itemId,
  draft,
  updating,
  onChange,
  onSave,
  onCancel,
}: {
  readonly itemId: string
  readonly draft: string
  readonly updating: boolean
  readonly onChange: (value: string) => void
  readonly onSave: (itemId: string) => void
  readonly onCancel: () => void
}) {
  return (
    <div className={styles.editor}>
      <input
        type="text"
        aria-label="编辑排队消息"
        value={draft}
        maxLength={DESKTOP_QUEUE_EDIT_MAX_BYTES}
        disabled={updating}
        onChange={event => {
          onChange(event.currentTarget.value)
        }}
        onKeyDown={event => {
          if (event.key === 'Escape') onCancel()
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            if (!updating && draft.trim() !== '') onSave(itemId)
          }
        }}
      />
      <div className={styles.editorActions}>
        <IconButton
          label="保存"
          className={joinClasses(styles.action, styles.save)}
          disabled={updating || draft.trim() === ''}
          onClick={() => {
            onSave(itemId)
          }}
        >
          <Check size={14} aria-hidden="true" />
        </IconButton>
        <IconButton label="取消" className={styles.action} disabled={updating} onClick={onCancel}>
          <X size={14} aria-hidden="true" />
        </IconButton>
      </div>
    </div>
  )
}

interface QueueDockRowProps {
  readonly item: DesktopQueuedMessage
  readonly queuedIndex: number
  readonly updating: boolean
  readonly editing: boolean
  readonly draft: string
  readonly running: boolean
  readonly allowPromoteWhenIdle: boolean
  readonly hasRecall: boolean
  readonly reorderable: boolean
  readonly dragging: boolean
  readonly dropPlacement: ListDropPreview['placement'] | undefined
  readonly gripRef: (node: HTMLButtonElement | null) => void
  readonly onDraftChange: (value: string) => void
  readonly onBeginEdit: (item: DesktopQueuedMessage) => void
  readonly onSaveEdit: (itemId: string) => void
  readonly onCancelEdit: () => void
  readonly onUpdate: (itemId: string, action: DesktopSessionQueueAction) => Promise<boolean>
  readonly onStartDrag: (event: DragEvent<HTMLElement>, itemId: string) => void
  readonly onDragOver: (event: DragEvent<HTMLElement>, itemId: string) => void
  readonly onDrop: (event: DragEvent<HTMLElement>, itemId: string) => void
  readonly onEndDrag: () => void
  readonly onMoveByKeyboard: (itemId: string, delta: -1 | 1) => void
}

function renderQueueRowLead(options: {
  readonly queued: boolean
  readonly updating: boolean
  readonly reorderable: boolean
  readonly editing: boolean
  readonly queuedIndex: number
  readonly gripRef: (node: HTMLButtonElement | null) => void
  readonly onGripKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
}) {
  if (options.updating || !options.queued) {
    return (
      <LoaderCircle
        className="spin"
        size={14}
        aria-label={options.updating ? '正在更新队列' : '正在插入当前轮'}
      />
    )
  }
  if (options.reorderable && !options.editing) {
    return (
      <button
        ref={options.gripRef}
        type="button"
        className={styles.grip}
        data-queue-grip="true"
        aria-label={`拖拽调整第 ${String(options.queuedIndex + 1)} 条待处理消息顺序`}
        title="拖动调整顺序；聚焦后可按 Alt + ↑ / ↓ 移动"
        onKeyDown={options.onGripKeyDown}
      >
        <GripVertical size={13} aria-hidden="true" />
      </button>
    )
  }
  return <Clock3 size={14} aria-hidden="true" />
}

function QueueDockRow(props: QueueDockRowProps) {
  const { item, queuedIndex, updating, editing, draft, running, allowPromoteWhenIdle, hasRecall } =
    props
  const queued = item.placement === 'queued'
  const canDrag = queued && props.reorderable && !editing && !updating
  const editControl = resolveQueueEditControl(item, hasRecall)

  const handleDragStart = (event: DragEvent<HTMLLIElement>) => {
    if (!canDrag) {
      event.preventDefault()
      return
    }
    const origin = event.target instanceof Element ? event.target : null
    if (origin?.closest('button:not([data-queue-grip="true"]), input, textarea') !== null) {
      event.preventDefault()
      return
    }
    props.onStartDrag(event, item.id)
  }

  const handleGripKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!canDrag || !event.altKey) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    event.stopPropagation()
    props.onMoveByKeyboard(item.id, event.key === 'ArrowUp' ? -1 : 1)
  }

  return (
    <li
      className={joinClasses(
        styles.item,
        !queued && styles.steering,
        canDrag && styles.reorderable,
        props.dragging && styles.dragging,
        props.dropPlacement === 'before' && styles.dropBefore,
        props.dropPlacement === 'after' && styles.dropAfter,
      )}
      draggable={canDrag}
      data-queue-item-id={item.id}
      data-queue-placement={item.placement}
      data-reorderable={canDrag ? 'true' : undefined}
      onDragStart={handleDragStart}
      onDragOver={event => {
        if (queued && props.reorderable) props.onDragOver(event, item.id)
      }}
      onDrop={event => {
        if (queued && props.reorderable) props.onDrop(event, item.id)
      }}
      onDragEnd={event => {
        if (!queued) return
        event.stopPropagation()
        props.onEndDrag()
      }}
    >
      <span className={styles.lead}>
        {renderQueueRowLead({
          queued,
          updating,
          reorderable: props.reorderable,
          editing,
          queuedIndex,
          gripRef: props.gripRef,
          onGripKeyDown: handleGripKeyDown,
        })}
      </span>
      {editing ? (
        <QueueDockEditor
          itemId={item.id}
          draft={draft}
          updating={updating}
          onChange={props.onDraftChange}
          onSave={props.onSaveEdit}
          onCancel={props.onCancelEdit}
        />
      ) : (
        <p title={item.preview}>
          {item.preview}
          {item.previewTruncated ? '…' : ''}
        </p>
      )}
      {queued && !editing && (
        <div className={styles.actions}>
          <IconButton
            label="编辑"
            className={styles.action}
            disabled={updating || !editControl.canEdit}
            title={editControl.title}
            onClick={() => {
              props.onBeginEdit(item)
            }}
          >
            <Pencil size={14} aria-hidden="true" />
          </IconButton>
          <IconButton
            label="移除"
            className={joinClasses(styles.action, styles.remove)}
            disabled={updating}
            title="从队列移除"
            onClick={() => {
              void props.onUpdate(item.id, { kind: 'remove' })
            }}
          >
            <X size={14} aria-hidden="true" />
          </IconButton>
          {(running || allowPromoteWhenIdle) && (
            <IconButton
              label={running ? '插入当前轮' : '立即发送'}
              className={joinClasses(styles.action, styles.steer)}
              disabled={updating}
              title={running ? '让这条消息进入当前轮' : '立即发送这条排队消息'}
              onClick={() => {
                void props.onUpdate(item.id, { kind: 'steer' })
              }}
            >
              <CornerDownLeft size={14} aria-hidden="true" />
            </IconButton>
          )}
        </div>
      )}
    </li>
  )
}

/** 渲染待处理消息队列停靠栏，支持折叠查看、行内编辑/撤回、插队与拖拽调序。 */
export function QueueDock({
  queue,
  running,
  updatingIds,
  allowPromoteWhenIdle = false,
  onUpdate,
  onRecallToComposer,
}: QueueDockProps) {
  const visible = useMemo(
    () => queue.items.filter(item => item.placement !== 'context'),
    [queue.items],
  )
  const queuedIds = useMemo(
    () => visible.filter(item => item.placement === 'queued').map(item => item.id),
    [visible],
  )
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [collapsed, setCollapsed] = useState(true)
  const listId = useId()

  useEffect(() => {
    if (editingId !== null && !visible.some(item => item.id === editingId)) {
      setEditingId(null)
      setDraft('')
    }
    if (visible.length === 0 && !collapsed) setCollapsed(true)
  }, [collapsed, editingId, visible])

  const interactionActive =
    editingId !== null || visible.some(item => updatingIds.includes(item.id))
  const expanded = !collapsed || interactionActive
  const listVisible = queue.totalCount === 1 || expanded
  const canReorder = queuedIds.length >= 2 && editingId === null && updatingIds.length === 0
  // 调序 IPC 进行期间保持 active，避免 pendingFocusIdRef 被提前清空导致重排后键盘焦点丢失。
  const reorderActive = listVisible && editingId === null && queuedIds.length >= 2

  const reorder = useListDragReorder<HTMLButtonElement>({
    active: reorderActive,
    orderedIds: queuedIds,
    onReorder: outcome => {
      void onUpdate(outcome.movedId, { kind: 'reorder', targetIndex: outcome.targetIndex })
    },
  })

  if (queue.totalCount === 0 || visible.length === 0) return null

  const beginEdit = (item: DesktopQueuedMessage) => {
    if (onRecallToComposer !== undefined) {
      if (item.recallable === true || item.edit.kind === 'editable-text') {
        void onRecallToComposer(item.id)
      }
      return
    }
    if (item.edit.kind !== 'editable-text') return
    setEditingId(item.id)
    setDraft(item.edit.text)
  }
  const closeEdit = () => {
    setEditingId(null)
    setDraft('')
  }
  const saveEdit = (itemId: string) => {
    void onUpdate(itemId, {
      kind: 'edit',
      content: [{ type: 'text', text: draft }],
    }).then(accepted => {
      if (accepted) closeEdit()
    })
  }

  let queuedCursor = 0

  return (
    <section className={styles.dock} aria-label="消息队列" data-queue-dock="true">
      <div className={styles.panel}>
        {queue.totalCount > 1 && (
          <button
            className={styles.header}
            type="button"
            aria-controls={listId}
            aria-expanded={expanded}
            aria-label={expanded ? '收起待处理消息' : '展开待处理消息'}
            disabled={interactionActive}
            onClick={() => {
              setCollapsed(value => !value)
            }}
          >
            <span className={styles.lead} aria-hidden="true">
              <ListOrdered size={14} />
            </span>
            <span className={styles.count}>待处理消息</span>
            <span className={styles.badge}>{String(queue.totalCount)}</span>
            {!expanded && <span className={styles.summary}>{visible[0]?.preview}</span>}
            <span className={styles.chevron} aria-hidden="true">
              {expanded ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
            </span>
          </button>
        )}
        <ol id={listId} className={styles.list} aria-label="待处理消息列表" hidden={!listVisible}>
          {visible.map(item => {
            const queuedIndex = item.placement === 'queued' ? queuedCursor++ : -1
            return (
              <QueueDockRow
                key={item.id}
                item={item}
                queuedIndex={queuedIndex}
                updating={updatingIds.includes(item.id)}
                editing={editingId === item.id}
                draft={draft}
                running={running}
                allowPromoteWhenIdle={allowPromoteWhenIdle}
                hasRecall={onRecallToComposer !== undefined}
                reorderable={canReorder}
                dragging={reorder.draggedId === item.id}
                dropPlacement={
                  reorder.dropPreview?.targetId === item.id
                    ? reorder.dropPreview.placement
                    : undefined
                }
                gripRef={node => {
                  reorder.setItemRef(item.id, node)
                }}
                onDraftChange={setDraft}
                onBeginEdit={beginEdit}
                onSaveEdit={saveEdit}
                onCancelEdit={closeEdit}
                onUpdate={onUpdate}
                onStartDrag={reorder.startDrag}
                onDragOver={reorder.dragOver}
                onDrop={reorder.dropOn}
                onEndDrag={reorder.endDrag}
                onMoveByKeyboard={reorder.moveByKeyboard}
              />
            )
          })}
        </ol>
        {listVisible && queue.omittedCount > 0 && (
          <p className={styles.overflowNotice} role="status">
            另有 {queue.omittedCount} 条未显示；前面的消息处理后会自动出现。
          </p>
        )}
      </div>
    </section>
  )
}
