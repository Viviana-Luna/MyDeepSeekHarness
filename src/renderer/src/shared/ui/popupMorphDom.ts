/**
 * 锚点弹层液态形变的 DOM 几何测量与样式绘制辅助模块：
 * 负责解析 CSS 时长与圆角、量测触发锚点相对弹层的局部坐标系、刷新动态增长几何，
 * 并把单帧液态轮廓同步到 SVG 路径、触发按钮遮罩与兄弟毛玻璃背景层。
 * 运行在 renderer；纯无状态 DOM 读写辅助，不持有动画帧或持久事件监听。
 */
import {
  clearAnchorMask,
  disposeMorphBackdrop,
  hideMorphBackdrop,
  readMorphSurfaceStyles,
  syncAnchorMask,
  syncMorphBackdrop,
  type MorphMaskElements,
  type MorphSurfaceStyles,
} from './popupMorphBackdrop.ts'
import { roundedRectSvgPath, type MorphRect, type PopupMorphFrame } from './popupMorphMath.ts'

const FALLBACK_CARD_RADIUS_PX = 10
const GEOMETRY_DRIFT_EPS_PX = 0.5
const BLUR_PAINT_THRESHOLD_PX = 0.25

/** 弹层及其锚点在局部坐标系下的完整几何与样式快照。 */
export interface MorphGeometry {
  readonly left: number
  readonly top: number
  readonly zIndex: string | null
  readonly styles: MorphSurfaceStyles
  readonly anchor: MorphRect
  readonly anchorRadius: number
  readonly card: MorphRect
  readonly cardRadius: number
}

/** 单次液态形变周期所操作的 DOM 与 SVG 节点集合。 */
export interface MorphNodes {
  readonly anchor: HTMLElement | null
  readonly menu: HTMLElement
  readonly surface: SVGSVGElement
  readonly path: SVGPathElement
  readonly mask: MorphMaskElements | null
}

/** 解析 CSS 时长字面量（支持 `ms` 与 `s`）；非法或非正值返回 `null`。 */
export function parseCssDurationMs(rawValue: string): number | null {
  const token = rawValue.trim()
  if (!token) return null
  if (token.endsWith('ms')) {
    const ms = Number.parseFloat(token.slice(0, -2))
    return Number.isFinite(ms) && ms > 0 ? ms : null
  }
  if (token.endsWith('s')) {
    const seconds = Number.parseFloat(token.slice(0, -1))
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
  }
  return null
}

function parseSingleRadiusPx(raw: string | undefined, box: MorphRect): number | null {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return null
  const firstPart = trimmed.split(/[\s/]+/u)[0] ?? ''
  const numeric = firstPart.endsWith('%')
    ? Math.min(box.width, box.height) * (Number.parseFloat(firstPart) / 100)
    : Number.parseFloat(firstPart)
  if (!Number.isFinite(numeric) || numeric < 0) return null
  const ceiling = Math.max(0, Math.min(box.width / 2, box.height / 2))
  return Math.min(numeric, ceiling)
}

function readEffectiveBorderRadius(
  computed: CSSStyleDeclaration | null,
  box: MorphRect,
  fallbackPx: number,
): number {
  const ceiling = Math.max(0, Math.min(box.width / 2, box.height / 2))
  // 真实浏览器会把 border-radius 展开到分项属性；jsdom 有时仅保留 shorthand。
  const cornerValue = parseSingleRadiusPx(computed?.borderTopLeftRadius, box)
  if (cornerValue !== null && cornerValue > 0) return cornerValue
  const shorthandValue = parseSingleRadiusPx(computed?.borderRadius, box)
  if (shorthandValue !== null && shorthandValue > 0) return shorthandValue
  return cornerValue ?? shorthandValue ?? Math.min(fallbackPx, ceiling)
}

