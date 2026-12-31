/**
 * 通用纵向列表拖拽与键盘（`Alt + 上/下方向键`）手动调序 Hook：运行在 renderer。
 * 提供纯列表重排函数与 HTML5 Drag & Drop 状态管理，供项目列表、待发消息队列等场景共用；
 * 不持有定时器或外部资源句柄。
 */
import { useEffect, useRef, useState, type DragEvent, type RefObject } from 'react'

/** 列表项拖拽放置位置预览状态。 */
export interface ListDropPreview {
  readonly targetId: string
  readonly placement: 'before' | 'after'
}

/** 单次列表重排计算结果，同时给出完整新顺序与被移动项的目标下标。 */
export interface ListReorderOutcome {
  readonly orderedIds: readonly string[]
  readonly movedId: string
  readonly targetIndex: number
}

interface DragStateRefs {
  draggedId: string | null
  dropPreview: ListDropPreview | null
}

/** 按拖放目标及前后位置计算新顺序；顺序未变化或标识缺失时返回 null。 */
export function reorderListIds(options: {
  readonly orderedIds: readonly string[]
  readonly draggedId: string
  readonly targetId: string
  readonly placement: ListDropPreview['placement']
}): ListReorderOutcome | null {
  const { orderedIds, draggedId, targetId, placement } = options
  if (draggedId === targetId) return null
  const fromIndex = orderedIds.indexOf(draggedId)
  const targetIndex = orderedIds.indexOf(targetId)
  if (fromIndex < 0 || targetIndex < 0) return null
  const next = [...orderedIds]
  next.splice(fromIndex, 1)
  const adjustedTarget = next.indexOf(targetId)
  if (adjustedTarget < 0) return null
  const insertAt = placement === 'after' ? adjustedTarget + 1 : adjustedTarget
  next.splice(insertAt, 0, draggedId)
  if (next.every((id, index) => id === orderedIds[index])) return null
  return { orderedIds: next, movedId: draggedId, targetIndex: insertAt }
}

/** 将指定条目沿列表方向移动一步（`-1` 上移 / `1` 下移）；到达边界时返回 null。 */
export function moveListIdByOffset(
  orderedIds: readonly string[],
  itemId: string,
  delta: -1 | 1,
): ListReorderOutcome | null {
  const fromIndex = orderedIds.indexOf(itemId)
  if (fromIndex < 0) return null
  const targetIndex = fromIndex + delta
  if (targetIndex < 0 || targetIndex >= orderedIds.length) return null
  const next = [...orderedIds]
  next.splice(fromIndex, 1)
  next.splice(targetIndex, 0, itemId)
  return { orderedIds: next, movedId: itemId, targetIndex }
}

function dropPlacementFor(event: DragEvent<HTMLElement>): ListDropPreview['placement'] {
  const bounds = event.currentTarget.getBoundingClientRect()
  return event.clientY >= bounds.top + bounds.height / 2 ? 'after' : 'before'
}

function nextDropPreview(
  current: ListDropPreview | null,
  targetId: string,
  placement: ListDropPreview['placement'],
): ListDropPreview {
  if (current !== null && current.targetId === targetId && current.placement === placement) {
    return current
  }
  return { targetId, placement }
}

function usePendingFocusRestore<TElement extends HTMLElement>(
  active: boolean,
  orderedIds: readonly string[],
  itemRefs: RefObject<Map<string, TElement>>,
  pendingFocusIdRef: RefObject<string | null>,
): void {
  useEffect(() => {
    const focusId = pendingFocusIdRef.current
    if (!active || focusId === null) return
    pendingFocusIdRef.current = null
    itemRefs.current.get(focusId)?.focus()
  }, [active, itemRefs, orderedIds, pendingFocusIdRef])
}

