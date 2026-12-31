/**
 * 顶部液态玻璃标签透镜的弹簧物理与边界挤压计算：
 * 对齐苹果 .snappy 闭式弹簧，同时平滑插值透镜中心位置与宽度，并将越界量换算为有上限的横向挤压。
 * 运行在 renderer；纯函数且无 DOM 副作用。
 */
import { springFromDurationBounce, stepSpring } from '../../../../shared/ui/elasticPressMath.ts'

/** 透镜水平位移弹簧（duration: 0.31s, bounce: 0.22），落位利落并保留轻微边界碰撞弹性。 */
export const TAB_LENS_POSITION_SPRING = springFromDurationBounce(0.31, 0.22)

/** 透镜宽度变化弹簧（duration: 0.24s, bounce: 0），临界阻尼零过冲。 */
export const TAB_LENS_WIDTH_SPRING = springFromDurationBounce(0.24, 0)

/** 离散宽度重建位移图的节流间隔（毫秒）。 */
export const TAB_MAP_THROTTLE_MS = 120

/** 连续缩放或侧栏动画期间尾沿重建位移图的防抖间隔（毫秒）。 */
export const TAB_MAP_RESIZE_DEBOUNCE_MS = 140

/** 透镜单帧物理状态快照。 */
export interface TabLensMotionState {
  readonly x: number
  readonly velocity: number
  readonly currentWidth: number
  readonly widthVelocity: number
  readonly pressure: number
  readonly bulge: number
}

/** 步进一帧透镜弹簧、按压与速度鼓起状态。 */
export function stepTabLensMotion(input: {
  readonly state: TabLensMotionState
  readonly targetX: number
  readonly targetWidth: number
  readonly pressureTarget: number
  readonly dt: number
  readonly pointerActive: boolean
  readonly reducedMotion: boolean
}): { readonly state: TabLensMotionState; readonly moving: boolean; readonly settled: boolean } {
  const { state, targetX, targetWidth, pressureTarget, dt, pointerActive, reducedMotion } = input
  let { x, velocity, currentWidth, widthVelocity } = state
  if (!pointerActive) {
    const nextX = stepSpring(
      { value: x, velocity },
      { ...TAB_LENS_POSITION_SPRING, target: targetX, deltaSeconds: dt },
    )
    x = nextX.value
    velocity = nextX.velocity
    const nextWidth = stepSpring(
      { value: currentWidth, velocity: widthVelocity },
      { ...TAB_LENS_WIDTH_SPRING, target: targetWidth, deltaSeconds: dt },
    )
    currentWidth = nextWidth.value
    widthVelocity = nextWidth.velocity
  }
  const pressure = state.pressure + (pressureTarget - state.pressure) * (1 - Math.exp(-22 * dt))
  const bulgeTarget = reducedMotion
    ? 0
    : Math.min(1, Math.abs(velocity) / (Math.max(1, currentWidth) * 4))
  const bulge = state.bulge + (bulgeTarget - state.bulge) * (1 - Math.exp(-20 * dt))
  const positionMoving =
    !pointerActive && (Math.abs(targetX - x) > 0.08 || Math.abs(velocity) > 0.5)
  const widthMoving =
    !pointerActive && (Math.abs(targetWidth - currentWidth) > 0.12 || Math.abs(widthVelocity) > 0.5)
  const moving = positionMoving || widthMoving
  const settled =
    !moving &&
    Math.abs(pressureTarget - pressure) <= 0.002 &&
    Math.abs(bulgeTarget - bulge) <= 0.002
  if (!settled) {
    return {
      state: { x, velocity, currentWidth, widthVelocity, pressure, bulge },
      moving,
      settled: false,
    }
  }
  return {
    state: {
      x: pointerActive ? x : targetX,
      velocity: pointerActive ? velocity : 0,
      currentWidth: pointerActive ? currentWidth : targetWidth,
      widthVelocity: pointerActive ? widthVelocity : 0,
      pressure: pressureTarget,
      bulge: 0,
    },
    moving: false,
    settled: true,
  }
}

