/**
 * 锚点弹出菜单的液态形变运动学模型：计算展开期双弹簧膨胀、圆角收方、抛物线冲量、
 * 液滴回吸曲线以及内容透明度/模糊包络，并转发 SDF 液桥轮廓生成接口。
 * 运行在 renderer；纯数学函数模块，无 DOM 副作用或持有资源。
 */
import { stepSpring, type SpringConfig } from './elasticPressMath.ts'
import {
  clampCornerRadius,
  gooPairDepth,
  gooPairSvgPath,
  roundedRectSvgPath,
  type MorphRect,
} from './popupMorphContour.ts'

export { gooPairDepth, gooPairSvgPath, roundedRectSvgPath, type MorphRect }

/** 展开液态形变总时长（秒）。 */
export const POPUP_OPEN_DURATION_S = 0.45

/** 缩回锚点总时长（秒），保持顺滑收口且无下沉过冲。 */
export const POPUP_DISMISS_DURATION_S = 0.28

/** 展开主弹簧（stiffness: 400, dampingRatio: 0.754）。 */
export const POPUP_OPEN_SPRING: SpringConfig = { stiffness: 400, dampingRatio: 0.754 }

/** 圆角收方弹簧（stiffness: 324, dampingRatio: 0.75），滞后 70ms 触发。 */
export const POPUP_CORNERS_SPRING: SpringConfig = { stiffness: 324, dampingRatio: 0.75 }

/** 收回临界阻尼弹簧（stiffness: 360, dampingRatio: 1），保证单调贴合锚点不过冲。 */
export const POPUP_DROPLET_SPRING: SpringConfig = { stiffness: 360, dampingRatio: 1 }

const CORNER_SPRING_DELAY_S = 0.07
const CORNER_EXTRA_WIDTH_RATIO = 0.48
const INITIAL_PLATTER_SCALE_RATIO = 0.41
const DROPLET_FRACTION = 0.25
const DROPLET_BLEND_RADIUS = 28
const RIM_INSET_DEPTH = 8
const OPEN_BLUR_BASE_PX = 4
const OPEN_BLUR_IMPULSE_PX = 1.9
const CLOSE_BLUR_MAX_PX = 8
const CLOSE_CONTENT_FADE_S = 0.1
const MIN_DISMISS_DURATION_S = 0.05

/** 单帧液态弹层的几何形状、融合轮廓与内容显隐状态。 */
export interface PopupMorphFrame {
  readonly platter: MorphRect
  readonly platterRadius: number
  readonly droplet: MorphRect
  readonly progress: number
  readonly blend: number
  readonly svgPath: string
  readonly surfaceOpacity: number
  readonly strokeOpacity: number
  readonly contentOpacity: number
  readonly contentBlur: number
  readonly contentScale: number
}

/** 半途取消展开时记录的形变快照，使收回阶段无缝衔接当前几何状态。 */
export interface PopupMorphSnapshot {
  readonly platter: MorphRect
  readonly platterRadius: number
  readonly droplet: MorphRect
  readonly progress: number
}

/**
 * 伽马型抛物脉冲包络：在 `timeSeconds = peakSeconds` 处达到峰值 `1`，随后渐近回落至 `0`。
 */
export function riseAndFall(timeSeconds: number, peakSeconds: number, sharpness: number): number {
  if (timeSeconds <= 0 || peakSeconds <= 0) return 0
  const normalized = timeSeconds / peakSeconds
  return Math.pow(normalized, sharpness) * Math.exp(sharpness * (1 - normalized))
}

