/**
 * 全局统一自研玻璃浮层右键菜单系统：
 * - 单实例 Portal 浮层：全局同一时刻只展示一份上下文菜单，自动贴边防视口溢出、支持键盘导航与焦点恢复；
 * - 全局兜底捕获未处理右键事件，为全应用所有输入框、文本域与选中文本提供剪切/复制/粘贴/纯文本粘贴/全选；
 * - `useContextMenu()` 在 Provider 内复用全局单实例，在脱离 Provider 的独立单测中自动降级为局部 Portal，保持组件可单测。
 * 运行在 renderer；卸载时自动移除全部全局事件监听。
 */
import { Clipboard, ClipboardType, Copy, Scissors, TextSelect } from 'lucide-react'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { buildGlobalTextContextMenu, type TextContextMenuActionKind } from './text-context-menu.ts'
import './AppContextMenu.css'

const VIEWPORT_MARGIN = 8

/** 单条上下文菜单项或分隔线定义。 */
export type ContextMenuEntry =
  | {
      readonly kind: 'item'
      readonly id: string
      readonly label: string
      readonly icon?: ReactNode
      readonly shortcut?: string
      readonly disabled?: boolean
      readonly danger?: boolean
      readonly onSelect: () => void | Promise<void>
    }
  | {
      readonly kind: 'separator'
      readonly id: string
    }

/** 打开上下文菜单的坐标与内容请求。 */
export interface OpenContextMenuRequest {
  readonly x: number
  readonly y: number
  readonly label: string
  readonly items: readonly ContextMenuEntry[]
  readonly restoreFocusTo?: HTMLElement | null | undefined
  /** 设为 true 时点击菜单项后先恢复原焦点再执行动作（适用于原生剪贴板/编辑命令）。 */
  readonly restoreFocusBeforeAction?: boolean | undefined
}

interface ContextMenuController {
  openContextMenu(request: OpenContextMenuRequest): void
  closeContextMenu(): void
}

const AppContextMenuContext = createContext<ContextMenuController | null>(null)

function compactEntries(items: readonly ContextMenuEntry[]): readonly ContextMenuEntry[] {
  const result: ContextMenuEntry[] = []
  for (const entry of items) {
    if (entry.kind === 'separator') {
      if (result.length === 0 || result.at(-1)?.kind === 'separator') continue
    }
    result.push(entry)
  }
  while (result.at(-1)?.kind === 'separator') result.pop()
  return result
}

function menuActionIcon(kind: TextContextMenuActionKind): ReactNode {
  if (kind === 'cut') return <Scissors size={14} aria-hidden="true" />
  if (kind === 'copy') return <Copy size={14} aria-hidden="true" />
  if (kind === 'paste') return <Clipboard size={14} aria-hidden="true" />
  if (kind === 'paste-plain') return <ClipboardType size={14} aria-hidden="true" />
  return <TextSelect size={14} aria-hidden="true" />
}

