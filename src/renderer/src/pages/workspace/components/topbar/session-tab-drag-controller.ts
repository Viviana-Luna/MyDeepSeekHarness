/**
 * 顶部工作标签指针按压、行内重排与下拉拖出分屏控制器：
 * 在单次指针手势内协调标签横向重排、边界自动滚轨与向下拉出分屏（detach/move/drop/cancel），
 * 并在松手时统一提交顺序或取消回弹。
 * 运行在 renderer；持有全局 pointer/click/keydown/blur/resize 事件与 rAF 句柄，由 `dispose()` 释放。
 */
import type { SessionTabGlassNodes, SessionTabGlassRuntime } from './session-tab-glass-engine.ts'

/** 标签向下拖出分屏各阶段的回调签名。 */
export type SessionTabDragHandler = (
  id: string,
  x: number,
  y: number,
  phase: 'detach' | 'move' | 'drop' | 'cancel',
) => boolean

/** 指针控制器对外暴露的状态查询与释放接口。 */
export interface SessionTabDragController {
  isPointerActive(): boolean
  dispose(): void
}

interface DragGestureState {
  pointerId: number
  grabOffset: number
  maxDistance: number
  startX: number
  startY: number
  lastX: number
  lastY: number
  draggedTab: HTMLButtonElement | null
  fromIndex: number
  toIndex: number
  suppressClick: boolean
  detached: boolean
  layoutFrameId: number
}

interface DragControllerContext {
  readonly nodes: SessionTabGlassNodes
  readonly runtime: SessionTabGlassRuntime
  readonly gesture: DragGestureState
  readonly onReorder: (id: string, index: number) => void
  readonly getDragHandler: () => SessionTabDragHandler | undefined
}

const DRAG_ACTIVATION_PX = 4
const DETACH_VERTICAL_PX = 10
const EDGE_SCROLL_ZONE_PX = 32
const EDGE_SCROLL_STEP_PX = 16

function findUnitElement(tab: HTMLElement): HTMLElement {
  return tab.closest<HTMLElement>('[data-tab-unit]')!
}

function listTabUnits(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('[data-tab-unit]')]
}

function readItemCenterInRoot(item: HTMLElement): number {
  const unit = findUnitElement(item)
  if (item === unit) return unit.offsetLeft + unit.offsetWidth / 2
  const shell = item.parentElement
  return unit.offsetLeft + (shell?.offsetLeft ?? 0) + (shell?.offsetWidth ?? 0) / 2
}

function computeUnitReorderShift(options: {
  readonly unit: HTMLElement
  readonly movingUnit: HTMLElement
  readonly index: number
  readonly fromIndex: number
  readonly toIndex: number
  readonly dragCenter: number
}): number {
  const { unit, movingUnit, index, fromIndex, toIndex, dragCenter } = options
  if (unit === movingUnit) {
    return dragCenter - readItemCenterInRoot(unit)
  }
  if (index > fromIndex && index <= toIndex) {
    return -movingUnit.offsetWidth
  }
  if (index < fromIndex && index >= toIndex) {
    return movingUnit.offsetWidth
  }
  return 0
}

function clearDragDomAttributes(root: HTMLElement): void {
  for (const unit of listTabUnits(root)) {
    unit.style.transform = ''
    delete unit.dataset.dragging
    delete unit.dataset.detached
  }
  for (const tab of root.querySelectorAll<HTMLButtonElement>('.session-tab')) {
    const shell = tab.parentElement
    if (shell === null) continue
    shell.style.transform = ''
    delete shell.dataset.dragging
    delete shell.dataset.pressed
    delete shell.dataset.detached
  }
  delete root.dataset.reordering
  root.style.removeProperty('--tab-drop-left')
  root.style.removeProperty('--tab-drop-width')
}