/** 计算展开阶段第 `timeSeconds` 秒的液态形变帧（`0 .. 0.45s`）。 */
export function computeOpeningMorphFrame(input: {
  readonly timeSeconds: number
  readonly anchor: MorphRect
  readonly card: MorphRect
  readonly cardRadius: number
}): PopupMorphFrame {
  const { timeSeconds, anchor, card, cardRadius } = input
  const progress = sampleUnitSpring(POPUP_OPEN_SPRING, timeSeconds)
  const cornerProgress = sampleUnitSpring(
    POPUP_CORNERS_SPRING,
    Math.max(0, timeSeconds - CORNER_SPRING_DELAY_S),
  )
  const platterState = evaluateOpeningPlatter({
    timeSeconds,
    progress,
    cornerProgress,
    anchor,
    card,
    cardRadius,
  })
  const droplet = evaluateOpeningDroplet(anchor, card, progress)
  const settled = clamp01(progress)
  const blurPulse = OPEN_BLUR_IMPULSE_PX * riseAndFall(timeSeconds, 0.069, 2.1)
  const cardWidth = Math.max(1, card.width)

  return {
    platter: platterState.rect,
    platterRadius: platterState.radius,
    droplet,
    progress,
    blend: DROPLET_BLEND_RADIUS,
    svgPath: gooPairSvgPath(platterState.rect, platterState.radius, droplet, DROPLET_BLEND_RADIUS),
    surfaceOpacity: Math.min(1, Math.max(0.15, settled * 1.4)),
    strokeOpacity: settled,
    contentOpacity: settled,
    contentBlur: Math.hypot(OPEN_BLUR_BASE_PX * (1 - settled), blurPulse),
    contentScale: platterState.rect.width / cardWidth,
  }
}

/** 计算收回阶段第 `timeSeconds` 秒的液滴回吸帧，全程单调贴合锚点且提前淡出投影。 */
export function computeClosingMorphFrame(input: {
  readonly timeSeconds: number
  readonly totalDurationSeconds: number
  readonly start: PopupMorphSnapshot | null
  readonly anchor: MorphRect
  readonly card: MorphRect
  readonly cardRadius: number
}): PopupMorphFrame {
  const { timeSeconds, totalDurationSeconds, start, anchor, card, cardRadius } = input
  const duration = Math.max(MIN_DISMISS_DURATION_S, totalDurationSeconds)
  const unit = clamp01(timeSeconds / duration)
  const canonicalTime = unit * POPUP_DISMISS_DURATION_S

  const originPlatter = start?.platter ?? card
  const originRadius = start?.platterRadius ?? cardRadius
  const originDroplet = start?.droplet ?? buildDefaultClosingDroplet(anchor, originPlatter)

  // 用临界阻尼弹簧并按终点值归一化，保证整个收回过程严格单调贴合锚点，不越过触发器边缘。
  const springFinal = Math.max(
    0.001,
    sampleUnitSpring(POPUP_DROPLET_SPRING, POPUP_DISMISS_DURATION_S),
  )
  const progress = clamp01(sampleUnitSpring(POPUP_DROPLET_SPRING, canonicalTime) / springFinal)

  const platter = interpolateRect(originPlatter, anchor, progress)
  const anchorPillRadius = Math.min(anchor.width, anchor.height) / 2
  const platterRadius = clampCornerRadius(
    mix(originRadius, anchorPillRadius, easeOutQuad(progress)),
    platter,
  )
  const droplet = interpolateRect(originDroplet, anchor, progress)
  const absorbed = easeInOutQuad(clamp01((unit - 0.42) / 0.32))
  const blend = DROPLET_BLEND_RADIUS * 0.65 * Math.min(1, unit / 0.14) * (1 - absorbed)

  const baseReveal = start ? clamp01(start.progress) : 1
  const contentReveal = baseReveal * (1 - easeOutQuad(clamp01(timeSeconds / CLOSE_CONTENT_FADE_S)))

  return {
    platter,
    platterRadius,
    droplet,
    progress,
    blend,
    svgPath: gooPairSvgPath(platter, platterRadius, droplet, blend),
    surfaceOpacity: clamp01(1 - easeInQuad(clamp01((unit - 0.52) / 0.48))),
    // 在抵达锚点前提前将描边与投影归零，防止收回尾声在胶囊边缘残留阴影。
    strokeOpacity: clamp01(1 - easeOutQuad(clamp01(unit / 0.55))),
    contentOpacity: contentReveal,
    contentBlur: CLOSE_BLUR_MAX_PX * (1 - contentReveal),
    contentScale: platter.width / Math.max(1, card.width),
  }
}

function sampleUnitSpring(config: SpringConfig, timeSeconds: number): number {
  if (timeSeconds <= 0) return 0
  return stepSpring({ value: 0, velocity: 0 }, { ...config, target: 1, deltaSeconds: timeSeconds })
    .value
}