function enabledMenuItems(menu: HTMLElement): HTMLButtonElement[] {
  return [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')]
}

function clampContextMenuPosition(
  x: number,
  y: number,
  bounds: { readonly width: number; readonly height: number },
): CSSProperties {
  const maxHeight = Math.max(120, window.innerHeight - VIEWPORT_MARGIN * 2)
  const height = Math.min(bounds.height || 0, maxHeight)
  const width = bounds.width || 0
  const left =
    x + width <= window.innerWidth - VIEWPORT_MARGIN
      ? Math.max(VIEWPORT_MARGIN, x)
      : Math.max(VIEWPORT_MARGIN, Math.min(x - width, window.innerWidth - width - VIEWPORT_MARGIN))
  const top =
    y + height <= window.innerHeight - VIEWPORT_MARGIN
      ? Math.max(VIEWPORT_MARGIN, y)
      : Math.max(
          VIEWPORT_MARGIN,
          Math.min(y - height, window.innerHeight - height - VIEWPORT_MARGIN),
        )
  return { left, top, maxHeight, visibility: 'visible' }
}

/** 渲染单实例玻璃浮层上下文菜单并负责视口定位、外点关闭与键盘导航。 */
export function AppContextMenuSurface({
  request,
  onClose,
}: {
  readonly request: OpenContextMenuRequest | null
  readonly onClose: () => void
}) {
  const menuRef = useRef<HTMLDivElement>(null)
  const items = useMemo(() => (request === null ? [] : compactEntries(request.items)), [request])
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden' })

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (request === null || menu === null) return
    const update = () => {
      const bounds = menu.getBoundingClientRect()
      setStyle(clampContextMenuPosition(request.x, request.y, bounds))
    }
    update()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : undefined
    observer?.observe(menu)
    return () => {
      observer?.disconnect()
    }
  }, [request, items])

  useEffect(() => {
    if (request === null) return undefined
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return
      onClose()
    }
    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return
      onClose()
    }
    const handleDismiss = () => onClose()
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      const restoreTarget = request.restoreFocusTo
      onClose()
      if (restoreTarget instanceof HTMLElement && restoreTarget.isConnected) {
        restoreTarget.focus({ preventScroll: true })
      }
    }
    window.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('scroll', handleScroll, true)
    window.addEventListener('resize', handleDismiss)
    window.addEventListener('blur', handleDismiss)
    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('resize', handleDismiss)
      window.removeEventListener('blur', handleDismiss)
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [onClose, request])

  if (request === null || items.length === 0) return null

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const menu = menuRef.current
    if (menu === null) return
    if (event.key === 'Tab') {
      onClose()
      return
    }
    const buttons = enabledMenuItems(menu)
    if (buttons.length === 0) return
    const current =
      document.activeElement instanceof HTMLButtonElement
        ? buttons.indexOf(document.activeElement)
        : -1
    let next: number | undefined
    if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % buttons.length
    if (event.key === 'ArrowUp')
      next = current < 0 ? buttons.length - 1 : (current - 1 + buttons.length) % buttons.length
    if (event.key === 'Home') next = 0
    if (event.key === 'End') next = buttons.length - 1
    if (next === undefined) return
    event.preventDefault()
    buttons[next]?.focus()
  }

  const portalTarget = request.restoreFocusTo?.closest('dialog') ?? document.body

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={request.label}
      className="app-context-menu"
      style={style}
      tabIndex={-1}
      data-glass-popup=""
      data-anchored-menu="true"
      data-context-menu="true"
      data-menu-motion="open"
      onKeyDown={handleMenuKeyDown}
      onContextMenu={event => {
        event.preventDefault()
      }}
    >
      {items.map(entry => {
        if (entry.kind === 'separator') {
          return <hr key={entry.id} className="app-context-menu__separator" />
        }
        return (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            className={`app-context-menu__item${entry.danger ? ' app-context-menu__item--danger' : ''}`}
            disabled={entry.disabled}
            onMouseDown={event => {
              // 防止鼠标按下按钮抢走原输入框/编辑器焦点，确保原生剪切/复制/粘贴落到正确目标。
              event.preventDefault()
            }}
            onClick={() => {
              const restoreTarget = request.restoreFocusTo
              const restoreBefore = request.restoreFocusBeforeAction === true
              onClose()
              if (
                restoreBefore &&
                restoreTarget instanceof HTMLElement &&
                restoreTarget.isConnected
              ) {
                restoreTarget.focus({ preventScroll: true })
              }
              void entry.onSelect()
            }}
          >
            {entry.icon !== undefined && (
              <span className="app-context-menu__icon" aria-hidden="true">
                {entry.icon}
              </span>
            )}
            <span className="app-context-menu__label">{entry.label}</span>
            {entry.shortcut !== undefined && (
              <span className="app-context-menu__shortcut" aria-hidden="true">
                {entry.shortcut}
              </span>
            )}
          </button>
        )
      })}
    </div>,
    portalTarget,
  )
}

