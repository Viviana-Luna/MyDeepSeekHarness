/**
 * 源代码管理双分区容器组件：运行在 renderer。
 * 将「更改」与「图表」装配为独立折叠、独立滚动的上下分区，并提供指针拖动与键盘高度调节分隔线；
 * 仅持有瞬时指针捕获会话，折叠前自动释放捕获避免悬空状态。
 */
import { ChevronRight, RefreshCw } from 'lucide-react'
import {
  useCallback,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { AnchoredMenu } from '../../shared/ui/AnchoredMenu.tsx'
import { IconButton } from '../../shared/ui/IconButton.tsx'
import { GitHistoryGraph } from './GitGraphPanel.tsx'
import { useSourceControl } from './SourceControlProvider.tsx'

/** 两区同时展开时「更改」分区的默认高度占比。 */
const DEFAULT_CHANGES_SHARE = 0.55

/** 单个展开分区的最小可见像素高度，避免拖到零高度后失去滚动区域。 */
const MIN_PANE_HEIGHT = 64

/** 键盘上下方向键调节分隔线时的步进像素值。 */
const KEYBOARD_RESIZE_STEP = 16

interface ActiveDragSession {
  readonly pointerId: number
  readonly pointerOffsetY: number
  readonly separator: HTMLDivElement
}

interface PaneSectionProps {
  readonly title: string
  readonly className?: string
  readonly open: boolean
  readonly onToggle: () => void
  readonly onRefresh?: () => Promise<void>
  readonly refreshDisabled?: boolean
  readonly children: ReactNode
}

function isContextMenuShortcut(event: KeyboardEvent<HTMLButtonElement>): boolean {
  return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')
}

function PaneSection({
  title,
  className,
  open,
  onToggle,
  onRefresh,
  refreshDisabled,
  children,
}: PaneSectionProps) {
  const contentId = useId()
  const toggleRef = useRef<HTMLButtonElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const closeMenu = useCallback(() => setMenuOpen(false), [])
  const sectionClass = className === undefined ? 'scm-pane' : `scm-pane ${className}`

  return (
    <section className={sectionClass}>
      <div className="scm-pane-header">
        <button
          ref={toggleRef}
          className="scm-pane-toggle"
          type="button"
          aria-label={`${title}面板`}
          aria-controls={contentId}
          aria-expanded={open}
          aria-keyshortcuts={onRefresh === undefined ? undefined : 'Shift+F10'}
          title={onRefresh === undefined ? undefined : '右键或按 Shift+F10 打开更改操作'}
          onClick={onToggle}
          onContextMenu={event => {
            if (onRefresh === undefined) return
            event.preventDefault()
            setMenuOpen(true)
          }}
          onKeyDown={event => {
            if (onRefresh === undefined || !isContextMenuShortcut(event)) return
            event.preventDefault()
            setMenuOpen(true)
          }}
        >
          <ChevronRight size={14} aria-hidden="true" />
          {title}
        </button>
        {onRefresh !== undefined && (
          <IconButton
            className="scm-pane-refresh"
            label="刷新 Git 状态"
            disabled={refreshDisabled}
            onClick={() => {
              void onRefresh()
            }}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </IconButton>
        )}
      </div>
      {onRefresh !== undefined && (
        <AnchoredMenu
          open={menuOpen}
          anchorRef={toggleRef}
          className="scm-action-menu"
          label="更改操作"
          onDismiss={closeMenu}
        >
          <button
            type="button"
            role="menuitem"
            disabled={refreshDisabled}
            aria-disabled={refreshDisabled}
            onClick={() => {
              closeMenu()
              toggleRef.current?.focus()
              void onRefresh()
            }}
          >
            刷新 Git 状态
          </button>
        </AnchoredMenu>
      )}
      <div id={contentId} className="scm-pane-content" hidden={!open}>
        {children}
      </div>
    </section>
  )
}

function useSplitDividerControl(
  containerRef: RefObject<HTMLDivElement | null>,
  onShareChange: (share: number) => void,
) {
  const dragSessionRef = useRef<ActiveDragSession | null>(null)

  const releaseDrag = useCallback((pointerId?: number) => {
    const active = dragSessionRef.current
    if (active === null) return
    if (pointerId !== undefined && active.pointerId !== pointerId) return
    dragSessionRef.current = null
    if (active.separator.hasPointerCapture(active.pointerId)) {
      active.separator.releasePointerCapture(active.pointerId)
    }
  }, [])

  const applyChangesHeight = useCallback(
    (height: number, separator: HTMLDivElement) => {
      const container = containerRef.current
      if (container === null) return
      const availableHeight = container.clientHeight - separator.offsetHeight
      if (availableHeight <= 0) return
      const minBound = Math.min(MIN_PANE_HEIGHT, availableHeight / 2)
      const clamped = Math.max(minBound, Math.min(height, availableHeight - minBound))
      onShareChange(clamped / availableHeight)
    },
    [containerRef, onShareChange],
  )

  const resetShare = useCallback(() => {
    onShareChange(DEFAULT_CHANGES_SHARE)
  }, [onShareChange])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Home') {
        event.preventDefault()
        resetShare()
        return
      }
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      const container = containerRef.current
      if (container === null) return
      event.preventDefault()
      const separator = event.currentTarget
      const currentHeight =
        separator.getBoundingClientRect().top - container.getBoundingClientRect().top
      const delta = event.key === 'ArrowUp' ? -KEYBOARD_RESIZE_STEP : KEYBOARD_RESIZE_STEP
      applyChangesHeight(currentHeight + delta, separator)
    },
    [applyChangesHeight, containerRef, resetShare],
  )

  const handlePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || dragSessionRef.current !== null) return
    const separator = event.currentTarget
    separator.setPointerCapture(event.pointerId)
    dragSessionRef.current = {
      pointerId: event.pointerId,
      pointerOffsetY: event.clientY - separator.getBoundingClientRect().top,
      separator,
    }
    event.preventDefault()
  }, [])

  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const container = containerRef.current
      const active = dragSessionRef.current
      if (container === null || active === null || active.pointerId !== event.pointerId) return
      const targetHeight =
        event.clientY - container.getBoundingClientRect().top - active.pointerOffsetY
      applyChangesHeight(targetHeight, event.currentTarget)
    },
    [applyChangesHeight, containerRef],
  )

  return {
    releaseDrag,
    resetShare,
    handleKeyDown,
    handlePointerDown,
    handlePointerMove,
  }
}