function evaluateOpeningPlatter(input: {
  readonly timeSeconds: number
  readonly progress: number
  readonly cornerProgress: number
  readonly anchor: MorphRect
  readonly card: MorphRect
  readonly cardRadius: number
}): { readonly rect: MorphRect; readonly radius: number } {
  const { timeSeconds, progress, cornerProgress, anchor, card, cardRadius } = input
  const anchorShortest = Math.max(1, Math.min(anchor.width, anchor.height))
  const cardWidth = Math.max(1, card.width)
  const scale = mix(INITIAL_PLATTER_SCALE_RATIO * (anchorShortest / cardWidth), 1, progress)
  const currentHeight = mix(cardWidth, card.height, progress)

  const anchorCenter = rectCenter(anchor)
  const cardCenter = rectCenter(card)
  const verticalSpan = cardCenter.y - anchorCenter.y
  const verticalDistance = Math.abs(verticalSpan)
  const launchImpulse =
    Math.sign(verticalSpan) *
    (Math.min(1, verticalDistance / 30) * 23 + 0.124 * verticalDistance) *
    riseAndFall(timeSeconds, 0.098, 3.3)

  const remaining = clamp01(1 - progress)
  const extraWidth = Math.max(0, anchor.width - anchor.height) * remaining
  const extraHeight = Math.max(0, anchor.height - anchor.width) * remaining
  const rect = buildCenteredRect(
    mix(anchorCenter.x, cardCenter.x, progress),
    mix(anchorCenter.y, cardCenter.y, progress) + launchImpulse,
    Math.max(2, cardWidth * scale + extraWidth),
    Math.max(2, currentHeight * scale + extraHeight),
  )

  const softenedCorners = cardRadius + cardWidth * CORNER_EXTRA_WIDTH_RATIO * (1 - cornerProgress)
  const radius = clampCornerRadius(Math.min(currentHeight / 2, softenedCorners) * scale, rect)
  return { rect, radius }
}

function evaluateOpeningDroplet(anchor: MorphRect, card: MorphRect, progress: number): MorphRect {
  const anchorCenter = rectCenter(anchor)
  const cardCenter = rectCenter(card)
  const anchorLongest = Math.max(anchor.width, anchor.height)
  const margin = (anchorLongest * DROPLET_FRACTION) / 2 + DROPLET_BLEND_RADIUS + RIM_INSET_DEPTH
  const rawX = mix(anchorCenter.x, cardCenter.x, DROPLET_FRACTION)
  const rawY = mix(anchorCenter.y, cardCenter.y, DROPLET_FRACTION)
  const targetX =
    card.width - margin * 2 > 0
      ? clampRange(rawX, card.left + margin, card.left + card.width - margin)
      : cardCenter.x
  const targetY =
    card.height - margin * 2 > 0
      ? clampRange(rawY, card.top + margin, card.top + card.height - margin)
      : cardCenter.y
  const scaleFactor = mix(1, DROPLET_FRACTION, progress)

  return buildCenteredRect(
    mix(anchorCenter.x, targetX, progress),
    mix(anchorCenter.y, targetY, progress),
    Math.max(2, anchor.width * scaleFactor),
    Math.max(2, anchor.height * scaleFactor),
  )
}

function buildDefaultClosingDroplet(anchor: MorphRect, originPlatter: MorphRect): MorphRect {
  const anchorCenter = rectCenter(anchor)
  const originCenter = rectCenter(originPlatter)
  return buildCenteredRect(
    mix(anchorCenter.x, originCenter.x, DROPLET_FRACTION),
    mix(anchorCenter.y, originCenter.y, DROPLET_FRACTION),
    anchor.width * DROPLET_FRACTION,
    anchor.height * DROPLET_FRACTION,
  )
}

function rectCenter(rect: MorphRect): { readonly x: number; readonly y: number } {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
}

function buildCenteredRect(cx: number, cy: number, width: number, height: number): MorphRect {
  return { left: cx - width / 2, top: cy - height / 2, width, height }
}

function interpolateRect(from: MorphRect, to: MorphRect, factor: number): MorphRect {
  const left = mix(from.left, to.left, factor)
  const top = mix(from.top, to.top, factor)
  const right = mix(from.left + from.width, to.left + to.width, factor)
  const bottom = mix(from.top + from.height, to.top + to.height, factor)
  return { left, top, width: Math.max(2, right - left), height: Math.max(2, bottom - top) }
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

function clampRange(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function mix(from: number, to: number, factor: number): number {
  return from + (to - from) * factor
}

function easeInQuad(t: number): number {
  return t * t
}

function easeOutQuad(t: number): number {
  return 1 - (1 - t) * (1 - t)
}

function easeInOutQuad(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
}