function applyReorderFrame(ctx: DragControllerContext): void {
  const { nodes, runtime, gesture } = ctx
  gesture.layoutFrameId = 0
  if (gesture.pointerId < 0 || gesture.draggedTab === null || gesture.detached) return

  const units = listTabUnits(nodes.root)
  const firstUnit = units[0]
  const lastUnit = units.at(-1)
  if (firstUnit === undefined || lastUnit === undefined) return

  const stripBounds = nodes.strip.getBoundingClientRect()
  if (gesture.lastX < stripBounds.left + EDGE_SCROLL_ZONE_PX) {
    nodes.strip.scrollLeft -= EDGE_SCROLL_STEP_PX
  } else if (gesture.lastX > stripBounds.right - EDGE_SCROLL_ZONE_PX) {
    nodes.strip.scrollLeft += EDGE_SCROLL_STEP_PX
  }

  const movingUnit = findUnitElement(gesture.draggedTab)
  const halfWidth = movingUnit.offsetWidth / 2
  const minCenter = firstUnit.offsetLeft + halfWidth
  const maxCenter = lastUnit.offsetLeft + lastUnit.offsetWidth - halfWidth
  const rawCenter = gesture.lastX - nodes.root.getBoundingClientRect().left - gesture.grabOffset
  const dragCenter = Math.max(minCenter, Math.min(maxCenter, rawCenter))

  gesture.toIndex = units.reduce((bestIndex, candidate, index) => {
    const candidateDist = Math.abs(readItemCenterInRoot(candidate) - dragCenter)
    const bestDist = Math.abs(readItemCenterInRoot(units[bestIndex]!) - dragCenter)
    return candidateDist < bestDist ? index : bestIndex
  }, 0)

  nodes.root.dataset.reordering = 'true'
  const targetUnit = units[gesture.toIndex]!
  const markerLeft =
    gesture.fromIndex < gesture.toIndex
      ? targetUnit.offsetLeft + targetUnit.offsetWidth - movingUnit.offsetWidth
      : targetUnit.offsetLeft
  nodes.root.style.setProperty('--tab-drop-left', `${String(markerLeft)}px`)
  nodes.root.style.setProperty('--tab-drop-width', `${String(movingUnit.offsetWidth)}px`)

  units.forEach((unit, index) => {
    const shift = computeUnitReorderShift({
      unit,
      movingUnit,
      index,
      fromIndex: gesture.fromIndex,
      toIndex: gesture.toIndex,
      dragCenter,
    })
    unit.style.transform = `translateX(${String(shift)}px)`
    if (unit === movingUnit) unit.dataset.dragging = 'true'
    const selectedTab = unit.querySelector<HTMLElement>('.session-tab[aria-selected="true"]')
    if (selectedTab !== null) {
      runtime.setDragLensX(readItemCenterInRoot(selectedTab) + shift)
    }
  })
  runtime.paint()
}

function releaseDragGesture(ctx: DragControllerContext, cancelled: boolean): void {
  const { nodes, runtime, gesture, onReorder, getDragHandler } = ctx
  if (gesture.pointerId < 0) return
  if (gesture.layoutFrameId !== 0) {
    cancelAnimationFrame(gesture.layoutFrameId)
    gesture.layoutFrameId = 0
    // 松手前补算挂起帧的最终索引，防止同帧内 pointermove + pointerup 丢失重排目标。
    if (!cancelled && !gesture.detached && gesture.maxDistance > DRAG_ACTIVATION_PX) {
      applyReorderFrame(ctx)
    }
  }

  const capturedPointer = gesture.pointerId
  gesture.pointerId = -1
  runtime.setPointerActive(false)
  runtime.setPressureTarget(0)
  runtime.resetVelocity()
  delete nodes.lens.dataset.pressed
  if (nodes.strip.hasPointerCapture?.(capturedPointer)) {
    nodes.strip.releasePointerCapture?.(capturedPointer)
  }

  gesture.suppressClick = gesture.maxDistance > DRAG_ACTIVATION_PX
  const tabId = gesture.draggedTab?.dataset.sessionTab
  const units = listTabUnits(nodes.root)
  const targetIndex = units[gesture.toIndex] === undefined ? -1 : gesture.toIndex
  clearDragDomAttributes(nodes.root)
  gesture.draggedTab = null

  const dragPhase = cancelled ? 'cancel' : 'drop'
  const handledDrop =
    tabId !== undefined && gesture.detached
      ? Boolean(getDragHandler()?.(tabId, gesture.lastX, gesture.lastY, dragPhase))
      : false
  const shouldCommitReorder =
    !cancelled &&
    !gesture.detached &&
    !handledDrop &&
    gesture.maxDistance > DRAG_ACTIVATION_PX &&
    tabId !== undefined &&
    targetIndex >= 0
  if (shouldCommitReorder) {
    onReorder(tabId, targetIndex)
  }
  runtime.syncTarget(false)
}

function handleDragPointerDown(ctx: DragControllerContext, event: PointerEvent): void {
  const { nodes, runtime, gesture } = ctx
  if (event.button !== 0 || !event.isPrimary || !(event.target instanceof Element)) return
  gesture.suppressClick = false
  gesture.detached = false
  const tab = event.target.closest<HTMLButtonElement>('.session-tab')
  if (tab === null) return

  const unit = findUnitElement(tab)
  gesture.draggedTab = tab
  gesture.fromIndex = listTabUnits(nodes.root).indexOf(unit)
  gesture.toIndex = gesture.fromIndex
  gesture.pointerId = event.pointerId
  gesture.grabOffset =
    event.clientX - nodes.root.getBoundingClientRect().left - readItemCenterInRoot(unit)
  gesture.maxDistance = 0
  gesture.startX = event.clientX
  gesture.lastX = event.clientX
  gesture.startY = event.clientY
  gesture.lastY = event.clientY

  runtime.setPointerActive(true)
  runtime.resetVelocity()
  const isSelected = tab.getAttribute('aria-selected') === 'true'
  runtime.setPressureTarget(isSelected ? 1 : 0)
  if (isSelected) nodes.lens.dataset.pressed = 'true'
  if (tab.parentElement !== null) tab.parentElement.dataset.pressed = 'true'
  // 禁止在 pointerdown 中编程调用 tab.focus()，防止从输入框切到鼠标点标签时继承 :focus-visible 蓝框。
  runtime.wake()
}

