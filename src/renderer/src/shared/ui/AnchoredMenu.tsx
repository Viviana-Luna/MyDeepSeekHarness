/**
 * 锚点弹出菜单组件：基于触发元素计算视口避让定位，支持折叠与液态形变进退场、
 * 级联子菜单定位、键盘方向键巡逻与内嵌滑块焦点切换。
 * 运行在 renderer；持有 ResizeObserver、全局指针/键盘监听、动画帧以及液态形变句柄，关闭或卸载时统一清理。
 */
import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'

import { usePopupMorph } from './usePopupMorph.ts'

const VIEWPORT_MARGIN_PX = 8
const ANCHOR_OFFSET_PX = 7
const AUTO_ABOVE_THRESHOLD_PX = 180
const MIN_MENU_HEIGHT_PX = 120

const FOCUSABLE_ITEM_SELECTOR = [
  '[role="menuitem"]:not(:disabled):not([aria-disabled="true"])',
  '[role="menuitemradio"]:not(:disabled):not([aria-disabled="true"])',
  '[role="menuitemcheckbox"]:not(:disabled):not([aria-disabled="true"])',
  '[role="option"]:not(:disabled):not([aria-disabled="true"])',
].join(', ')

const SLIDER_CONTROL_SELECTOR =
  'input[type="range"]:not(:disabled), [role="slider"]:not([aria-disabled="true"]):not([tabindex="-1"])'

type MenuStyle = CSSProperties & { '--menu-fold'?: string }

const HIDDEN_STYLE: MenuStyle = { visibility: 'hidden' }

/** 依附在主菜单一侧展开的级联子菜单配置。 */
export interface AnchoredSubmenuConfig {
  readonly id: string
  readonly anchor: HTMLElement
  readonly focus: boolean
  readonly className: string
  readonly label: string
  readonly onPointerEnter?: (() => void) | undefined
  readonly onPointerLeave?: (() => void) | undefined
  readonly onMouseEnter?: (() => void) | undefined
  readonly onMouseLeave?: (() => void) | undefined
  readonly onKeyDown?: ((event: KeyboardEvent<HTMLDivElement>) => void) | undefined
  readonly children: ReactNode
}

/** `AnchoredMenu` 锚点弹出菜单组件属性。 */
export interface AnchoredMenuProps {
  readonly id?: string
  readonly open: boolean
  readonly anchorRef: RefObject<HTMLElement | null>
  readonly align?: 'start' | 'end'
  readonly side?: 'top' | 'bottom' | 'auto'
  readonly className: string
  readonly label: string
  readonly popupRole?: 'menu' | 'listbox'
  readonly motion?: 'fold' | 'morph' | undefined
  readonly focusOnOpen?: boolean | undefined
  readonly onPointerEnter?: (() => void) | undefined
  readonly onPointerLeave?: (() => void) | undefined
  readonly onMouseEnter?: (() => void) | undefined
  readonly onMouseLeave?: (() => void) | undefined
  readonly onDismiss: () => void
  readonly children: ReactNode
  readonly submenu?: AnchoredSubmenuConfig | undefined
}

interface PrimaryLayoutConfig {
  readonly open: boolean
  readonly present: boolean
  readonly anchorRef: RefObject<HTMLElement | null>
  readonly menuRef: RefObject<HTMLDivElement | null>
  readonly submenuRef: RefObject<HTMLDivElement | null>
  readonly align: 'start' | 'end'
  readonly side: 'top' | 'bottom' | 'auto'
  readonly focusOnOpen: boolean
  readonly onDismiss: () => void
}

interface SubmenuLayoutConfig {
  readonly mainRef: RefObject<HTMLDivElement | null>
  readonly submenuRef: RefObject<HTMLDivElement | null>
  readonly anchor: HTMLElement | undefined
  readonly focus: boolean
  readonly mainLeft: CSSProperties['left']
  readonly mainTop: CSSProperties['top']
}

