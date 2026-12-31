/**
 * 输入区工作区胶囊下拉菜单内容：运行在 renderer。
 * 展示按当前排序规则排列的工作区列表，支持拖拽与 `Alt + 上/下方向键` 手动调序代码项目，
 * 并在左侧栏收起态保留整组关闭与打开项目管理入口。
 */
import { Check, FolderKanban, FolderPlus, GripVertical, X } from 'lucide-react'
import { useRef, type DragEvent, type KeyboardEvent, type PointerEvent } from 'react'
import { WORK_PROJECT_ID } from '../../domain/project.ts'
import {
  useProjectDragReorder,
  type ProjectDropPreview,
} from '../../hooks/useProjectDragReorder.ts'
import { SessionRunningIndicator } from '../../shared/ui/SessionRunningIndicator.tsx'
import type { WorkTabGroup } from '../workspace-tabs/work-tab-groups.ts'
import type { WorkspaceMenuEntry } from './workspace-bar-model.ts'
import styles from './ComposerWorkspaceBar.module.css'

function joinClasses(...names: readonly (string | undefined | false)[]): string {
  return names.filter(Boolean).join(' ')
}

function isReorderableEntry(entry: WorkspaceMenuEntry): boolean {
  return entry.project !== undefined && entry.project.id !== WORK_PROJECT_ID
}

