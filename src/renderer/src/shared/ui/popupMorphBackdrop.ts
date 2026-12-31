/**
 * 锚点弹层液态形变期表面与毛玻璃背景同步层：
 * - 读取并缓存弹层落稳态的背景色、渐变图、backdrop-filter 与边框色；
 * - 维护触发按钮抠空 SVG `<mask>`（供无 backdrop-filter 的描边 SVG 路径避让触发胶囊）；
 * - 在 `data-menu-morph="active"` 期间承载与落稳态一致的 `backdrop-filter` 与渐变底面，
 *   使用纯 `border-radius` 贴合当前帧主托盘（`platter` / `platterRadius`），不附加任何 `clip-path` 或 `mask`，
 *   避免 Chromium 合成器在 `body` 圆角裁切与底层玻璃叠层下将 `backdrop-filter` 退化渲染成外接直角方框。
 * 运行在 renderer；为每个形变 SVG 维护并释放兄弟 backdrop 节点。
 */
import type { RefObject } from 'react'
import type { MorphRect } from './popupMorphMath.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'
// 预留足以覆盖 32px drop-shadow 扩散、弹簧过冲与液桥的画布边界，防止 userSpaceOnUse 遮罩裁切投影。
const MASK_BLEED_PX = 160

let autoMaskCounter = 0

/** 触发按钮抠空 SVG `<mask>` 的节点集合。 */
export interface MorphMaskElements {
  readonly id: string
  readonly mask: SVGMaskElement
  readonly backdrop: SVGRectElement
  readonly cutout: SVGRectElement
}

/** 外部声明式传入的 SVG `<mask>` 引用集合。 */
export interface MorphMaskRefs {
  readonly maskId?: string | undefined
  readonly maskRef?: RefObject<SVGMaskElement | null> | undefined
  readonly maskBackdropRef?: RefObject<SVGRectElement | null> | undefined
  readonly maskCutoutRef?: RefObject<SVGRectElement | null> | undefined
}

/** 弹层落稳态提取出的视觉表面样式快照。 */
export interface MorphSurfaceStyles {
  readonly fill: string | null
  readonly backgroundImage: string | null
  readonly backdropFilter: string | null
  readonly stroke: string | null
}

/** 同步液态形变毛玻璃背景所需的几何、样式与单帧主托盘参数。 */
export interface MorphBackdropFrameOptions {
  readonly surface: SVGSVGElement
  readonly left: number
  readonly top: number
  readonly zIndex: string | null
  readonly styles: MorphSurfaceStyles
  readonly platter: MorphRect
  readonly platterRadius: number
  readonly surfaceOpacity: number
}

const backdropElements = new WeakMap<SVGSVGElement, HTMLDivElement>()

function fmtCoord(value: number): string {
  return String(Math.round(value * 100) / 100)
}

function isOpaqueCssColor(value: string | undefined): value is string {
  return Boolean(value && value !== 'transparent' && value !== 'rgba(0, 0, 0, 0)')
}

/** 从菜单的计算样式读取背景色、渐变图、backdrop-filter 与描边色；动画中若被临时置空则沿用上次快照。 */
export function readMorphSurfaceStyles(
  menuStyle: CSSStyleDeclaration | null,
  previous?: MorphSurfaceStyles | null,
): MorphSurfaceStyles {
  const fill = isOpaqueCssColor(menuStyle?.backgroundColor)
    ? menuStyle.backgroundColor
    : (previous?.fill ?? null)
  const rawBgImage = menuStyle?.backgroundImage
  const backgroundImage =
    rawBgImage && rawBgImage !== 'none' ? rawBgImage : (previous?.backgroundImage ?? null)
  const webkitBackdrop = (
    menuStyle as (CSSStyleDeclaration & { readonly webkitBackdropFilter?: string }) | null
  )?.webkitBackdropFilter
  const rawBackdrop =
    menuStyle?.backdropFilter && menuStyle.backdropFilter !== 'none'
      ? menuStyle.backdropFilter
      : webkitBackdrop
  const backdropFilter =
    rawBackdrop && rawBackdrop !== 'none' ? rawBackdrop : (previous?.backdropFilter ?? null)
  const stroke = isOpaqueCssColor(menuStyle?.borderTopColor)
    ? menuStyle.borderTopColor
    : (previous?.stroke ?? null)
  return { fill, backgroundImage, backdropFilter, stroke }
}

