/**
 * 顶部工作标签拖出分屏与位置交换控制器 Hook：
 * 负责生成脱轨预览卡片的 DOM 快照（保留滚动偏移与草稿正文并剥离危险节点）、
 * 实时计算工作区左右分屏/交换投放区域，以及落位或取消回弹动画。
 * 运行在 renderer；持有 rAF、WAAPI 动画句柄与 ResizeObserver，并维护 `document.body.dataset.workbenchDragging`，卸载时统一清理。
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type {
  WorkSplitGroup,
  WorkTab,
  useWorkspaceTabs,
} from '../../../../features/workspace-tabs/WorkspaceTabsProvider.tsx'

/** 当前拖出标签对应的分屏或交换投放区几何信息。 */
export interface TabSplitDropZone {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
  readonly leftWidth: number
  readonly side: 'left' | 'right'
  readonly action: 'split' | 'swap'
}

/** 正在拖出轨道的标签预览卡片数据。 */
export interface TabDragPreviewState {
  readonly tab: WorkTab
  readonly excerpt: string
}

interface ClonedScrollPosition {
  readonly element: HTMLElement
  readonly top: number
  readonly left: number
}

interface TabDragSplitOptions {
  readonly tabs: readonly WorkTab[]
  readonly resources: readonly WorkTab[]
  readonly selectedId: string | null
  readonly sessionDrafts: Readonly<Record<string, string>> | undefined
  readonly terminalTabs: ReturnType<typeof useWorkspaceTabs>
}

interface PreviewTargetBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

interface DragPreviewRefs {
  readonly card: RefObject<HTMLDivElement | null>
  readonly content: RefObject<HTMLDivElement | null>
  readonly snapshot: { current: HTMLElement | null }
  readonly scrolls: { current: ClonedScrollPosition[] }
  readonly position: { current: { x: number; y: number; offsetX: number; offsetY: number } }
  readonly origin: { current: DOMRect | null }
  readonly animation: { current: Animation | null }
  readonly frame: { current: number }
  readonly tracking: { current: { id: string; x: number; y: number } | null }
}

const MIN_SPLIT_SURFACE_WIDTH_PX = 720
const PREVIEW_SNAPSHOT_WIDTH_PX = 288
const DEFAULT_WINDOW_GAP_PX = 8

function readSurfaceGap(surface: HTMLElement | null | undefined): number {
  if (!surface) return DEFAULT_WINDOW_GAP_PX
  return (
    Number.parseFloat(getComputedStyle(surface).getPropertyValue('--window-gap')) ||
    DEFAULT_WINDOW_GAP_PX
  )
}

function measureLeftPaneWidth(
  surface: HTMLElement | null | undefined,
  rect: DOMRect | undefined,
  displayedSplit: WorkSplitGroup | undefined,
): number {
  if (!surface || !rect) return 0
  if (displayedSplit !== undefined) {
    const leftPane = [
      ...surface.querySelectorAll<HTMLElement>(':scope > [data-work-panel]:not([hidden])'),
    ].find(pane => pane.dataset.workPanel === displayedSplit.tabs[0])
    if (leftPane !== undefined) return leftPane.getBoundingClientRect().width
  }
  return (rect.width - readSurfaceGap(surface)) / 2
}

function resolveDropSide(
  rect: DOMRect | undefined,
  leftWidth: number,
  x: number,
  y: number,
): 'left' | 'right' | null {
  if (
    rect === undefined ||
    rect.width < MIN_SPLIT_SURFACE_WIDTH_PX ||
    y < rect.top ||
    y > rect.bottom ||
    x < rect.left ||
    x > rect.right
  ) {
    return null
  }
  return x < rect.left + leftWidth ? 'left' : 'right'
}