function WorkspaceMenuEntryRow({
  entry,
  reorderable,
  isDraggingAny,
  dragging,
  dropPlacement,
  showCloseGroup,
  buttonRef,
  onSelect,
  onCloseGroup,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onMoveByKeyboard,
}: {
  readonly entry: WorkspaceMenuEntry
  readonly reorderable: boolean
  readonly isDraggingAny: boolean
  readonly dragging: boolean
  readonly dropPlacement: ProjectDropPreview['placement'] | undefined
  readonly showCloseGroup: boolean
  readonly buttonRef: (node: HTMLButtonElement | null) => void
  readonly onSelect: (entry: WorkspaceMenuEntry) => void
  readonly onCloseGroup: (group: WorkTabGroup) => void
  readonly onDragStart: (event: DragEvent<HTMLElement>, projectId: string) => void
  readonly onDragOver: (event: DragEvent<HTMLElement>, projectId: string) => void
  readonly onDrop: (event: DragEvent<HTMLElement>, projectId: string) => void
  readonly onDragEnd: () => void
  readonly onMoveByKeyboard: (projectId: string, delta: -1 | 1) => void
}) {
  // HTML5 dragstart 的 event.target 为可拖拽行自身而非按下鼠标的子按钮，需在 pointerdown 阶段记录起点。
  const pointerStartedOnActionRef = useRef(false)

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    pointerStartedOnActionRef.current =
      event.target instanceof Element && event.target.closest('.session-group-close') !== null
  }

  const clearPointerOrigin = () => {
    pointerStartedOnActionRef.current = false
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!reorderable || !event.altKey) return
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    event.stopPropagation()
    onMoveByKeyboard(entry.id, event.key === 'ArrowUp' ? -1 : 1)
  }

  return (
    <div
      data-project-id={entry.id}
      data-reorderable={reorderable ? 'true' : undefined}
      className={joinClasses(
        styles.row,
        dragging && styles.rowDragging,
        dropPlacement === 'before' && styles.rowDropBefore,
        dropPlacement === 'after' && styles.rowDropAfter,
      )}
      draggable={reorderable}
      onPointerDown={handlePointerDown}
      onPointerUp={clearPointerOrigin}
      onPointerCancel={clearPointerOrigin}
      onDragStart={event => {
        const startedOnClose =
          pointerStartedOnActionRef.current ||
          (event.target instanceof Element && event.target.closest('.session-group-close') !== null)
        pointerStartedOnActionRef.current = false
        if (!reorderable || startedOnClose) {
          event.preventDefault()
          return
        }
        onDragStart(event, entry.id)
      }}
      onDragOver={event => {
        if (!reorderable) return
        onDragOver(event, entry.id)
      }}
      onDrop={event => {
        if (!reorderable) return
        onDrop(event, entry.id)
      }}
      onDragEnd={event => {
        pointerStartedOnActionRef.current = false
        if (!reorderable) return
        event.stopPropagation()
        onDragEnd()
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        role="menuitemradio"
        aria-checked={entry.isSelected}
        className={joinClasses(styles.option, reorderable && styles.optionReorderable)}
        onKeyDown={handleKeyDown}
        onClick={() => {
          if (isDraggingAny) return
          onSelect(entry)
        }}
      >
        {reorderable && (
          <span className={styles.grip} aria-hidden="true">
            <GripVertical size={12} />
          </span>
        )}
        <span className={styles.mark}>
          {entry.isSelected && <Check size={14} aria-hidden="true" />}
        </span>
        <span className={styles.optionText}>
          <strong>{entry.name}</strong>
          <small>{entry.detail}</small>
        </span>
        {entry.running && <SessionRunningIndicator size={13} />}
        {entry.unreadCount > 0 && (
          <span className={styles.unreadBadge} aria-label="有未读更新">
            {entry.unreadCount}
          </span>
        )}
      </button>
      {showCloseGroup && entry.group !== undefined && entry.group.tabs.length > 0 && (
        <button
          type="button"
          role="menuitem"
          className={joinClasses('session-group-close', styles.closeGroup)}
          aria-label={`关闭 ${entry.name} 的全部标签`}
          title="关闭此项目的全部标签"
          onClick={() => {
            onCloseGroup(entry.group!)
          }}
        >
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

/** 渲染输入区工作区胶囊下拉菜单项，支持代码项目手动拖拽与键盘调序。 */
export function ComposerWorkspaceMenuContent({
  open,
  entries,
  canCreateWorkspace,
  showCloseGroup,
  onSelect,
  onReorderProjects,
  onCloseGroup,
  onCreate,
  onOpenProjectManagement,
}: {
  readonly open: boolean
  readonly entries: readonly WorkspaceMenuEntry[]
  readonly canCreateWorkspace: boolean
  readonly showCloseGroup: boolean
  readonly onSelect: (entry: WorkspaceMenuEntry) => void
  readonly onReorderProjects?: ((orderedProjectIds: readonly string[]) => void) | undefined
  readonly onCloseGroup: (group: WorkTabGroup) => void
  readonly onCreate: () => void
  readonly onOpenProjectManagement: () => void
}) {
  const codeProjectIds = entries.filter(isReorderableEntry).map(entry => entry.id)
  const canReorder = onReorderProjects !== undefined && codeProjectIds.length > 1
  const reorder = useProjectDragReorder<HTMLButtonElement>({
    active: open,
    orderedIds: codeProjectIds,
    onReorder: onReorderProjects,
  })

  return (
    <>
      {entries.length === 0 ? (
        <p className={styles.empty}>暂无可用项目</p>
      ) : (
        entries.map(entry => (
          <WorkspaceMenuEntryRow
            key={entry.id}
            entry={entry}
            reorderable={canReorder && isReorderableEntry(entry)}
            isDraggingAny={reorder.draggedId !== null}
            dragging={reorder.draggedId === entry.id}
            dropPlacement={
              reorder.dropPreview?.targetId === entry.id ? reorder.dropPreview.placement : undefined
            }
            showCloseGroup={showCloseGroup}
            buttonRef={node => {
              reorder.setItemRef(entry.id, node)
            }}
            onSelect={onSelect}
            onCloseGroup={onCloseGroup}
            onDragStart={reorder.startDrag}
            onDragOver={reorder.dragOver}
            onDrop={reorder.dropOn}
            onDragEnd={reorder.endDrag}
            onMoveByKeyboard={reorder.moveByKeyboard}
          />
        ))
      )}
      {canCreateWorkspace && (
        <>
          {entries.length > 0 && <hr className={styles.divider} />}
          <button type="button" role="menuitem" className={styles.createAction} onClick={onCreate}>
            <FolderPlus size={14} aria-hidden="true" />
            <span>打开项目目录…</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={styles.createAction}
            onClick={onOpenProjectManagement}
          >
            <FolderKanban size={14} aria-hidden="true" />
            <span>项目管理…</span>
          </button>
        </>
      )}
    </>
  )
}