function queryEnabledMenuItems(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_ITEM_SELECTOR))
}

function focusPreferredItem(container: HTMLElement): void {
  const items = queryEnabledMenuItems(container)
  const active = items.find(item => item.matches('[aria-selected="true"], [aria-checked="true"]'))
  const destination = active ?? items[0] ?? container
  destination.focus()
}

function isSliderElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target instanceof HTMLInputElement && target.type === 'range') return true
  return target.closest('[role="slider"]') !== null
}

function resolveNextFocusIndex(key: string, current: number, count: number): number | null {
  if (key === 'ArrowDown') return current < 0 ? 0 : (current + 1) % count
  if (key === 'ArrowUp') return current < 0 ? count - 1 : (current - 1 + count) % count
  if (key === 'Home' || key === 'PageUp') return 0
  if (key === 'End' || key === 'PageDown') return count - 1
  return null
}

function handleTabNavigation(event: KeyboardEvent<HTMLDivElement>, onDismiss: () => void): void {
  const inSlider = isSliderElement(event.target)
  const slider = event.currentTarget.querySelector<HTMLElement>(SLIDER_CONTROL_SELECTOR)
  if (!inSlider && !event.shiftKey && slider !== null) {
    event.preventDefault()
    slider.focus()
    return
  }
  if (inSlider && event.shiftKey) {
    const items = queryEnabledMenuItems(event.currentTarget)
    const fallback =
      items.find(item => item.matches('[aria-selected="true"], [aria-checked="true"]')) ??
      items.at(-1)
    if (fallback !== undefined) {
      event.preventDefault()
      fallback.focus()
      return
    }
  }
  onDismiss()
}

function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>, onDismiss: () => void): void {
  if (event.key === 'Tab') {
    handleTabNavigation(event, onDismiss)
    return
  }
  // 焦点位于原生或 ARIA 滑块内时，将方向键、Home/End 与翻页键交由滑块控件自行消费。
  if (isSliderElement(event.target)) return
  const items = queryEnabledMenuItems(event.currentTarget)
  if (items.length === 0) return
  const focusedIndex =
    document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1
  const nextIndex = resolveNextFocusIndex(event.key, focusedIndex, items.length)
  if (nextIndex === null) return
  event.preventDefault()
  items[nextIndex]?.focus()
}

function sameMenuStyle(prev: MenuStyle, next: MenuStyle): boolean {
  return (
    prev.visibility === next.visibility &&
    prev.left === next.left &&
    prev.top === next.top &&
    prev.maxHeight === next.maxHeight
  )
}

function computePrimaryMenuStyle(
  anchorRect: DOMRect,
  menuRect: DOMRect,
  placement: { readonly align: 'start' | 'end'; readonly side: 'top' | 'bottom' | 'auto' },
): MenuStyle {
  const spaceAbove = anchorRect.top - ANCHOR_OFFSET_PX - VIEWPORT_MARGIN_PX
  const spaceBelow = window.innerHeight - anchorRect.bottom - ANCHOR_OFFSET_PX - VIEWPORT_MARGIN_PX
  const opensAbove =
    placement.side === 'top' ||
    (placement.side === 'auto' &&
      (spaceAbove >= AUTO_ABOVE_THRESHOLD_PX || spaceAbove >= spaceBelow))

  const maxHeight = Math.max(MIN_MENU_HEIGHT_PX, opensAbove ? spaceAbove : spaceBelow)
  const clampedHeight = Math.min(menuRect.height, maxHeight)
  const rawLeft = placement.align === 'start' ? anchorRect.left : anchorRect.right - menuRect.width
  const maxLeft = Math.max(
    VIEWPORT_MARGIN_PX,
    window.innerWidth - menuRect.width - VIEWPORT_MARGIN_PX,
  )
  const top = opensAbove
    ? Math.max(VIEWPORT_MARGIN_PX, anchorRect.top - ANCHOR_OFFSET_PX - clampedHeight)
    : Math.min(
        window.innerHeight - VIEWPORT_MARGIN_PX - clampedHeight,
        anchorRect.bottom + ANCHOR_OFFSET_PX,
      )

  return {
    left: Math.min(Math.max(VIEWPORT_MARGIN_PX, rawLeft), maxLeft),
    top,
    maxHeight,
    visibility: 'visible',
    '--menu-fold': opensAbove ? '58% -64px -64px -64px' : '-64px -64px 58% -64px',
  }
}

