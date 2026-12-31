/**
 * 项目图片查看器缩放数学与状态计算工具：运行在 renderer。
 * 提供自适应窗口倍率计算、离散档位步进、触控板双指捏合 / Ctrl+滚轮平滑倍率推导
 * 及百分比读数格式化；纯函数无副作用，不访问 DOM 或全局状态。
 */

/** 图片的像素宽高维度。 */
export interface ImageDimensions {
  readonly width: number
  readonly height: number
}

/** 图片查看器的缩放模式：跟随视口自适应或用户手动指定倍率。 */
export type ImageZoomMode = 'fit' | 'custom'

/** 图片缩放允许的最小倍率（5%）。 */
export const IMAGE_ZOOM_MIN = 0.05

/** 图片缩放允许的最大倍率（800%）。 */
export const IMAGE_ZOOM_MAX = 8

/** 图片画布默认四边留白像素，用于计算自适应窗口时的可用显示区域。 */
export const IMAGE_CANVAS_PADDING_PX = 24

/** 点击放大/缩小按钮与键盘步进使用的标准缩放档位表。 */
export const IMAGE_ZOOM_PRESETS = [
  0.05, 0.1, 0.15, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8,
] as const

const ZOOM_STEP_EPSILON = 0.005
const PINCH_DELTA_THRESHOLD = 36
const PINCH_SENSITIVITY = 0.01
const WHEEL_SENSITIVITY = 0.0022
const WHEEL_DELTA_LIMIT = 240

/** 将任意倍率安全钳制在允许的最小与最大缩放范围内。 */
export function clampImageZoom(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) return 1
  return Math.max(IMAGE_ZOOM_MIN, Math.min(IMAGE_ZOOM_MAX, scale))
}

/**
 * 计算让图片完整落入视口且不超过 100% 原图清晰度的自适应倍率。
 * 小于视口的图片默认按 100% 显示，避免低分辨率素材被拉伸发糊。
 */
export function computeFitImageZoom(
  natural: ImageDimensions,
  viewport: ImageDimensions,
  padding = IMAGE_CANVAS_PADDING_PX,
): number {
  if (natural.width <= 0 || natural.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return 1
  }
  const availableWidth = Math.max(1, viewport.width - padding * 2)
  const availableHeight = Math.max(1, viewport.height - padding * 2)
  const rawScale = Math.min(1, availableWidth / natural.width, availableHeight / natural.height)
  return clampImageZoom(rawScale)
}

/** 按标准档位表向上或向下步进一个缩放级别。 */
export function stepImageZoom(currentScale: number, direction: 1 | -1): number {
  const safeScale = clampImageZoom(currentScale)
  if (direction > 0) {
    const next = IMAGE_ZOOM_PRESETS.find(preset => preset > safeScale + ZOOM_STEP_EPSILON)
    return next ?? IMAGE_ZOOM_MAX
  }
  for (let index = IMAGE_ZOOM_PRESETS.length - 1; index >= 0; index -= 1) {
    const preset = IMAGE_ZOOM_PRESETS[index]!
    if (preset < safeScale - ZOOM_STEP_EPSILON) return preset
  }
  return IMAGE_ZOOM_MIN
}

/**
 * 根据滚轮或触控板捏合增量计算下一帧平滑倍率。
 * 触控板双指捏合产生较小连续 `deltaY`，外接鼠标滚轮产生较大离散 `deltaY`，
 * 分段采用不同敏感度系数以兼顾两类设备的跟手度。
 */
export function computeWheelImageZoom(currentScale: number, deltaY: number): number {
  const safeScale = clampImageZoom(currentScale)
  if (!Number.isFinite(deltaY) || deltaY === 0) return safeScale
  const isPinch = Math.abs(deltaY) < PINCH_DELTA_THRESHOLD
  const clampedDelta = isPinch
    ? Math.max(-PINCH_DELTA_THRESHOLD, Math.min(PINCH_DELTA_THRESHOLD, deltaY))
    : Math.max(-WHEEL_DELTA_LIMIT, Math.min(WHEEL_DELTA_LIMIT, deltaY))
  const sensitivity = isPinch ? PINCH_SENSITIVITY : WHEEL_SENSITIVITY
  return clampImageZoom(safeScale * Math.exp(-clampedDelta * sensitivity))
}

/** 将倍率格式化为紧凑的整数百分比文案（如 `52%`、`100%`）。 */
export function formatImageZoomPercent(scale: number): string {
  return `${String(Math.max(1, Math.round(clampImageZoom(scale) * 100)))}%`
}