function handleDragPointerMove(ctx: DragControllerContext, event: PointerEvent): void {
  const { nodes, gesture, getDragHandler } = ctx
  if (event.pointerId !== gesture.pointerId || gesture.draggedTab === null) return
  gesture.lastX = event.clientX
  gesture.lastY = event.clientY
  gesture.maxDistance = Math.max(
    gesture.maxDistance,
    Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY),
  )
  if (gesture.maxDistance <= DRAG_ACTIVATION_PX) return

  // 越过阈值后才捕获指针，保留普通单击的原始按钮目标。
  if (!nodes.strip.hasPointerCapture?.(gesture.pointerId)) {
    nodes.strip.setPointerCapture?.(gesture.pointerId)
  }

  const tabId = gesture.draggedTab.dataset.sessionTab
  if (!gesture.detached && event.clientY - gesture.startY > DETACH_VERTICAL_PX) {
    gesture.detached = true
    if (gesture.layoutFrameId !== 0) {
      cancelAnimationFrame(gesture.layoutFrameId)
      gesture.layoutFrameId = 0
    }
    clearDragDomAttributes(nodes.root)
    findUnitElement(gesture.draggedTab).dataset.detached = 'true'
    if (tabId) getDragHandler()?.(tabId, event.clientX, event.clientY, 'detach')
  }
  if (gesture.detached) {
    if (tabId) getDragHandler()?.(tabId, event.clientX, event.clientY, 'move')
    event.preventDefault()
    return
  }
  // 将高频 pointermove 折叠进单次 rAF，避免高回报率鼠标在同帧内重复触发布局重排。
  if (gesture.layoutFrameId === 0) {
    gesture.layoutFrameId = requestAnimationFrame(() => applyReorderFrame(ctx))
  }
  event.preventDefault()
}

function createInitialGestureState(): DragGestureState {
  return {
    pointerId: -1,
    grabOffset: 0,
    maxDistance: 0,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    draggedTab: null,
    fromIndex: -1,
    toIndex: -1,
    suppressClick: false,
    detached: false,
    layoutFrameId: 0,
  }
}

/** 挂载顶部标签栏的指针按压、拖拽排序与拖出分屏事件控制。 */
export function attachSessionTabDragController(options: {
  readonly nodes: SessionTabGlassNodes
  readonly runtime: SessionTabGlassRuntime
  readonly onReorder: (id: string, index: number) => void
  readonly getDragHandler: () => SessionTabDragHandler | undefined
}): SessionTabDragController {
  const ctx: DragControllerContext = {
    ...options,
    gesture: createInitialGestureState(),
  }
  const { nodes, runtime, gesture, getDragHandler } = ctx

  const onPointerDown = (event: PointerEvent) => handleDragPointerDown(ctx, event)
  const onPointerMove = (event: PointerEvent) => handleDragPointerMove(ctx, event)
  const onPointerEnd = (event: PointerEvent) => {
    if (event.pointerId === gesture.pointerId) {
      releaseDragGesture(ctx, event.type !== 'pointerup')
    }
  }
  const onCaptureClick = (event: MouseEvent) => {
    if (gesture.suppressClick && event.detail > 0) {
      gesture.suppressClick = false
      event.preventDefault()
      event.stopPropagation()
      return
    }
    gesture.suppressClick = false
    if (event.detail === 0) runtime.markNextSyncSkipMotion()
  }
  const onCancel = () => releaseDragGesture(ctx, true)
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && gesture.pointerId >= 0) {
      event.preventDefault()
      releaseDragGesture(ctx, true)
    }
  }

  nodes.strip.addEventListener('pointerdown', onPointerDown)
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerEnd)
  window.addEventListener('pointercancel', onPointerEnd)
  nodes.strip.addEventListener('lostpointercapture', onPointerEnd)
  nodes.strip.addEventListener('click', onCaptureClick, true)
  window.addEventListener('blur', onCancel)
  window.addEventListener('resize', onCancel)
  window.addEventListener('keydown', onKeyDown)

  return {
    isPointerActive: () => gesture.pointerId >= 0,
    dispose() {
      cancelAnimationFrame(gesture.layoutFrameId)
      nodes.strip.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerEnd)
      window.removeEventListener('pointercancel', onPointerEnd)
      nodes.strip.removeEventListener('lostpointercapture', onPointerEnd)
      nodes.strip.removeEventListener('click', onCaptureClick, true)
      window.removeEventListener('blur', onCancel)
      window.removeEventListener('resize', onCancel)
      window.removeEventListener('keydown', onKeyDown)
      if (gesture.pointerId >= 0 && nodes.strip.hasPointerCapture?.(gesture.pointerId)) {
        nodes.strip.releasePointerCapture?.(gesture.pointerId)
      }
      if (gesture.detached && gesture.draggedTab?.dataset.sessionTab) {
        getDragHandler()?.(
          gesture.draggedTab.dataset.sessionTab,
          gesture.lastX,
          gesture.lastY,
          'cancel',
        )
      }
      clearDragDomAttributes(nodes.root)
    },
  }
}