function computeSubmenuStyle(
  parentRect: DOMRect,
  rowRect: DOMRect,
  submenuRect: DOMRect,
  submenuEl: HTMLElement,
): MenuStyle {
  const viewportCap = window.innerHeight - VIEWPORT_MARGIN_PX * 2
  const cssMax = Number.parseFloat(
    getComputedStyle(submenuEl).getPropertyValue('--submenu-max-height'),
  )
  const maxHeight =
    Number.isFinite(cssMax) && cssMax > 0 ? Math.min(viewportCap, cssMax) : viewportCap
  const rightX = parentRect.right + ANCHOR_OFFSET_PX
  const leftX = parentRect.left - ANCHOR_OFFSET_PX - submenuRect.width
  const fitsRight = rightX + submenuRect.width <= window.innerWidth - VIEWPORT_MARGIN_PX
  const preferredLeft = fitsRight ? rightX : leftX
  const maxLeft = Math.max(
    VIEWPORT_MARGIN_PX,
    window.innerWidth - submenuRect.width - VIEWPORT_MARGIN_PX,
  )
  const maxTop = window.innerHeight - Math.min(submenuRect.height, maxHeight) - VIEWPORT_MARGIN_PX

  return {
    left: Math.max(VIEWPORT_MARGIN_PX, Math.min(preferredLeft, maxLeft)),
    top: Math.max(VIEWPORT_MARGIN_PX, Math.min(rowRect.top, maxTop)),
    maxHeight,
    visibility: 'visible',
    '--menu-fold': fitsRight ? '-64px 58% -64px -64px' : '-64px -64px -64px 58%',
  }
}

function useMenuMountPresence(
  open: boolean,
  menuRef: RefObject<HTMLDivElement | null>,
  manualDismiss: boolean,
): { readonly present: boolean; readonly finishDismiss: () => void } {
  const [mounted, setMounted] = useState(open)

  useLayoutEffect(() => {
    if (open) {
      setMounted(true)
      return
    }
    if (manualDismiss) return
    const menu = menuRef.current
    if (menu === null) return
    const running = menu.getAnimations?.() ?? []
    if (running.length === 0) {
      setMounted(false)
      return
    }
    // 退出过渡期间若重新打开菜单，忽略上一次退场完成回调，防止闪断卸载。
    let active = true
    void Promise.allSettled(running.map(animation => animation.finished)).then(() => {
      if (active) setMounted(false)
    })
    return () => {
      active = false
    }
  }, [manualDismiss, menuRef, open])

  const finishDismiss = useCallback(() => {
    setMounted(false)
  }, [])

  return { present: open || mounted, finishDismiss }
}