/** 解析或懒创建用于抠空触发按钮区域的 SVG `<mask>` 节点集合。 */
export function resolveMaskElements(
  surface: SVGSVGElement,
  refs: MorphMaskRefs,
): MorphMaskElements | null {
  const declarativeMask = refs.maskRef?.current ?? null
  const declarativeBackdrop = refs.maskBackdropRef?.current ?? null
  const declarativeCutout = refs.maskCutoutRef?.current ?? null
  if (
    refs.maskId &&
    declarativeMask !== null &&
    declarativeBackdrop !== null &&
    declarativeCutout !== null
  ) {
    return {
      id: refs.maskId,
      mask: declarativeMask,
      backdrop: declarativeBackdrop,
      cutout: declarativeCutout,
    }
  }
  const existingMask = surface.querySelector<SVGMaskElement>('mask[data-morph-anchor-mask="true"]')
  if (existingMask !== null) {
    const backdrop = existingMask.querySelector<SVGRectElement>(
      'rect[data-morph-mask-backdrop="true"]',
    )
    const cutout = existingMask.querySelector<SVGRectElement>('rect[data-morph-mask-cutout="true"]')
    if (existingMask.id && backdrop !== null && cutout !== null) {
      return { id: existingMask.id, mask: existingMask, backdrop, cutout }
    }
  }
  if (typeof document === 'undefined') return null
  autoMaskCounter += 1
  const id = `morph-anchor-mask-auto-${String(autoMaskCounter)}`
  const defs = ensureSvgDefs(surface)
  const mask = document.createElementNS(SVG_NS, 'mask')
  mask.setAttribute('id', id)
  mask.setAttribute('data-morph-anchor-mask', 'true')
  mask.setAttribute('maskUnits', 'userSpaceOnUse')
  mask.setAttribute('maskContentUnits', 'userSpaceOnUse')
  const backdrop = document.createElementNS(SVG_NS, 'rect')
  backdrop.setAttribute('data-morph-mask-backdrop', 'true')
  backdrop.setAttribute('fill', 'white')
  const cutout = document.createElementNS(SVG_NS, 'rect')
  cutout.setAttribute('data-morph-mask-cutout', 'true')
  cutout.setAttribute('fill', 'black')
  mask.append(backdrop, cutout)
  defs.append(mask)
  return { id, mask, backdrop, cutout }
}

/** 按当前卡片与锚点几何更新 SVG 触发按钮抠空遮罩坐标。 */
export function syncAnchorMask(
  maskElements: MorphMaskElements,
  geometry: {
    readonly anchor: MorphRect
    readonly anchorRadius: number
    readonly card: MorphRect
  },
): void {
  const { mask, backdrop, cutout } = maskElements
  const minX = Math.min(0, geometry.anchor.left) - MASK_BLEED_PX
  const minY = Math.min(0, geometry.anchor.top) - MASK_BLEED_PX
  const maxX =
    Math.max(geometry.card.width, geometry.anchor.left + geometry.anchor.width) + MASK_BLEED_PX
  const maxY =
    Math.max(geometry.card.height, geometry.anchor.top + geometry.anchor.height) + MASK_BLEED_PX
  const width = maxX - minX
  const height = maxY - minY

  mask.setAttribute('maskUnits', 'userSpaceOnUse')
  mask.setAttribute('maskContentUnits', 'userSpaceOnUse')
  mask.setAttribute('x', fmtCoord(minX))
  mask.setAttribute('y', fmtCoord(minY))
  mask.setAttribute('width', fmtCoord(width))
  mask.setAttribute('height', fmtCoord(height))

  backdrop.setAttribute('x', fmtCoord(minX))
  backdrop.setAttribute('y', fmtCoord(minY))
  backdrop.setAttribute('width', fmtCoord(width))
  backdrop.setAttribute('height', fmtCoord(height))

  cutout.setAttribute('x', fmtCoord(geometry.anchor.left))
  cutout.setAttribute('y', fmtCoord(geometry.anchor.top))
  cutout.setAttribute('width', fmtCoord(geometry.anchor.width))
  cutout.setAttribute('height', fmtCoord(geometry.anchor.height))
  cutout.setAttribute('rx', fmtCoord(geometry.anchorRadius))
  cutout.setAttribute('ry', fmtCoord(geometry.anchorRadius))
}