function clonePaneSnapshot(pane: HTMLElement): {
  readonly clone: HTMLElement
  readonly scrolls: ClonedScrollPosition[]
} {
  const clone = pane.cloneNode(true) as HTMLElement
  const scrolls: ClonedScrollPosition[] = []
  const sourceNodes = [pane, ...pane.querySelectorAll<HTMLElement>('*')]
  const clonedNodes = [clone, ...clone.querySelectorAll<HTMLElement>('*')]
  sourceNodes.forEach((original, index) => {
    const copy = clonedNodes[index]!
    if (original.scrollTop || original.scrollLeft) {
      scrolls.push({ element: copy, top: original.scrollTop, left: original.scrollLeft })
    }
    if (original instanceof HTMLTextAreaElement && copy instanceof HTMLTextAreaElement) {
      copy.value = original.value
    }
  })

  clone.inert = true
  clone.removeAttribute('data-work-panel')
  clone.removeAttribute('hidden')
  // 剥离脚本、外部媒体与重复属性，保证预览快照静态安全且不干扰辅助技术索引。
  clone.querySelectorAll('script, iframe, video, audio, object, embed').forEach(node => {
    node.remove()
  })
  for (const node of [clone, ...clone.querySelectorAll<HTMLElement>('*')]) {
    node.removeAttribute('id')
    node.removeAttribute('name')
    node.removeAttribute('autofocus')
    node.removeAttribute('aria-controls')
  }

  const sourceCanvases = pane.querySelectorAll('canvas')
  clone.querySelectorAll('canvas').forEach((canvas, index) => {
    try {
      const image = document.createElement('img')
      image.src = sourceCanvases[index]!.toDataURL()
      image.style.cssText = canvas.style.cssText
      canvas.replaceWith(image)
    } catch {
      canvas.remove()
    }
  })

  const bounds = pane.getBoundingClientRect()
  const scale = PREVIEW_SNAPSHOT_WIDTH_PX / bounds.width
  clone.style.cssText = `position:absolute;inset:0;width:${String(bounds.width)}px;height:${String(bounds.height)}px;transform:scale(${String(scale)});transform-origin:top left;pointer-events:none`
  return { clone, scrolls }
}

function extractPaneExcerpt(
  pane: HTMLElement | undefined,
  tab: WorkTab,
  sessionDrafts: Readonly<Record<string, string>> | undefined,
): string {
  const address = pane?.querySelector<HTMLInputElement>('[aria-label="网页地址"]')?.value
  if (address) return address
  if (tab.kind === 'session') {
    const draft = sessionDrafts?.[tab.id]
    if (draft) return draft
  }
  const content = pane?.querySelector<HTMLElement>(
    '[aria-label="会话对话"], .cm-content, .xterm-screen, .workspace-view[role="status"]',
  )
  const text = (content?.innerText || content?.textContent)?.trim().slice(0, 900)
  return text || tab.description
}

function resolveTabSplitPartner(
  tabId: string,
  tabs: readonly WorkTab[],
  terminalTabs: ReturnType<typeof useWorkspaceTabs>,
): WorkTab | undefined {
  if (!terminalTabs) return undefined
  const isMember = (id: string) => terminalTabs.splitGroups.some(group => group.tabs.includes(id))
  if (isMember(tabId)) return undefined
  const candidate =
    tabs.find(item => item.id !== tabId && item.active) ?? tabs.find(item => item.id !== tabId)
  if (candidate === undefined || isMember(candidate.id)) return undefined
  return candidate
}

function resolveDropActionKind(options: {
  readonly tabId: string
  readonly side: 'left' | 'right' | null
  readonly displayedSplit: WorkSplitGroup | undefined
  readonly partner: WorkTab | undefined
}): 'split' | 'swap' | null {
  const { tabId, side, displayedSplit, partner } = options
  if (displayedSplit?.tabs.includes(tabId)) {
    if (side === null) return null
    const targetSlot = side === 'left' ? 0 : 1
    return displayedSplit.tabs[targetSlot] !== tabId ? 'swap' : null
  }
  return partner !== undefined ? 'split' : null
}

function isSameDropZone(left: TabSplitDropZone | null, right: TabSplitDropZone | null): boolean {
  if (left === right) return true
  if (left === null || right === null) return false
  return (
    left.left === right.left &&
    left.top === right.top &&
    left.width === right.width &&
    left.height === right.height &&
    left.leftWidth === right.leftWidth &&
    left.side === right.side &&
    left.action === right.action
  )
}

function paintPreviewCardTransform(refs: DragPreviewRefs): void {
  const point = refs.position.current
  if (refs.card.current !== null) {
    refs.card.current.style.transform = `translate3d(${String(point.x - point.offsetX)}px, ${String(point.y - point.offsetY)}px, 0)`
  }
}

