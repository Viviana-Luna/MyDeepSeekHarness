/**
 * 项目列表拖拽与键盘（`Alt + 上/下方向键`）手动调序共用 Hook：运行在 renderer。
 * 供顶部项目选择器、输入区工作区胶囊与「设置 → 项目管理」列表复用，不持有定时器或外部句柄。
 */
import { useEffect, useRef, useState, type DragEvent } from 'react'
import { moveProjectIdByOffset, reorderProjectIds } from '../domain/project-order.ts'

/** 列表拖拽放置位置预览状态。 */
export interface ProjectDropPreview {
  readonly targetId: string
  readonly placement: 'before' | 'after'
}

interface DragStateRefs {
  draggedId: string | null
  dropPreview: ProjectDropPreview | null
}

function dropPlacementFor(event: DragEvent<HTMLElement>): ProjectDropPreview['placement'] {
  const bounds = event.currentTarget.getBoundingClientRect()
  return event.clientY >= bounds.top + bounds.height / 2 ? 'after' : 'before'
}

function nextDropPreview(
  current: ProjectDropPreview | null,
  targetId: string,
  placement: ProjectDropPreview['placement'],
): ProjectDropPreview {
  if (current !== null && current.targetId === targetId && current.placement === placement) {
    return current
  }
  return { targetId, placement }
}

function usePendingFocusRestore<TElement extends HTMLElement>(
  active: boolean,
  orderedIds: readonly string[],
  itemRefs: React.RefObject<Map<string, TElement>>,
  pendingFocusIdRef: React.RefObject<string | null>,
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
  readonly liveRef: React.RefObject<DragStateRefs>
  readonly setDraggedId: (value: string | null) => void
  readonly setDropPreview: (value: ProjectDropPreview | null) => void
  readonly onDragBegin?: (() => void) | undefined
  readonly onReorder?: ((orderedProjectIds: readonly string[]) => void) | undefined
}) {
  const { orderedIds, liveRef, setDraggedId, setDropPreview, onDragBegin, onReorder } = options
  const endDrag = () => {
    liveRef.current.draggedId = null
    liveRef.current.dropPreview = null
    setDraggedId(null)
    setDropPreview(null)
  }
  const startDrag = (event: DragEvent<HTMLElement>, projectId: string) => {
    event.stopPropagation()
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', projectId)
    onDragBegin?.()
    liveRef.current.draggedId = projectId
    liveRef.current.dropPreview = null
    setDraggedId(projectId)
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
    const nextOrder = reorderProjectIds({
      orderedIds,
      draggedId: activeDraggedId,
      targetId,
      placement,
    })
    endDrag()
    if (nextOrder !== null) onReorder?.(nextOrder)
  }
  return { startDrag, dragOver, dropOn, endDrag }
}

/** 管理代码项目列表的 HTML5 拖拽排序与 `Alt + 上/下方向键` 键盘调序及焦点保持。 */
export function useProjectDragReorder<TElement extends HTMLElement>(options: {
  readonly active?: boolean | undefined
  readonly orderedIds: readonly string[]
  readonly onDragBegin?: (() => void) | undefined
  readonly onReorder?: ((orderedProjectIds: readonly string[]) => void) | undefined
}) {
  const { active = true, orderedIds, onDragBegin, onReorder } = options
  const [draggedId, setDraggedId] = useState<string | null>(null)
  const [dropPreview, setDropPreview] = useState<ProjectDropPreview | null>(null)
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

  const moveByKeyboard = (projectId: string, delta: -1 | 1) => {
    onDragBegin?.()
    const nextOrder = moveProjectIdByOffset(orderedIds, projectId, delta)
    if (nextOrder === null) return
    pendingFocusIdRef.current = projectId
    onReorder?.(nextOrder)
  }

  const setItemRef = (projectId: string, node: TElement | null) => {
    if (node === null) itemRefs.current.delete(projectId)
    else itemRefs.current.set(projectId, node)
  }

  return {
    draggedId,
    dropPreview,
    setItemRef,
    ...handlers,
    moveByKeyboard,
  }
}