function usePrimaryMenuLayout(config: PrimaryLayoutConfig): {
  readonly style: MenuStyle
  readonly ready: boolean
} {
  const { open, present, anchorRef, menuRef, submenuRef, align, side, focusOnOpen, onDismiss } =
    config
  const [style, setStyle] = useState<MenuStyle>(HIDDEN_STYLE)
  const [measuredForOpen, setMeasuredForOpen] = useState(false)
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss

  useLayoutEffect(() => {
    if (!present) {
      setStyle(prev => (prev.visibility === 'hidden' ? prev : HIDDEN_STYLE))
      setMeasuredForOpen(false)
      return
    }
    if (!open) {
      setMeasuredForOpen(false)
      return
    }
    const anchor = anchorRef.current
    const menu = menuRef.current
    if (anchor === null || menu === null) return

    const syncBounds = () => {
      const next = computePrimaryMenuStyle(
        anchor.getBoundingClientRect(),
        menu.getBoundingClientRect(),
        { align, side },
      )
      setStyle(prev => (sameMenuStyle(prev, next) ? prev : next))
      setMeasuredForOpen(true)
    }
    const onPointerDownOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return
      const insideMenu = menu.contains(event.target)
      const insideAnchor = anchor.contains(event.target)
      const insideSubmenu = submenuRef.current?.contains(event.target) ?? false
      if (insideMenu || insideAnchor || insideSubmenu) return
      dismissRef.current()
    }
    const onEscapeKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      dismissRef.current()
      anchor.focus()
    }

    syncBounds()
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(syncBounds) : undefined
    observer?.observe(anchor)
    observer?.observe(menu)
    window.addEventListener('resize', syncBounds)
    window.addEventListener('scroll', syncBounds, true)
    document.addEventListener('pointerdown', onPointerDownOutside)
    document.addEventListener('keydown', onEscapeKey)

    const previousFocus = document.activeElement
    const focusFrame = focusOnOpen
      ? requestAnimationFrame(() => {
          if (document.activeElement === previousFocus) focusPreferredItem(menu)
        })
      : 0

    return () => {
      if (focusFrame !== 0) cancelAnimationFrame(focusFrame)
      observer?.disconnect()
      window.removeEventListener('resize', syncBounds)
      window.removeEventListener('scroll', syncBounds, true)
      document.removeEventListener('pointerdown', onPointerDownOutside)
      document.removeEventListener('keydown', onEscapeKey)
    }
  }, [align, anchorRef, focusOnOpen, menuRef, open, present, side, submenuRef])

  return {
    style,
    ready: open && measuredForOpen && style.visibility === 'visible',
  }
}

function useSubmenuLayout(config: SubmenuLayoutConfig): MenuStyle {
  const { mainRef, submenuRef, anchor, focus, mainLeft, mainTop } = config
  const [style, setStyle] = useState<MenuStyle>(HIDDEN_STYLE)

  useLayoutEffect(() => {
    const main = mainRef.current
    const submenu = submenuRef.current
    if (!main || !submenu || !anchor) return

    const syncSubmenuBounds = () => {
      const next = computeSubmenuStyle(
        main.getBoundingClientRect(),
        anchor.getBoundingClientRect(),
        submenu.getBoundingClientRect(),
        submenu,
      )
      setStyle(next)
    }
    syncSubmenuBounds()
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(syncSubmenuBounds) : undefined
    observer?.observe(main)
    observer?.observe(submenu)
    window.addEventListener('resize', syncSubmenuBounds)
    window.addEventListener('scroll', syncSubmenuBounds, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', syncSubmenuBounds)
      window.removeEventListener('scroll', syncSubmenuBounds, true)
    }
  }, [anchor, mainLeft, mainRef, mainTop, submenuRef])

  useLayoutEffect(() => {
    const submenu = submenuRef.current
    if (!anchor || !focus || !submenu) return
    const frameId = requestAnimationFrame(() => focusPreferredItem(submenu))
    return () => cancelAnimationFrame(frameId)
  }, [anchor, focus, submenuRef])

  return style
}