/** 测量锚点与弹层的屏幕几何与视觉表面样式；任一节点尺寸为零时返回 `null`。 */
export function measureMorphGeometry(
  anchor: HTMLElement,
  menu: HTMLElement,
  previous: MorphGeometry | null = null,
): MorphGeometry | null {
  const menuRect = menu.getBoundingClientRect()
  const anchorRect = anchor.getBoundingClientRect()
  if (
    menuRect.width <= 0 ||
    menuRect.height <= 0 ||
    anchorRect.width <= 0 ||
    anchorRect.height <= 0
  ) {
    return null
  }

  const anchorW = anchor.offsetWidth > 0 ? anchor.offsetWidth : Math.max(16, anchorRect.width)
  const anchorH = anchor.offsetHeight > 0 ? anchor.offsetHeight : Math.max(16, anchorRect.height)
  const anchorCenterX = anchorRect.left + anchorRect.width / 2 - menuRect.left
  const anchorCenterY = anchorRect.top + anchorRect.height / 2 - menuRect.top
  const anchorBox: MorphRect = {
    left: anchorCenterX - anchorW / 2,
    top: anchorCenterY - anchorH / 2,
    width: anchorW,
    height: anchorH,
  }
  const cardBox: MorphRect = { left: 0, top: 0, width: menuRect.width, height: menuRect.height }

  const canReadStyle = typeof window.getComputedStyle === 'function'
  const menuStyle = canReadStyle ? window.getComputedStyle(menu) : null
  const anchorStyle = canReadStyle ? window.getComputedStyle(anchor) : null
  const rawCardRadius = menuStyle
    ? Number.parseFloat(menuStyle.borderTopLeftRadius)
    : FALLBACK_CARD_RADIUS_PX
  const zIndex =
    menuStyle && menuStyle.zIndex !== '' && menuStyle.zIndex !== 'auto' ? menuStyle.zIndex : null

  return {
    left: menuRect.left,
    top: menuRect.top,
    zIndex,
    styles: readMorphSurfaceStyles(menuStyle, previous?.styles),
    anchor: anchorBox,
    anchorRadius: readEffectiveBorderRadius(anchorStyle, anchorBox, 0),
    card: cardBox,
    cardRadius:
      Number.isFinite(rawCardRadius) && rawCardRadius > 0 ? rawCardRadius : FALLBACK_CARD_RADIUS_PX,
  }
}

/** 展开途中检测弹层或锚点位置与尺寸是否变动，超出阈值时同步刷新几何快照。 */
export function refreshGeometryIfMoved(
  anchor: HTMLElement | null,
  menu: HTMLElement,
  current: MorphGeometry,
): MorphGeometry {
  if (anchor === null || !anchor.isConnected) return current
  const menuRect = menu.getBoundingClientRect()
  const anchorRect = anchor.getBoundingClientRect()
  const nextAnchorCenterX = anchorRect.left + anchorRect.width / 2 - menuRect.left
  const nextAnchorCenterY = anchorRect.top + anchorRect.height / 2 - menuRect.top
  const curAnchorCenterX = current.anchor.left + current.anchor.width / 2
  const curAnchorCenterY = current.anchor.top + current.anchor.height / 2

  const moved =
    Math.abs(menuRect.left - current.left) >= GEOMETRY_DRIFT_EPS_PX ||
    Math.abs(menuRect.top - current.top) >= GEOMETRY_DRIFT_EPS_PX ||
    Math.abs(menuRect.width - current.card.width) >= GEOMETRY_DRIFT_EPS_PX ||
    Math.abs(menuRect.height - current.card.height) >= GEOMETRY_DRIFT_EPS_PX ||
    Math.abs(nextAnchorCenterX - curAnchorCenterX) >= GEOMETRY_DRIFT_EPS_PX ||
    Math.abs(nextAnchorCenterY - curAnchorCenterY) >= GEOMETRY_DRIFT_EPS_PX

  if (!moved) return current
  // 异步选项撑高或推移弹层时同步更新表面与遮罩坐标，避免新内容被旧裁切框遮挡。
  return measureMorphGeometry(anchor, menu, current) ?? current
}

function applySurfaceBoxStyle(surface: SVGSVGElement, geometry: MorphGeometry): void {
  surface.style.left = `${geometry.left}px`
  surface.style.top = `${geometry.top}px`
  surface.style.width = `${geometry.card.width}px`
  surface.style.height = `${geometry.card.height}px`
  if (geometry.zIndex !== null) surface.style.zIndex = geometry.zIndex
  else surface.style.removeProperty('z-index')
  if (geometry.styles.fill !== null) surface.style.setProperty('--morph-fill', geometry.styles.fill)
  else surface.style.removeProperty('--morph-fill')
  if (geometry.styles.stroke !== null) {
    surface.style.setProperty('--morph-stroke', geometry.styles.stroke)
  } else {
    surface.style.removeProperty('--morph-stroke')
  }
}

