/**
 * 工作台左右侧栏与输入区高度分隔条：
 * 指针拖动期间通过 requestAnimationFrame 直接更新 `.app-shell` 上的 CSS 尺寸变量并冻结过渡动画，
 * 避免每移动 1px 触发全局 WorkspaceStore 广播与整树 React 重渲染；松手时一次性持久化最终尺寸。
 */
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../../hooks/useWorkspace.ts'
import { useModes } from '../../../plugins/react.tsx'
import {
  COMPOSER_HEIGHT_RANGE,
  PANEL_WIDTH_RANGES,
  clampComposerHeight,
  clampPanelWidth,
  type PanelName,
} from '../../../domain/panel-layout.ts'

const KEYBOARD_STEP = 10
const POINTER_RESIZE_THRESHOLD = 3

interface LivePanelPatch {
  readonly navigationWidth?: number | undefined
  readonly informationWidth?: number | undefined
  readonly composerHeight?: number | undefined
}

function panelWidth(snapshot: ReturnType<typeof useWorkspaceSnapshot>, panel: PanelName): number {
  return panel === 'navigation' ? snapshot.navigationWidth : snapshot.informationWidth
}

function renderedPanelWidth(panel: PanelName, fallback: number): number {
  if (panel === 'navigation') return fallback
  const element = document.querySelector<HTMLElement>('.info-island')
  const rendered = element?.getBoundingClientRect().width
  return rendered !== undefined && Number.isFinite(rendered) && rendered > 0 ? rendered : fallback
}

function writeShellVariables(shell: HTMLElement | null, patch: LivePanelPatch): void {
  if (shell === null) return
  if (patch.navigationWidth !== undefined) {
    const clamped = Math.round(clampPanelWidth('navigation', patch.navigationWidth))
    shell.style.setProperty('--navigation-drag-width', `${String(clamped)}px`)
  }
  if (patch.informationWidth !== undefined) {
    const clamped = Math.round(clampPanelWidth('information', patch.informationWidth))
    shell.style.setProperty('--information-drag-width', `${String(clamped)}px`)
  }
  if (patch.composerHeight !== undefined) {
    const clamped = Math.round(clampComposerHeight(patch.composerHeight))
    shell.style.setProperty('--composer-drag-height', `${String(clamped)}px`)
  }
}

function commitShellVariables(shell: HTMLElement | null, patch: LivePanelPatch): void {
  if (shell === null) return
  if (patch.navigationWidth !== undefined) {
    const clamped = Math.round(clampPanelWidth('navigation', patch.navigationWidth))
    shell.style.setProperty('--navigation-expanded-width', `${String(clamped)}px`)
  }
  if (patch.informationWidth !== undefined) {
    const clamped = Math.round(clampPanelWidth('information', patch.informationWidth))
    shell.style.setProperty('--information-expanded-width', `${String(clamped)}px`)
  }
  if (patch.composerHeight !== undefined) {
    const clamped = Math.round(clampComposerHeight(patch.composerHeight))
    shell.style.setProperty('--composer-height', `${String(clamped)}px`)
  }
}

function clearShellDragVariables(shell: HTMLElement | null): void {
  if (shell === null) return
  shell.style.removeProperty('--navigation-drag-width')
  shell.style.removeProperty('--information-drag-width')
  shell.style.removeProperty('--composer-drag-height')
}

function setShellResizingState(shell: HTMLElement | null, active: boolean): void {
  if (shell === null) return
  if (active) shell.dataset.panelResizing = 'true'
  else delete shell.dataset.panelResizing
}

function attachWindowResizeEnd(onEnd: (cancelled: boolean) => void): () => void {
  const onPointerUp = () => {
    onEnd(false)
  }
  const onPointerCancel = () => {
    onEnd(true)
  }
  window.addEventListener('pointerup', onPointerUp, true)
  window.addEventListener('mouseup', onPointerUp, true)
  window.addEventListener('pointercancel', onPointerCancel, true)
  window.addEventListener('blur', onPointerCancel)
  return () => {
    window.removeEventListener('pointerup', onPointerUp, true)
    window.removeEventListener('mouseup', onPointerUp, true)
    window.removeEventListener('pointercancel', onPointerCancel, true)
    window.removeEventListener('blur', onPointerCancel)
  }
}