/** 渲染定位到触发按钮的菜单弹层，接管外部点击关闭、Escape 返回焦点及菜单内键盘导航。 */
export function AnchoredMenu({
  id,
  open,
  anchorRef,
  align = 'start',
  side = 'auto',
  className,
  label,
  popupRole = 'menu',
  motion = 'fold',
  focusOnOpen = true,
  onPointerEnter,
  onPointerLeave,
  onMouseEnter,
  onMouseLeave,
  onDismiss,
  children,
  submenu,
}: AnchoredMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  const surfaceRef = useRef<SVGSVGElement>(null)
  const pathRef = useRef<SVGPathElement>(null)
  const maskRef = useRef<SVGMaskElement>(null)
  const maskBackdropRef = useRef<SVGRectElement>(null)
  const maskCutoutRef = useRef<SVGRectElement>(null)
  const submenuRef = useRef<HTMLDivElement>(null)

  const maskId = `morph-anchor-mask-${useId().replace(/[^a-zA-Z0-9_-]/gu, '')}`
  const isMorph = motion === 'morph'
  const { present, finishDismiss } = useMenuMountPresence(open, menuRef, isMorph)
  const { style: menuStyle, ready } = usePrimaryMenuLayout({
    open,
    present,
    anchorRef,
    menuRef,
    submenuRef,
    align,
    side,
    focusOnOpen,
    onDismiss,
  })
  const submenuStyle = useSubmenuLayout({
    mainRef: menuRef,
    submenuRef,
    anchor: open ? submenu?.anchor : undefined,
    focus: submenu?.focus ?? false,
    mainLeft: menuStyle.left,
    mainTop: menuStyle.top,
  })

  usePopupMorph({
    enabled: isMorph,
    open,
    ready,
    anchorRef,
    menuRef,
    surfaceRef,
    pathRef,
    maskId,
    maskRef,
    maskBackdropRef,
    maskCutoutRef,
    onDismissComplete: finishDismiss,
  })

  useLayoutEffect(() => {
    const menu = menuRef.current
    // 异步选项加载完毕后，仅当焦点仍停留在菜单容器本身时才推进至首个可选项。
    if (open && focusOnOpen && menu !== null && document.activeElement === menu) {
      focusPreferredItem(menu)
    }
  }, [children, focusOnOpen, open])

  if (!present) return null

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) =>
    handleMenuKeyDown(event, onDismiss)
  const portalHost = anchorRef.current?.closest('dialog') ?? document.body

  return createPortal(
    <>
      {isMorph && (
        <svg ref={surfaceRef} className="anchored-menu-morph-svg" aria-hidden="true">
          <defs>
            <mask
              ref={maskRef}
              id={maskId}
              data-morph-anchor-mask="true"
              maskUnits="userSpaceOnUse"
              maskContentUnits="userSpaceOnUse"
            >
              <rect ref={maskBackdropRef} data-morph-mask-backdrop="true" fill="white" />
              <rect ref={maskCutoutRef} data-morph-mask-cutout="true" fill="black" />
            </mask>
          </defs>
          <path ref={pathRef} />
        </svg>
      )}
      <div
        id={open ? id : undefined}
        ref={menuRef}
        className={className}
        style={menuStyle}
        role={open ? popupRole : undefined}
        aria-label={open ? label : undefined}
        tabIndex={-1}
        inert={!open}
        data-glass-popup=""
        data-anchored-menu={open ? 'true' : undefined}
        data-menu-motion={open && menuStyle.visibility === 'visible' ? 'open' : 'closing'}
        data-menu-motion-mode={isMorph ? 'morph' : undefined}
        onKeyDown={onMenuKeyDown}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
      >
        {children}
      </div>
      {open && submenu && (
        <div
          id={submenu.id}
          ref={submenuRef}
          className={submenu.className}
          style={submenuStyle}
          role="menu"
          aria-label={submenu.label}
          tabIndex={-1}
          data-glass-popup=""
          data-anchored-menu="true"
          data-menu-motion={submenuStyle.visibility === 'visible' ? 'open' : 'closing'}
          onKeyDown={event => {
            submenu.onKeyDown?.(event)
            if (!event.defaultPrevented) onMenuKeyDown(event)
          }}
          onPointerEnter={submenu.onPointerEnter}
          onPointerLeave={submenu.onPointerLeave}
          onMouseEnter={submenu.onMouseEnter}
          onMouseLeave={submenu.onMouseLeave}
        >
          {submenu.children}
        </div>
      )}
    </>,
    portalHost,
  )
}