/** 将单帧液态形变结果写入 SVG 路径、触发按钮遮罩、兄弟毛玻璃背景层与菜单裁切样式。 */
export function paintMorphFrame(params: {
  readonly nodes: MorphNodes
  readonly frame: PopupMorphFrame
  readonly geometry: MorphGeometry
  readonly withBlur: boolean
}): void {
  const { nodes, frame, geometry, withBlur } = params
  const { menu, surface, path, mask } = nodes
  menu.dataset.menuMorph = 'active'
  menu.style.willChange = 'clip-path, opacity'
  surface.style.display = 'block'
  applySurfaceBoxStyle(surface, geometry)
  syncMorphBackdrop({
    surface,
    left: geometry.left,
    top: geometry.top,
    zIndex: geometry.zIndex,
    styles: geometry.styles,
    platter: frame.platter,
    platterRadius: frame.platterRadius,
    surfaceOpacity: frame.surfaceOpacity,
  })
  if (mask !== null) {
    syncAnchorMask(mask, geometry)
    path.setAttribute('mask', `url(#${mask.id})`)
  }
  path.setAttribute('d', frame.svgPath)
  path.style.opacity = String(frame.surfaceOpacity)
  path.style.setProperty('--morph-stroke-opacity', String(frame.strokeOpacity))

  const platterClip = roundedRectSvgPath(frame.platter, frame.platterRadius)
  menu.style.clipPath = `path('${platterClip}')`
  // 收起期内容已在 100ms 内淡出，关闭高斯模糊避免退场叠加滤镜掉帧。
  menu.style.filter =
    withBlur && frame.contentBlur > BLUR_PAINT_THRESHOLD_PX
      ? `blur(${frame.contentBlur.toFixed(2)}px)`
      : 'none'
}

/** 形变落稳或单次收口结束时移除临时裁剪、滤镜与 SVG 路径属性，并隐藏毛玻璃同步层。 */
export function clearActiveMorphVisuals(nodes: MorphNodes, settled: boolean): void {
  const { menu, surface, path, mask } = nodes
  menu.dataset.menuMorph = settled ? 'settled' : 'active'
  menu.style.removeProperty('clip-path')
  menu.style.removeProperty('filter')
  menu.style.removeProperty('will-change')
  hideMorphBackdrop(surface)
  surface.style.display = 'none'
  path.removeAttribute('d')
  path.removeAttribute('mask')
  path.style.removeProperty('opacity')
  path.style.removeProperty('--morph-stroke-opacity')
  clearAnchorMask(mask)
}

/** 液态形变被禁用时彻底清除全部形变属性、SVG 遮罩与兄弟毛玻璃节点。 */
export function stripDisabledMorphVisuals(
  menu: HTMLElement | null,
  surface: SVGSVGElement | null,
  path: SVGPathElement | null,
): void {
  if (menu !== null) {
    menu.style.removeProperty('clip-path')
    menu.style.removeProperty('filter')
    menu.style.removeProperty('will-change')
    delete menu.dataset.menuMorph
  }
  if (surface !== null) {
    disposeMorphBackdrop(surface)
    surface.style.display = 'none'
    const mask = surface.querySelector<SVGMaskElement>('mask[data-morph-anchor-mask="true"]')
    const backdrop = mask?.querySelector<SVGRectElement>('rect[data-morph-mask-backdrop="true"]')
    const cutout = mask?.querySelector<SVGRectElement>('rect[data-morph-mask-cutout="true"]')
    if (mask && backdrop && cutout) {
      clearAnchorMask({ id: mask.id, mask, backdrop, cutout })
    }
  }
  if (path !== null) {
    path.removeAttribute('d')
    path.removeAttribute('mask')
    path.style.removeProperty('opacity')
    path.style.removeProperty('--morph-stroke-opacity')
  }
}