function resolveCollapseLabel(panel: PanelName, collapsed: boolean): string {
  if (panel === 'navigation') return collapsed ? '展开项目面板' : '收起项目面板'
  return collapsed ? '展开右侧浮岛' : '收起右侧浮岛'
}

function renderCollapseIcon(panel: PanelName, collapsed: boolean) {
  const pointsRight = panel === 'navigation' ? collapsed : !collapsed
  return pointsRight ? <ChevronRight size={15} /> : <ChevronLeft size={15} />
}

function PanelDivider({ panel }: { panel: PanelName }) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [resizing, setResizing] = useState(false)
  const [compactNavigation, setCompactNavigation] = useState(false)
  const dividerRef = useRef<HTMLDivElement>(null)
  const shellRef = useRef<HTMLElement | null>(null)
  const frameRef = useRef<number | null>(null)
  const pendingWidthRef = useRef<number | null>(null)
  const detachWindowEndRef = useRef<(() => void) | null>(null)
  const pointerId = useRef<number | null>(null)
  const resizeStart = useRef<{ clientX: number; width: number } | null>(null)
  const resizedDuringGesture = useRef(false)
  const resizeStartedOnCapsule = useRef(false)
  const suppressNextToggle = useRef(false)
  const collapsed =
    panel === 'navigation' ? snapshot.navigationCollapsed : snapshot.informationCollapsed
  const range = PANEL_WIDTH_RANGES[panel]
  const width = panelWidth(snapshot, panel)
  const resizeDisabled = collapsed || compactNavigation

  useEffect(() => {
    if (panel !== 'navigation' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(max-width: 780px)')
    const update = () => {
      setCompactNavigation(media.matches)
    }
    update()
    media.addEventListener('change', update)
    return () => {
      media.removeEventListener('change', update)
    }
  }, [panel])

  useEffect(
    () => () => {
      detachWindowEndRef.current?.()
      detachWindowEndRef.current = null
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
      clearShellDragVariables(shellRef.current)
      setShellResizingState(shellRef.current, false)
    },
    [],
  )

  const commitWidth = (value: number) => {
    if (panel === 'navigation') store.resizeNavigation(value)
    else store.resizeInformation(value)
  }
  const toggle = () => {
    if (panel === 'navigation') store.toggleNavigation()
    else store.toggleInformation()
  }
  const flushLiveWidth = (rawWidth: number) => {
    writeShellVariables(
      shellRef.current,
      panel === 'navigation' ? { navigationWidth: rawWidth } : { informationWidth: rawWidth },
    )
    dividerRef.current?.setAttribute(
      'aria-valuenow',
      String(Math.round(clampPanelWidth(panel, rawWidth))),
    )
  }

  const concludeResize = (cancelled: boolean, allowCapsuleToggle: boolean) => {
    if (pointerId.current === null) return
    const activePointerId = pointerId.current
    detachWindowEndRef.current?.()
    detachWindowEndRef.current = null
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
    const startedOnCapsule = resizeStartedOnCapsule.current
    const resized = resizedDuringGesture.current
    const finalWidth = pendingWidthRef.current
    pointerId.current = null
    resizeStart.current = null
    pendingWidthRef.current = null
    suppressNextToggle.current = startedOnCapsule
    resizeStartedOnCapsule.current = false
    if (resized && finalWidth !== null && !cancelled) {
      commitShellVariables(
        shellRef.current,
        panel === 'navigation' ? { navigationWidth: finalWidth } : { informationWidth: finalWidth },
      )
    }
    clearShellDragVariables(shellRef.current)
    setShellResizingState(shellRef.current, false)
    shellRef.current = null
    if (dividerRef.current?.hasPointerCapture(activePointerId)) {
      dividerRef.current.releasePointerCapture(activePointerId)
    }
    setResizing(false)
    if (resized && finalWidth !== null && !cancelled) {
      commitWidth(finalWidth)
    }
    if (startedOnCapsule) {
      if (!resized && allowCapsuleToggle) toggle()
      queueMicrotask(() => {
        suppressNextToggle.current = false
      })
    }
  }

  const beginResize = (event: PointerEvent<HTMLDivElement>) => {
    if (resizeDisabled || event.button !== 0) return
    pointerId.current = event.pointerId
    shellRef.current = event.currentTarget.closest<HTMLElement>('.app-shell')
    pendingWidthRef.current = null
    resizeStart.current = { clientX: event.clientX, width: renderedPanelWidth(panel, width) }
    resizedDuringGesture.current = false
    resizeStartedOnCapsule.current =
      event.target instanceof Element && event.target.closest('.panel-divider__capsule') !== null
    suppressNextToggle.current = false
    setShellResizingState(shellRef.current, true)
    detachWindowEndRef.current?.()
    detachWindowEndRef.current = attachWindowResizeEnd(cancelled => {
      concludeResize(cancelled, !cancelled)
    })
    event.currentTarget.setPointerCapture(event.pointerId)
    setResizing(true)
    event.preventDefault()
  }
  const continueResize = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerId.current !== event.pointerId || resizeStart.current === null) return
    const delta = event.clientX - resizeStart.current.clientX
    if (!resizedDuringGesture.current && Math.abs(delta) < POINTER_RESIZE_THRESHOLD) return
    resizedDuringGesture.current = true
    const nextWidth = resizeStart.current.width + delta * (panel === 'navigation' ? 1 : -1)
    pendingWidthRef.current = nextWidth
    if (frameRef.current !== null) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null
      if (pendingWidthRef.current !== null) flushLiveWidth(pendingWidthRef.current)
    })
  }
  const finishResize = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerId.current !== event.pointerId) return
    concludeResize(event.type === 'pointercancel', event.type === 'pointerup')
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (resizeDisabled) return
    if (event.key === 'Home') {
      store.resetPanelWidth(panel)
      event.preventDefault()
      return
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    const direction = event.key === 'ArrowRight' ? 1 : -1
    commitWidth(
      renderedPanelWidth(panel, width) +
        direction * KEYBOARD_STEP * (panel === 'navigation' ? 1 : -1),
    )
    event.preventDefault()
  }
  const collapseLabel = resolveCollapseLabel(panel, collapsed)

  return (
    <div
      ref={dividerRef}
      className={`panel-divider panel-divider--${panel}${resizing ? ' is-resizing' : ''}`}
      role="separator"
      aria-label={panel === 'navigation' ? '调整项目面板宽度' : '调整右侧浮岛宽度'}
      aria-orientation="vertical"
      aria-valuemin={range.minimum}
      aria-valuemax={range.maximum ?? undefined}
      aria-valuenow={width}
      aria-disabled={resizeDisabled}
      tabIndex={resizeDisabled ? -1 : 0}
      onDoubleClick={event => {
        if (!resizeDisabled && (event.target as HTMLElement).closest('button') === null)
          store.resetPanelWidth(panel)
      }}
      onKeyDown={onKeyDown}
      onPointerDown={beginResize}
      onPointerMove={continueResize}
      onPointerUp={finishResize}
      onPointerCancel={finishResize}
      onLostPointerCapture={finishResize}
    >
      <button
        className="panel-divider__capsule"
        type="button"
        aria-label={collapseLabel}
        title={
          resizeDisabled
            ? collapseLabel
            : `${collapseLabel}；拖动分隔线或胶囊调整宽度，双击分隔线恢复默认`
        }
        onClick={event => {
          if (suppressNextToggle.current) {
            suppressNextToggle.current = false
            event.preventDefault()
            return
          }
          toggle()
        }}
      >
        {renderCollapseIcon(panel, collapsed)}
      </button>
    </div>
  )
}

