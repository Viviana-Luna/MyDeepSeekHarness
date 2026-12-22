/**
 * 内置浏览器原生 `WebContentsView` 视口边界与遮挡计算器：
 * Electron 原生视图始终叠在 DOM 之上；本模块在侧栏拖拽缩放、面板展开/收起过渡、浮层弹窗
 * 与左右分隔胶囊显现时主动避让或内缩边界，防止网页画面裁切右侧浮岛与展开/收起胶囊。
 * 运行在 renderer；无持久状态。
 */
/** 原生浏览器 `WebContentsView` 的视口矩形边界。 */
export interface SafeBrowserBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const OVERLAY_SELECTORS =
  'dialog[open], [role="dialog"], [role="menu"], [role="listbox"], [data-menu-motion], .quick-open-backdrop, .project-search-backdrop, .ant-modal-wrap, .ant-tooltip, .ant-popover, .ant-select-dropdown'

const CAPSULE_CLEARANCE_PX = 2
const SIDEBAR_CLEARANCE_PX = 1

/** 判断当前工作台是否处于拖拽重排、分屏缩放或左右侧栏分隔条拖拽态（原生视图应立即让出画面）。 */
export function isWorkbenchBlockingBrowser(viewportElement: HTMLElement): boolean {
  return (
    document.body.hasAttribute('data-workbench-dragging') ||
    document.body.hasAttribute('data-workbench-resizing') ||
    Boolean(viewportElement.closest('[data-layout-moving]')) ||
    Boolean(viewportElement.closest('[data-panel-resizing="true"]'))
  )
}

function rectsOverlap(left: DOMRect, right: DOMRect): boolean {
  return (
    left.left < right.right &&
    left.right > right.left &&
    left.top < right.bottom &&
    left.bottom > right.top
  )
}

/** 检测是否存在覆盖在浏览器视口之上的可见浮层（弹窗、菜单、Tooltip 等）。 */
export function hasBlockingBrowserOverlay(viewportRect: DOMRect): boolean {
  const nodes = document.querySelectorAll<HTMLElement>(OVERLAY_SELECTORS)
  for (const node of nodes) {
    if (node.getClientRects().length === 0) continue
    const style = getComputedStyle(node)
    if (style.visibility === 'hidden' || style.display === 'none') continue
    if (rectsOverlap(node.getBoundingClientRect(), viewportRect)) return true
  }
  return false
}

function isDividerCapsuleInteractive(divider: HTMLElement, capsule: HTMLElement): boolean {
  if (capsule.getClientRects().length === 0) return false
  const style = getComputedStyle(capsule)
  if (style.display === 'none' || style.visibility === 'hidden') return false
  if (divider.classList.contains('is-resizing')) return true
  if (
    divider.classList.contains('workbench-divider') &&
    document.body.hasAttribute('data-workbench-resizing')
  ) {
    return true
  }
  const shell = divider.closest<HTMLElement>('.app-shell')
  if (shell?.dataset.panelCapsulesPersistent === 'true') return true
  try {
    if (divider.matches(':hover, :focus-visible, :focus-within') || capsule.matches(':hover')) {
      return true
    }
  } catch {
    // 忽略非标准选择器环境下的匹配异常。
  }
  const opacity = Number.parseFloat(style.opacity)
  return Number.isFinite(opacity) && opacity > 0.05
}

function trimByVisibleDividerCapsules(
  left: number,
  right: number,
  viewportRect: DOMRect,
): { readonly left: number; readonly right: number } {
  let nextLeft = left
  let nextRight = right
  const dividers = document.querySelectorAll<HTMLElement>(
    '.panel-divider--navigation, .panel-divider--information, .workbench-divider',
  )
  for (const divider of dividers) {
    const capsule = divider.querySelector<HTMLElement>('.panel-divider__capsule')
    if (!capsule || !isDividerCapsuleInteractive(divider, capsule)) continue
    const capsuleRect = capsule.getBoundingClientRect()
    if (capsuleRect.width <= 0 || capsuleRect.height <= 0) continue
    if (capsuleRect.bottom <= viewportRect.top || capsuleRect.top >= viewportRect.bottom) continue
    if (divider.classList.contains('panel-divider--information') && capsuleRect.left < nextRight) {
      nextRight = Math.min(nextRight, Math.floor(capsuleRect.left) - CAPSULE_CLEARANCE_PX)
    } else if (
      divider.classList.contains('panel-divider--navigation') &&
      capsuleRect.right > nextLeft
    ) {
      nextLeft = Math.max(nextLeft, Math.ceil(capsuleRect.right) + CAPSULE_CLEARANCE_PX)
    } else if (divider.classList.contains('workbench-divider')) {
      if (capsuleRect.left <= nextLeft && capsuleRect.right > nextLeft) {
        nextLeft = Math.max(nextLeft, Math.ceil(capsuleRect.right) + CAPSULE_CLEARANCE_PX)
      } else if (capsuleRect.right >= nextRight && capsuleRect.left < nextRight) {
        nextRight = Math.min(nextRight, Math.floor(capsuleRect.left) - CAPSULE_CLEARANCE_PX)
      }
    }
  }
  return { left: nextLeft, right: nextRight }
}

function clampAgainstVisibleRightIsland(right: number, viewportRect: DOMRect): number {
  const info = document.querySelector<HTMLElement>('.info-island')
  if (!info || info.inert || info.getClientRects().length === 0) return right
  const style = getComputedStyle(info)
  if (style.display === 'none' || style.visibility === 'hidden') return right
  const opacity = Number.parseFloat(style.opacity)
  if (Number.isFinite(opacity) && opacity <= 0.05) return right
  const infoRect = info.getBoundingClientRect()
  if (infoRect.width <= 1) return right
  if (infoRect.bottom <= viewportRect.top || infoRect.top >= viewportRect.bottom) return right
  // 右侧浮岛在视口右方展开或过渡滑入时，绝不允许原生 WebContentsView 越过其左边界遮挡侧栏。
  if (infoRect.left > viewportRect.left && infoRect.left < right) {
    return Math.min(right, Math.floor(infoRect.left) - SIDEBAR_CLEARANCE_PX)
  }
  return right
}

/** 计算经过右侧栏边界钳位与活动分隔胶囊避让后的安全原生浏览器视口矩形。 */
export function computeSafeBrowserBounds(viewportRect: DOMRect): SafeBrowserBounds {
  const initialLeft = Math.max(0, viewportRect.left)
  const initialRight = Math.max(initialLeft, viewportRect.right)
  const clampedRight = clampAgainstVisibleRightIsland(initialRight, viewportRect)
  const trimmed = trimByVisibleDividerCapsules(initialLeft, clampedRight, viewportRect)
  const width = Math.max(0, trimmed.right - trimmed.left)
  return {
    x: trimmed.left,
    y: Math.max(0, viewportRect.top),
    width,
    height: Math.max(0, viewportRect.height),
  }
}