function evaluateSurfaceDrop(options: {
  readonly tabId: string
  readonly x: number
  readonly y: number
  readonly displayedSplit: WorkSplitGroup | undefined
  readonly partner: WorkTab | undefined
}) {
  const surface = document.querySelector<HTMLElement>('.workbench-surface:not([hidden])')
  const rect = surface?.getBoundingClientRect()
  const leftWidth = measureLeftPaneWidth(surface, rect, options.displayedSplit)
  const side = resolveDropSide(rect, leftWidth, options.x, options.y)
  const action = resolveDropActionKind({
    tabId: options.tabId,
    side,
    displayedSplit: options.displayedSplit,
    partner: options.partner,
  })
  const dropZone: TabSplitDropZone | null =
    rect !== undefined && side !== null && action !== null
      ? {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          leftWidth,
          side,
          action,
        }
      : null
  return { surface, rect, leftWidth, side, action, dropZone }
}

function resolveDropLandingTarget(options: {
  readonly accepted: boolean
  readonly rect: DOMRect | undefined
  readonly side: 'left' | 'right' | null
  readonly leftWidth: number
  readonly gap: number
  readonly fallback: DOMRect | null
}): PreviewTargetBox | null {
  const { accepted, rect, side, leftWidth, gap, fallback } = options
  if (!accepted || rect === undefined || side === null) return fallback
  if (side === 'left') {
    return { x: rect.left, y: rect.top, width: leftWidth, height: rect.height }
  }
  return {
    x: rect.left + leftWidth + gap,
    y: rect.top,
    width: rect.width - leftWidth - gap,
    height: rect.height,
  }
}