/** 挂载在应用根部的统一玻璃右键菜单宿主，并接管未处理的输入框/选区全局右键事件。 */
export function AppContextMenuProvider({ children }: { readonly children: ReactNode }) {
  const [request, setRequest] = useState<OpenContextMenuRequest | null>(null)
  const closeContextMenu = useCallback(() => {
    setRequest(null)
  }, [])
  const openContextMenu = useCallback((next: OpenContextMenuRequest) => {
    const compacted = compactEntries(next.items)
    if (compacted.length === 0) {
      setRequest(null)
      return
    }
    setRequest({ ...next, items: compacted })
  }, [])

  useEffect(() => {
    const handleDocumentContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return
      const fallback = buildGlobalTextContextMenu(event.target)
      if (fallback === null) {
        setRequest(null)
        return
      }
      event.preventDefault()
      const entries: ContextMenuEntry[] = []
      fallback.items.forEach(item => {
        if (item.kind === 'select-all' && entries.length > 0) {
          entries.push({ kind: 'separator', id: 'sep-select-all' })
        }
        entries.push({
          kind: 'item',
          id: item.id,
          label: item.label,
          icon: menuActionIcon(item.kind),
          disabled: item.disabled,
          onSelect: item.onSelect,
        })
      })
      openContextMenu({
        x: event.clientX,
        y: event.clientY,
        label: fallback.label,
        items: entries,
        restoreFocusTo: fallback.restoreFocusTo,
        restoreFocusBeforeAction: true,
      })
    }
    document.addEventListener('contextmenu', handleDocumentContextMenu)
    return () => {
      document.removeEventListener('contextmenu', handleDocumentContextMenu)
    }
  }, [openContextMenu])

  const controller = useMemo<ContextMenuController>(
    () => ({ openContextMenu, closeContextMenu }),
    [closeContextMenu, openContextMenu],
  )

  return (
    <AppContextMenuContext.Provider value={controller}>
      {children}
      <AppContextMenuSurface request={request} onClose={closeContextMenu} />
    </AppContextMenuContext.Provider>
  )
}

/** 从鼠标右键或键盘 ContextMenu / Shift+F10 事件计算菜单弹出坐标。 */
export function resolveContextMenuPoint(
  event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>,
): { readonly x: number; readonly y: number } {
  if ('clientX' in event && (event.clientX !== 0 || event.clientY !== 0)) {
    return { x: event.clientX, y: event.clientY }
  }
  const rect = event.currentTarget.getBoundingClientRect()
  return { x: rect.left + 8, y: rect.bottom + 4 }
}

/**
 * 获取统一上下文菜单触发器：
 * - 在 `AppContextMenuProvider` 内部直接复用全局单实例（`contextMenuNode` 为 `null`）；
 * - 在独立渲染的组件单测中自动回退为局部 Portal，确保右键交互可独立测试。
 */
export function useContextMenu(): {
  readonly openContextMenu: (request: OpenContextMenuRequest) => void
  readonly closeContextMenu: () => void
  readonly contextMenuNode: ReactNode
} {
  const shared = useContext(AppContextMenuContext)
  const [localRequest, setLocalRequest] = useState<OpenContextMenuRequest | null>(null)
  const closeLocal = useCallback(() => {
    setLocalRequest(null)
  }, [])
  const openLocal = useCallback((next: OpenContextMenuRequest) => {
    const compacted = compactEntries(next.items)
    setLocalRequest(compacted.length === 0 ? null : { ...next, items: compacted })
  }, [])
  if (shared !== null) {
    return {
      openContextMenu: shared.openContextMenu,
      closeContextMenu: shared.closeContextMenu,
      contextMenuNode: null,
    }
  }
  return {
    openContextMenu: openLocal,
    closeContextMenu: closeLocal,
    contextMenuNode: <AppContextMenuSurface request={localRequest} onClose={closeLocal} />,
  }
}