/** 对话输入区顶部分隔拖动条：拖动时逐帧更新输入区高度 CSS 变量，释放指针后写入 Store。 */
export function ComposerDivider() {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [resizing, setResizing] = useState(false)
  const dividerRef = useRef<HTMLDivElement>(null)
  const shellRef = useRef<HTMLElement | null>(null)
  const frameRef = useRef<number | null>(null)
  const pendingHeightRef = useRef<number | null>(null)
  const detachWindowEndRef = useRef<(() => void) | null>(null)
  const pointerId = useRef<number | null>(null)
  const resizeStart = useRef<{ clientY: number; height: number } | null>(null)

  useEffect(
    () => () => {
      detachWindowEndRef.current?.()
      detachWindowEndRef.current = null
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
      clearShellDragVariables(shellRef.current)
      setShellResizingState(shellRef.current, false)
    },
    [],
  )

  const concludeResize = (cancelled: boolean) => {
    if (pointerId.current === null) return
    const activePointerId = pointerId.current
    detachWindowEndRef.current?.()
    detachWindowEndRef.current = null
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
    const finalHeight = pendingHeightRef.current
    pointerId.current = null
    resizeStart.current = null
    pendingHeightRef.current = null
    if (finalHeight !== null && !cancelled) {
      commitShellVariables(shellRef.current, { composerHeight: finalHeight })
    }
    clearShellDragVariables(shellRef.current)
    setShellResizingState(shellRef.current, false)
    shellRef.current = null
    if (dividerRef.current?.hasPointerCapture(activePointerId)) {
      dividerRef.current.releasePointerCapture(activePointerId)
    }
    setResizing(false)
    if (finalHeight !== null && !cancelled) {
      store.resizeComposer(finalHeight)
    }
  }

  const finishResize = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerId.current !== event.pointerId) return
    concludeResize(event.type === 'pointercancel')
  }

  return (
    <div
      ref={dividerRef}
      className={`panel-divider panel-divider--composer${resizing ? ' is-resizing' : ''}`}
      role="separator"
      aria-label="调整输入区高度"
      aria-orientation="horizontal"
      aria-valuemin={COMPOSER_HEIGHT_RANGE.minimum}
      aria-valuemax={COMPOSER_HEIGHT_RANGE.maximum}
      aria-valuenow={snapshot.composerHeight}
      tabIndex={0}
      title="拖动调整输入区高度，双击或按 Home 恢复默认"
      onDoubleClick={() => {
        store.resetComposerHeight()
      }}
      onKeyDown={event => {
        if (event.key === 'Home') {
          store.resetComposerHeight()
          event.preventDefault()
          return
        }
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        store.resizeComposer(
          snapshot.composerHeight + (event.key === 'ArrowUp' ? 1 : -1) * KEYBOARD_STEP,
        )
        event.preventDefault()
      }}
      onPointerDown={event => {
        if (event.button !== 0) return
        pointerId.current = event.pointerId
        shellRef.current = event.currentTarget.closest<HTMLElement>('.app-shell')
        pendingHeightRef.current = null
        resizeStart.current = { clientY: event.clientY, height: snapshot.composerHeight }
        setShellResizingState(shellRef.current, true)
        detachWindowEndRef.current?.()
        detachWindowEndRef.current = attachWindowResizeEnd(concludeResize)
        event.currentTarget.setPointerCapture(event.pointerId)
        setResizing(true)
        event.preventDefault()
      }}
      onPointerMove={event => {
        if (pointerId.current !== event.pointerId || resizeStart.current === null) return
        const delta = event.clientY - resizeStart.current.clientY
        if (pendingHeightRef.current === null && Math.abs(delta) < POINTER_RESIZE_THRESHOLD) return
        pendingHeightRef.current = resizeStart.current.height - delta
        if (frameRef.current !== null) return
        frameRef.current = requestAnimationFrame(() => {
          frameRef.current = null
          if (pendingHeightRef.current !== null) {
            writeShellVariables(shellRef.current, { composerHeight: pendingHeightRef.current })
          }
        })
      }}
      onPointerUp={finishResize}
      onPointerCancel={finishResize}
      onLostPointerCapture={finishResize}
    />
  )
}