function finishDragPreviewAnimation(options: {
  readonly refs: DragPreviewRefs
  readonly target: PreviewTargetBox | null
  readonly landing: boolean
  readonly clearState: () => void
}): void {
  const { refs, target, landing, clearState } = options
  cancelAnimationFrame(refs.frame.current)
  paintPreviewCardTransform(refs)
  const card = refs.card.current
  const clearAll = () => {
    clearState()
    refs.snapshot.current = null
    refs.scrolls.current = []
    delete document.body.dataset.workbenchDragging
  }
  const reduced =
    typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
  if (!card || !target || !card.animate || reduced) {
    clearAll()
    return
  }
  const scale = landing ? 1.04 : 0.82
  const targetX = landing ? target.x + (target.width - card.offsetWidth * scale) / 2 : target.x
  const targetY = landing ? target.y + 24 : target.y
  const animation = card.animate(
    [
      { transform: card.style.transform, opacity: 1 },
      {
        transform: `translate3d(${String(targetX)}px, ${String(targetY)}px, 0) scale(${String(scale)})`,
        opacity: 0,
      },
    ],
    { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' },
  )
  refs.animation.current = animation
  void animation.finished
    .then(() => {
      if (refs.animation.current === animation) {
        refs.animation.current = null
        clearAll()
      }
    })
    .catch(() => undefined)
}

function prepareDetachSnapshot(options: {
  readonly refs: DragPreviewRefs
  readonly tab: WorkTab
  readonly x: number
  readonly y: number
  readonly sessionDrafts: Readonly<Record<string, string>> | undefined
}): TabDragPreviewState {
  const { refs, tab, x, y, sessionDrafts } = options
  refs.animation.current?.cancel()
  refs.animation.current = null
  const origin =
    [...document.querySelectorAll<HTMLElement>('[data-session-tab]')]
      .find(node => node.dataset.sessionTab === tab.id)
      ?.getBoundingClientRect() ?? null
  refs.origin.current = origin
  refs.position.current = {
    x,
    y,
    offsetX: Math.min(260, Math.max(24, x - (origin?.left ?? x))),
    offsetY: 14,
  }
  const pane = [...document.querySelectorAll<HTMLElement>('[data-work-panel]')].find(
    node => node.dataset.workPanel === tab.id,
  )
  refs.snapshot.current = null
  refs.scrolls.current = []
  if (pane !== undefined && !pane.hidden && tab.kind !== 'browser') {
    const { clone, scrolls } = clonePaneSnapshot(pane)
    refs.snapshot.current = clone
    refs.scrolls.current = scrolls
  }
  document.body.dataset.workbenchDragging = 'true'
  return { tab, excerpt: extractPaneExcerpt(pane, tab, sessionDrafts) }
}

function commitDropOrCancel(options: {
  readonly refs: DragPreviewRefs
  readonly tabId: string
  readonly x: number
  readonly y: number
  readonly phase: 'drop' | 'cancel'
  readonly displayedSplit: WorkSplitGroup | undefined
  readonly partner: WorkTab | undefined
  readonly terminalTabs: ReturnType<typeof useWorkspaceTabs>
  readonly onSplit: (id: string, side: 'left' | 'right') => boolean
  readonly onClearDropZone: () => void
  readonly onClearPreview: () => void
}): boolean {
  const {
    refs,
    tabId,
    x,
    y,
    phase,
    displayedSplit,
    partner,
    terminalTabs,
    onSplit,
    onClearDropZone,
    onClearPreview,
  } = options
  refs.tracking.current = null
  onClearDropZone()
  const result = evaluateSurfaceDrop({ tabId, x, y, displayedSplit, partner })
  if (result.surface !== null) delete result.surface.dataset.dropSide

  let accepted = false
  if (phase === 'drop' && result.side !== null && result.action !== null) {
    accepted =
      result.action === 'swap'
        ? terminalTabs?.swapSplit(tabId, result.side) === true
        : onSplit(tabId, result.side)
  }
  const target = resolveDropLandingTarget({
    accepted,
    rect: result.rect,
    side: result.side,
    leftWidth: result.leftWidth,
    gap: readSurfaceGap(result.surface),
    fallback: refs.origin.current,
  })
  finishDragPreviewAnimation({ refs, target, landing: accepted, clearState: onClearPreview })
  return accepted
}

function useDragPreviewRefs(): DragPreviewRefs {
  const card = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const snapshot = useRef<HTMLElement | null>(null)
  const scrolls = useRef<ClonedScrollPosition[]>([])
  const position = useRef({ x: 0, y: 0, offsetX: 0, offsetY: 14 })
  const origin = useRef<DOMRect | null>(null)
  const animation = useRef<Animation | null>(null)
  const frame = useRef(0)
  const tracking = useRef<{ id: string; x: number; y: number } | null>(null)
  const stableRefs = useRef<DragPreviewRefs | null>(null)
  if (stableRefs.current === null) {
    stableRefs.current = {
      card,
      content,
      snapshot,
      scrolls,
      position,
      origin,
      animation,
      frame,
      tracking,
    }
  }
  return stableRefs.current
}

function useDragPreviewMountLifecycle(
  dragPreview: TabDragPreviewState | null,
  refs: DragPreviewRefs,
  refreshDropRef: { readonly current: () => void },
): void {
  useLayoutEffect(() => {
    if (dragPreview === null) return
    paintPreviewCardTransform(refs)
    if (refs.snapshot.current !== null && refs.content.current !== null) {
      refs.content.current.replaceChildren(refs.snapshot.current)
      for (const { element, top, left } of refs.scrolls.current) {
        element.scrollTop = top
        element.scrollLeft = left
      }
    }
    const surface = document.querySelector<HTMLElement>('.workbench-surface:not([hidden])')
    if (surface === null) return
    const observer = new ResizeObserver(() => refreshDropRef.current())
    observer.observe(surface)
    refreshDropRef.current()
    return () => observer.disconnect()
  }, [dragPreview, refs, refreshDropRef])

  useEffect(
    () => () => {
      cancelAnimationFrame(refs.frame.current)
      refs.animation.current?.cancel()
      delete document.body.dataset.workbenchDragging
      document.querySelector<HTMLElement>('.workbench-surface')?.removeAttribute('data-drop-side')
    },
    [refs],
  )
}

function applySurfaceDropFeedback(options: {
  readonly tracking: { readonly id: string; readonly x: number; readonly y: number } | null
  readonly displayedSplit: WorkSplitGroup | undefined
  readonly partner: WorkTab | undefined
  readonly setDropInvalid: (invalid: boolean) => void
  readonly setDropZone: (
    updater: (current: TabSplitDropZone | null) => TabSplitDropZone | null,
  ) => void
}): void {
  const { tracking, displayedSplit, partner, setDropInvalid, setDropZone } = options
  if (tracking === null) return
  const result = evaluateSurfaceDrop({
    tabId: tracking.id,
    x: tracking.x,
    y: tracking.y,
    displayedSplit,
    partner,
  })
  setDropInvalid(result.action === null && !displayedSplit?.tabs.includes(tracking.id))
  setDropZone(current => (isSameDropZone(current, result.dropZone) ? current : result.dropZone))
  if (result.surface !== null) {
    if (result.dropZone !== null) result.surface.dataset.dropSide = result.dropZone.side
    else delete result.surface.dataset.dropSide
  }
}

function executeTabSplit(options: {
  readonly tabId: string
  readonly side: 'left' | 'right'
  readonly resources: readonly WorkTab[]
  readonly partner: WorkTab | undefined
  readonly terminalTabs: ReturnType<typeof useWorkspaceTabs>
}): boolean {
  const { tabId, side, resources, partner, terminalTabs } = options
  const tab = resources.find(item => item.id === tabId)
  if (!tab || !partner || !terminalTabs || !terminalTabs.splitTab(tabId, partner.id, side)) {
    return false
  }
  tab.pin?.()
  partner.pin?.()
  tab.select()
  return true
}

/** 协调顶部标签向下拉出分屏与分屏左右互换的交互状态、快照与投放提示。 */
export function useTabDragSplit(options: TabDragSplitOptions) {
  const { tabs, resources, selectedId, sessionDrafts, terminalTabs } = options
  const displayedSplit = terminalTabs?.splitGroups.find(
    group => selectedId !== null && group.tabs.includes(selectedId),
  )
  const [dropZone, setDropZone] = useState<TabSplitDropZone | null>(null)
  const [dropInvalid, setDropInvalid] = useState(false)
  const [dragPreview, setDragPreview] = useState<TabDragPreviewState | null>(null)
  const refs = useDragPreviewRefs()
  const refreshDropRef = useRef<() => void>(() => undefined)
  const splitPartner = (id: string) => resolveTabSplitPartner(id, tabs, terminalTabs)

  refreshDropRef.current = () => {
    const tracking = refs.tracking.current
    applySurfaceDropFeedback({
      tracking,
      displayedSplit,
      partner: tracking === null ? undefined : splitPartner(tracking.id),
      setDropInvalid,
      setDropZone,
    })
  }

  useDragPreviewMountLifecycle(dragPreview, refs, refreshDropRef)

  const splitTab = (id: string, side: 'left' | 'right'): boolean =>
    executeTabSplit({ tabId: id, side, resources, partner: splitPartner(id), terminalTabs })

  const handleTabDrag = (
    id: string,
    x: number,
    y: number,
    phase: 'detach' | 'move' | 'drop' | 'cancel',
  ): boolean => {
    if (phase === 'detach') {
      const tab = resources.find(item => item.id === id)
      if (tab === undefined) return false
      setDragPreview(prepareDetachSnapshot({ refs, tab, x, y, sessionDrafts }))
    }
    if (phase === 'detach' || phase === 'move') {
      refs.tracking.current = { id, x, y }
      refs.position.current.x = x
      refs.position.current.y = y
      cancelAnimationFrame(refs.frame.current)
      refs.frame.current = requestAnimationFrame(() => paintPreviewCardTransform(refs))
      refreshDropRef.current()
      return false
    }
    return commitDropOrCancel({
      refs,
      tabId: id,
      x,
      y,
      phase,
      displayedSplit,
      partner: splitPartner(id),
      terminalTabs,
      onSplit: splitTab,
      onClearDropZone: () => setDropZone(null),
      onClearPreview: () => setDragPreview(null),
    })
  }

  return {
    dragPreview,
    dropZone,
    dropInvalid,
    previewCardRef: refs.card,
    previewContentRef: refs.content,
    hasPreviewSnapshot: refs.snapshot.current !== null,
    displayedSplit,
    splitPartner,
    splitTab,
    handleTabDrag,
  }
}