/** 根据当前位移、宽度与轨道边界计算绘制中心、形变缩放与折射光学参数。 */
export function computeTabLensPaint(input: {
  readonly x: number
  readonly currentWidth: number
  readonly pressure: number
  readonly bulge: number
  readonly trackWidth: number
  readonly contentWidth: number
  readonly lastMapWidth: number
  readonly reducedMotion: boolean
}): {
  readonly paintedX: number
  readonly scaleX: number
  readonly scaleY: number
  readonly strength: number
  readonly chromaticAberration: number
  readonly specular: number
} {
  const {
    x,
    currentWidth,
    pressure,
    bulge,
    trackWidth,
    contentWidth,
    lastMapWidth,
    reducedMotion,
  } = input
  const activeWidth = Math.max(1, currentWidth)
  const overrun = Math.max(0, activeWidth / 2 - x, x + activeWidth / 2 - trackWidth)
  const squeeze = reducedMotion
    ? 0
    : 0.08 * (1 - Math.exp(-overrun / Math.max(1, activeWidth * 0.04)))
  const baseScaleX = reducedMotion ? 1 : 1 - pressure * 0.01 - bulge * 0.03 - squeeze
  const scaleY = reducedMotion ? 1 : 1 - pressure * 0.02 + bulge * 0.06 + squeeze * 0.7
  const halfWidth = (activeWidth * baseScaleX) / 2
  const paintedX = Math.max(halfWidth, Math.min(trackWidth - halfWidth, x))
  const widthRatio = lastMapWidth > 0 ? activeWidth / lastMapWidth : 1
  return {
    paintedX,
    scaleX: baseScaleX * widthRatio,
    scaleY,
    strength: (0.018 + pressure * 0.004 + bulge * 0.003) * Math.min(1, 432 / contentWidth),
    chromaticAberration: 0.16 + pressure * 0.04,
    specular: 0.7 + pressure * 0.1,
  }
}

/** 计算标签滚动轨道的溢出状态与左右可滚状态。 */
export function computeTabStripScrollState(input: {
  readonly strip: HTMLElement
  readonly tabCount: number
  readonly lockedOverflow: boolean | null
}): {
  readonly overflow: boolean
  readonly canScrollLeft: boolean
  readonly canScrollRight: boolean
} {
  const { strip, tabCount, lockedOverflow } = input
  const style = getComputedStyle(strip)
  // 按未放置滚动按钮时的完整轨道判断，避免放大窗口后按钮反过来阻止标签铺满。
  const trackWidth = (strip.parentElement ?? strip).getBoundingClientRect().width
  const availableWidth =
    trackWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight)
  const overflow = lockedOverflow ?? tabCount * 96 > availableWidth + 1
  return {
    overflow,
    canScrollLeft: overflow && strip.scrollLeft > 1,
    canScrollRight: overflow && strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1,
  }
}

/** 将鼠标竖向滚轮映射为标签轨道横向滚动，触控板横向输入保持原方向，缩放手势透传。 */
export function handleTabStripWheel(strip: HTMLElement, event: WheelEvent): void {
  if (event.ctrlKey || event.metaKey || strip.scrollWidth <= strip.clientWidth + 1) return
  const delta = Math.abs(event.deltaX) >= Math.abs(event.deltaY) ? event.deltaX : event.deltaY
  if (delta === 0) return
  let unit = 1
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) unit = 16
  else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) unit = strip.clientWidth
  event.preventDefault()
  strip.scrollBy({ left: delta * unit, behavior: 'instant' })
}

/** 读取元素当前计算样式中的水平平移分量（兼容 2D matrix、3D matrix3d 与 WAAPI 实时动画值）。 */
export function readElementTranslateX(element: HTMLElement): number {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return 0
  const transform = window.getComputedStyle(element).transform
  if (!transform || transform === 'none') return 0
  if (typeof DOMMatrixReadOnly === 'function') {
    const matrix = new DOMMatrixReadOnly(transform)
    return Number.isFinite(matrix.m41) ? matrix.m41 : 0
  }
  const matrix2d = /^matrix\(([^)]+)\)$/u.exec(transform)
  if (matrix2d !== null) {
    const tx = Number.parseFloat(matrix2d[1]!.split(',')[4] ?? '')
    return Number.isFinite(tx) ? tx : 0
  }
  const matrix3d = /^matrix3d\(([^)]+)\)$/u.exec(transform)
  if (matrix3d !== null) {
    const tx = Number.parseFloat(matrix3d[1]!.split(',')[12] ?? '')
    return Number.isFinite(tx) ? tx : 0
  }
  return 0
}

/** 累加节点自身及直到 stopAt（不含）之间全部祖先的水平变换位移，用于从视口坐标还原真实布局左缘。 */
export function readAncestorTranslateX(element: HTMLElement, stopAt: HTMLElement): number {
  let total = 0
  let current: HTMLElement | null = element
  while (current !== null && current !== stopAt) {
    total += readElementTranslateX(current)
    current = current.parentElement
  }
  return total
}

/** 确保聚焦或选中的标签完整处于横向滚动轨道视野内；传入 translateX 可剔除 FLIP 动画中位偏移。 */
export function revealTabInStrip(strip: HTMLElement, tab: HTMLElement, translateX = 0): void {
  if (strip.scrollWidth <= strip.clientWidth + 1) return
  const bounds = strip.getBoundingClientRect()
  const item = tab.getBoundingClientRect()
  const layoutLeft = item.left - translateX
  const layoutRight = item.right - translateX
  if (layoutLeft < bounds.left + 12) {
    strip.scrollBy({ left: layoutLeft - bounds.left - 12, behavior: 'instant' })
  } else if (layoutRight > bounds.right - 12) {
    strip.scrollBy({ left: layoutRight - bounds.right + 12, behavior: 'instant' })
  }
}