/** 源代码管理左右面板共用的可折叠、可拖动比例调整的「更改 / 图表」上下分区壳层。 */
export function SourceControlSections({ children }: { children: ReactNode }) {
  const { refresh, loading, gitMutation } = useSourceControl()
  const [changesOpen, setChangesOpen] = useState(true)
  const [historyOpen, setHistoryOpen] = useState(true)
  const [changesShare, setChangesShare] = useState(DEFAULT_CHANGES_SHARE)
  const panesRef = useRef<HTMLDivElement>(null)
  const divider = useSplitDividerControl(panesRef, setChangesShare)

  const paneStyle = {
    '--scm-changes-share': changesShare,
    '--scm-pane-min': `${String(MIN_PANE_HEIGHT)}px`,
  } as CSSProperties

  return (
    <div
      ref={panesRef}
      className="scm-panes"
      data-changes-open={changesOpen || undefined}
      data-history-open={historyOpen || undefined}
      style={paneStyle}
    >
      <PaneSection
        title="更改"
        open={changesOpen}
        onRefresh={refresh}
        refreshDisabled={loading || gitMutation !== null}
        onToggle={() => {
          // 折叠会卸载分隔线节点，必须在卸载前主动释放指针捕获以免后续拖动卡死。
          divider.releaseDrag()
          setChangesOpen(open => !open)
        }}
      >
        {children}
      </PaneSection>
      {changesOpen && historyOpen && (
        <div
          className="scm-pane-divider"
          role="separator"
          aria-label="调整提交图高度"
          aria-orientation="horizontal"
          aria-valuenow={Math.round((1 - changesShare) * 100)}
          tabIndex={0}
          title="拖动或按上下方向键调整图表高度，双击或按 Home 恢复"
          onDoubleClick={divider.resetShare}
          onKeyDown={divider.handleKeyDown}
          onPointerDown={divider.handlePointerDown}
          onPointerMove={divider.handlePointerMove}
          onPointerUp={event => divider.releaseDrag(event.pointerId)}
          onPointerCancel={event => divider.releaseDrag(event.pointerId)}
          onLostPointerCapture={event => divider.releaseDrag(event.pointerId)}
        />
      )}
      <PaneSection
        title="图表"
        className="scm-history"
        open={historyOpen}
        onToggle={() => {
          divider.releaseDrag()
          setHistoryOpen(open => !open)
        }}
      >
        <GitHistoryGraph />
      </PaneSection>
    </div>
  )
}