function WorkspaceResizeCorner() {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [resizing, setResizing] = useState(false)
  const cornerRef = useRef<HTMLDivElement>(null)
  const shellRef = useRef<HTMLElement | null>(null)
  const frameRef = useRef<number | null>(null)
  const pendingPatchRef = useRef<{ informationWidth: number; composerHeight: number } | null>(null)
  const detachWindowEndRef = useRef<(() => void) | null>(null)
  const pointerId = useRef<number | null>(null)
  const resizeStart = useRef<{
    clientX: number
    clientY: number
    informationWidth: number
    composerHeight: number
  } | null>(null)

  useEffect(
    () => () => {
      detachWindowEndRef.current?.()
      detachWindowEndRef.current = null
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
      clearShellDragVariables(shellRef.current)
      setShellResizingState(shellRef.current, false)
    },
    [],
  )

  const reset = () => {
    store.resetPanelWidth('information')
    store.resetComposerHeight()
  }
  const concludeResize = (cancelled: boolean) => {
    if (pointerId.current === null) return
    const activePointerId = pointerId.current
    detachWindowEndRef.current?.()
    detachWindowEndRef.current = null
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
    const finalPatch = pendingPatchRef.current
    pointerId.current = null
    resizeStart.current = null
    pendingPatchRef.current = null
    if (finalPatch !== null && !cancelled) {
      commitShellVariables(shellRef.current, finalPatch)
    }
    clearShellDragVariables(shellRef.current)
    setShellResizingState(shellRef.current, false)
    shellRef.current = null
    if (cornerRef.current?.hasPointerCapture(activePointerId)) {
      cornerRef.current.releasePointerCapture(activePointerId)
    }
    setResizing(false)
    if (finalPatch !== null && !cancelled) {
      store.resizeInformation(finalPatch.informationWidth)
      store.resizeComposer(finalPatch.composerHeight)
    }
  }
  const finishResize = (event: PointerEvent<HTMLDivElement>) => {
    if (pointerId.current !== event.pointerId) return
    concludeResize(event.type === 'pointercancel')
  }

  return (
    <div
      ref={cornerRef}
      className={`panel-resize-corner${resizing ? ' is-resizing' : ''}`}
      role="button"
      aria-label="同时调整右侧浮岛宽度和输入区高度"
      tabIndex={0}
      title="拖动同时调整右侧浮岛宽度和输入区高度，双击或按 Home 恢复默认"
      onDoubleClick={reset}
      onKeyDown={event => {
        if (event.key === 'Home') {
          reset()
          event.preventDefault()
          return
        }
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          store.resizeInformation(
            renderedPanelWidth('information', snapshot.informationWidth) +
              (event.key === 'ArrowLeft' ? 1 : -1) * KEYBOARD_STEP,
          )
          event.preventDefault()
        } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          store.resizeComposer(
            snapshot.composerHeight + (event.key === 'ArrowUp' ? 1 : -1) * KEYBOARD_STEP,
          )
          event.preventDefault()
        }
      }}
      onPointerDown={event => {
        if (event.button !== 0) return
        pointerId.current = event.pointerId
        shellRef.current = event.currentTarget.closest<HTMLElement>('.app-shell')
        pendingPatchRef.current = null
        resizeStart.current = {
          clientX: event.clientX,
          clientY: event.clientY,
          informationWidth: renderedPanelWidth('information', snapshot.informationWidth),
          composerHeight: snapshot.composerHeight,
        }
        setShellResizingState(shellRef.current, true)
        detachWindowEndRef.current?.()
        detachWindowEndRef.current = attachWindowResizeEnd(concludeResize)
        event.currentTarget.setPointerCapture(event.pointerId)
        setResizing(true)
        event.preventDefault()
      }}
      onPointerMove={event => {
        if (pointerId.current !== event.pointerId || resizeStart.current === null) return
        const deltaX = event.clientX - resizeStart.current.clientX
        const deltaY = event.clientY - resizeStart.current.clientY
        if (
          pendingPatchRef.current === null &&
          Math.max(Math.abs(deltaX), Math.abs(deltaY)) < POINTER_RESIZE_THRESHOLD
        ) {
          return
        }
        pendingPatchRef.current = {
          informationWidth: resizeStart.current.informationWidth - deltaX,
          composerHeight: resizeStart.current.composerHeight - deltaY,
        }
        if (frameRef.current !== null) return
        frameRef.current = requestAnimationFrame(() => {
          frameRef.current = null
          if (pendingPatchRef.current !== null) {
            writeShellVariables(shellRef.current, pendingPatchRef.current)
          }
        })
      }}
      onPointerUp={finishResize}
      onPointerCancel={finishResize}
      onLostPointerCapture={finishResize}
    />
  )
}

/** 装配左右栏分隔条及输入区调节柄，统一使用工作台的尺寸偏好。 */
export function PanelDividers() {
  const snapshot = useWorkspaceSnapshot()
  const modes = useModes()
  const nativePendingInteraction =
    (snapshot.activeView === 'conversation' || snapshot.activeView === 'trajectory') &&
    snapshot.pendingInteractions.length > 0
  const composerResizable =
    modes.some(mode => mode.id === snapshot.activeView && mode.showComposer) &&
    !nativePendingInteraction

  return (
    <>
      <PanelDivider panel="navigation" />
      <PanelDivider panel="information" />
      {composerResizable && !snapshot.informationCollapsed && <WorkspaceResizeCorner />}
    </>
  )
}