function createDragHandlers(options: {
  readonly orderedIds: readonly string[]
  readonly liveRef: RefObject<DragStateRefs>
  readonly setDraggedId: (value: string | null) => void
  readonly setDropPreview: (value: ListDropPreview | null) => void
  readonly onDragBegin?: (() => void) | undefined
  readonly onReorder?: ((outcome: ListReorderOutcome) => void) | undefined
}) {
  const { orderedIds, liveRef, setDraggedId, setDropPreview, onDragBegin, onReorder } = options
  const endDrag = () => {
    liveRef.current.draggedId = null
    liveRef.current.dropPreview = null
    setDraggedId(null)
    setDropPreview(null)
  }
  const startDrag = (event: DragEvent<HTMLElement>, itemId: string) => {
    event.stopPropagation()
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', itemId)
    onDragBegin?.()
    liveRef.current.draggedId = itemId
    liveRef.current.dropPreview = null
    setDraggedId(itemId)
    setDropPreview(null)
  }
  const dragOver = (event: DragEvent<HTMLElement>, targetId: string) => {
    const activeDraggedId = liveRef.current.draggedId
    if (activeDraggedId === null) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'move'
    if (activeDraggedId === targetId) {
      liveRef.current.dropPreview = null
      setDropPreview(null)
      return
    }
    const next = nextDropPreview(liveRef.current.dropPreview, targetId, dropPlacementFor(event))
    liveRef.current.dropPreview = next
    setDropPreview(next)
  }
  const dropOn = (event: DragEvent<HTMLElement>, targetId: string) => {
    const activeDraggedId = liveRef.current.draggedId
    if (activeDraggedId === null) return
    event.preventDefault()
    event.stopPropagation()
    const preview = liveRef.current.dropPreview
    const placement = preview?.targetId === targetId ? preview.placement : dropPlacementFor(event)
    const outcome = reorderListIds({
      orderedIds,
      draggedId: activeDraggedId,
      targetId,
      placement,
    })
    endDrag()
    if (outcome !== null) onReorder?.(outcome)
  }
  return { startDrag, dragOver, dropOn, endDrag }
}

/** 管理纵向列表的 HTML5 拖拽重排与 `Alt + 上/下方向键` 键盘调序及焦点保持。 */
export function useListDragReorder<TElement extends HTMLElement>(options: {
  readonly active?: boolean | undefined
  readonly orderedIds: readonly string[]
  readonly onDragBegin?: (() => void) | undefined
  readonly onReorder?: ((outcome: ListReorderOutcome) => void) | undefined
}) {
  const { active = true, orderedIds, onDragBegin, onReorder } = options
  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [dropPreview, setDropPreview] = useState<ListDropPreview | null>(null)
  // 同步镜像当前拖拽态，避免极快拖放或同帧事件链在 React 状态提交前读到空值。
  const liveRef = useRef<DragStateRefs>({ draggedId: null, dropPreview: null })
  const itemRefs = useRef<Map<string, TElement>>(new Map())
  const pendingFocusIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (!active) {
      liveRef.current.draggedId = null
      liveRef.current.dropPreview = null
      setDraggedId(null)
      setDropPreview(null)
      pendingFocusIdRef.current = null
    }
  }, [active])

  usePendingFocusRestore(active, orderedIds, itemRefs, pendingFocusIdRef)

  const handlers = createDragHandlers({
    orderedIds,
    liveRef,
    setDraggedId,
    setDropPreview,
    onDragBegin,
    onReorder,
  })

  const moveByKeyboard = (itemId: string, delta: -1 | 1) => {
    onDragBegin?.()
    const outcome = moveListIdByOffset(orderedIds, itemId, delta)
    if (outcome === null) return
    pendingFocusIdRef.current = itemId
    onReorder?.(outcome)
  }

  const setItemRef = (itemId: string, node: TElement | null) => {
    if (node === null) itemRefs.current.delete(itemId)
    else itemRefs.current.set(itemId, node)
  }

  return {
    draggedId,
    dropPreview,
    setItemRef,
    ...handlers,
    moveByKeyboard,
  }
}