/** 清空触发按钮抠空遮罩的几何属性，在形变落稳或停用时调用。 */
export function clearAnchorMask(maskElements: MorphMaskElements | null): void {
  if (maskElements === null) return
  const { mask, backdrop, cutout } = maskElements
  for (const attr of ['x', 'y', 'width', 'height']) {
    mask.removeAttribute(attr)
    backdrop.removeAttribute(attr)
    cutout.removeAttribute(attr)
  }
  cutout.removeAttribute('rx')
  cutout.removeAttribute('ry')
}

function ensureSvgDefs(surface: SVGSVGElement): SVGDefsElement {
  const existing = surface.querySelector<SVGDefsElement>('defs')
  if (existing !== null) return existing
  const defs = document.createElementNS(SVG_NS, 'defs')
  surface.prepend(defs)
  return defs
}

function ensureBackdropElement(surface: SVGSVGElement): HTMLDivElement | null {
  const parent = surface.parentNode
  if (parent === null || typeof document === 'undefined') return null
  const cached = backdropElements.get(surface)
  if (cached !== undefined) {
    if (cached.parentNode !== parent) {
      parent.insertBefore(cached, surface)
    }
    return cached
  }
  const element = document.createElement('div')
  element.className = 'anchored-menu-morph-backdrop'
  element.setAttribute('aria-hidden', 'true')
  parent.insertBefore(element, surface)
  backdropElements.set(surface, element)
  return element
}

/**
 * 同步单帧毛玻璃背景层；仅当弹层具备 `backdrop-filter` 或渐变背景图时启用，
 * 普通纯色弹层继续由 SVG `<path>` 直接填充。
 */
export function syncMorphBackdrop(options: MorphBackdropFrameOptions): void {
  const { surface, left, top, zIndex, styles, platter, platterRadius, surfaceOpacity } = options
  const usesGlassBackdrop = styles.backdropFilter !== null || styles.backgroundImage !== null
  if (!usesGlassBackdrop) {
    hideMorphBackdrop(surface)
    return
  }
  const element = ensureBackdropElement(surface)
  if (element === null) return

  surface.dataset.morphGlass = 'true'
  element.style.display = 'block'
  element.style.left = `${fmtCoord(left + platter.left)}px`
  element.style.top = `${fmtCoord(top + platter.top)}px`
  element.style.width = `${fmtCoord(platter.width)}px`
  element.style.height = `${fmtCoord(platter.height)}px`
  // 仅使用原生 border-radius（RRectF 快速路径）且绝不附加 clip-path/mask，防止 Chromium 漏出直角毛玻璃方框。
  element.style.borderRadius = `${fmtCoord(platterRadius)}px`
  if (zIndex !== null) element.style.zIndex = zIndex
  else element.style.removeProperty('z-index')
  element.style.backgroundColor = styles.fill ?? 'transparent'
  element.style.backgroundImage = styles.backgroundImage ?? 'none'
  const filterValue = styles.backdropFilter ?? 'none'
  element.style.backdropFilter = filterValue
  element.style.setProperty('-webkit-backdrop-filter', filterValue)
  element.style.opacity = String(surfaceOpacity)
  element.style.removeProperty('clip-path')
  element.style.removeProperty('-webkit-clip-path')
  element.style.removeProperty('mask')
  element.style.removeProperty('-webkit-mask')
}

/** 隐藏当前形变 SVG 关联的毛玻璃背景层，供展开落稳后交还给弹层自身样式。 */
export function hideMorphBackdrop(surface: SVGSVGElement | null): void {
  if (surface === null) return
  delete surface.dataset.morphGlass
  const element = backdropElements.get(surface)
  if (element === undefined) return
  element.style.display = 'none'
}

/** 彻底移除形变毛玻璃背景节点，防止弹层卸载或禁用后在 Portal 宿主中残留节点。 */
export function disposeMorphBackdrop(surface: SVGSVGElement | null): void {
  if (surface === null) return
  delete surface.dataset.morphGlass
  const element = backdropElements.get(surface)
  if (element === undefined) return
  backdropElements.delete(surface)
  element.remove()
}
