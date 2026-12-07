/**
 * 预设液态玻璃透镜的纯运动学与弹簧形变模块：计算果冻挤压缩放、光学折射增量与弹簧帧步进，
 * 供 `usePresetGlass.ts` 与单元测试共同复用。
 */

/** 预设透镜单帧形变计算所需的运动学与轨道状态输入。 */
export interface PresetLensPhysicsInput {
  readonly center: number
  readonly width: number
  readonly targetWidth: number
  readonly trackWidth: number
  readonly velocity: number
  readonly pressure: number
  readonly bulge: number
  readonly impact: number
  readonly reducedMotion: boolean
}

/** 预设透镜单帧计算出的缩放比例、约束后中心坐标及动态光学折射参数。 */
export interface PresetLensDeformation {
  readonly scaleX: number
  readonly scaleY: number
  readonly paintedCenter: number
  readonly squeeze: number
  readonly strengthBoost: number
  readonly chromaticAberration: number
  readonly specular: number
}

/** 单轴阻尼弹簧状态。 */
export interface SpringAxis {
  value: number
  velocity: number
}

/** 预设透镜弹簧动画引擎的可变帧状态。 */
export interface PresetMotionState {
  position: SpringAxis
  size: SpringAxis
  targetCenter: number
  targetWidth: number
  pressure: number
  pressureTarget: number
  bulge: number
  impact: number
  dragging: boolean
  dragVelocity: number
  reduced: boolean
  frame: number
  previous: number
}

/** 默认折射强度基准值。 */
export const BASE_STRENGTH = 0.018
const BASE_ABERRATION = 0.16
const BASE_SPECULAR = 0.7
const POSITION_SPRING = { stiffness: 300, damping: 21 } as const
const WIDTH_SPRING = { stiffness: 280, damping: 21 } as const

/** 将数值约束在闭区间 `[min, max]` 内。 */
export const clampNumber = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value))

const ease = (value: number, target: number, rate: number, dt: number): number =>
  value + (target - value) * (1 - Math.exp(-rate * dt))

function stepAxis(
  axis: SpringAxis,
  target: number,
  spring: { stiffness: number; damping: number },
  dt: number,
): void {
  axis.velocity += (spring.stiffness * (target - axis.value) - spring.damping * axis.velocity) * dt
  axis.value += axis.velocity * dt
}

/**
 * 根据弹簧位置、水平速度、按压蓄力、落位过冲与轨道越界量，计算果冻挤压缩放与折射参数。
 * 在 `reducedMotion` 为真时返回零形变与静态光学参数，确保无障碍与低功耗模式下无动画干扰。
 */
export function computePresetLensDeformation(input: PresetLensPhysicsInput): PresetLensDeformation {
  const safeTargetWidth = Math.max(1, input.targetWidth)
  const displayedWidth = Math.min(Math.max(1, input.trackWidth), Math.max(1, input.width))
  const widthRatio = displayedWidth / safeTargetWidth
  if (input.reducedMotion) {
    const half = displayedWidth / 2
    return {
      scaleX: widthRatio,
      scaleY: 1,
      paintedCenter: clampNumber(input.center, half, Math.max(half, input.trackWidth - half)),
      squeeze: 0,
      strengthBoost: 0,
      chromaticAberration: BASE_ABERRATION,
      specular: BASE_SPECULAR,
    }
  }
  const pressure = clampNumber(input.pressure, 0, 1)
  const bulge = clampNumber(input.bulge, 0, 1)
  const impact = clampNumber(input.impact, 0, 1)
  const edgeOverrun = Math.max(
    0,
    displayedWidth / 2 - input.center,
    input.center + displayedWidth / 2 - input.trackWidth,
  )
  // 越界挤压按指数饱和，防止快速拖拽或过冲撞边时圆头过度压扁。
  const edgeSqueeze = 0.095 * (1 - Math.exp(-edgeOverrun / Math.max(6, safeTargetWidth * 0.06)))
  const deformX = clampNumber(
    1 + pressure * 0.045 + bulge * 0.095 - impact * 0.065 - edgeSqueeze,
    0.92,
    1.1,
  )
  const scaleY = clampNumber(
    1 + pressure * 0.11 - bulge * 0.055 + impact * 0.1 + edgeSqueeze * 0.95,
    0.94,
    1.14,
  )
  const scaleX = widthRatio * deformX
  const half = Math.min(input.trackWidth / 2, (safeTargetWidth * scaleX) / 2)
  const energy = Math.min(1, bulge * 0.7 + impact * 0.8 + edgeSqueeze * 5)
  return {
    scaleX,
    scaleY,
    paintedCenter: clampNumber(input.center, half, Math.max(half, input.trackWidth - half)),
    squeeze: edgeSqueeze + impact * 0.065,
    strengthBoost: pressure * 0.008 + energy * 0.005,
    chromaticAberration: BASE_ABERRATION + pressure * 0.08 + energy * 0.05,
    specular: BASE_SPECULAR + pressure * 0.22 + energy * 0.12,
  }
}

function settleMotion(state: PresetMotionState): void {
  state.position.value = state.targetCenter
  state.position.velocity = 0
  state.size.value = state.targetWidth
  state.size.velocity = 0
  state.pressure = state.pressureTarget
  state.bulge = 0
  state.impact = 0
  state.dragVelocity = 0
  state.previous = 0
}

function stepMotionFrame(state: PresetMotionState, time: number) {
  const dt = state.previous === 0 ? 1 / 60 : Math.min((time - state.previous) / 1000, 0.025)
  state.previous = time
  if (!state.dragging) stepAxis(state.position, state.targetCenter, POSITION_SPRING, dt)
  stepAxis(state.size, state.targetWidth, WIDTH_SPRING, dt)
  state.pressure = ease(state.pressure, state.pressureTarget, 26, dt)
  const speed = Math.abs(state.dragging ? state.dragVelocity : state.position.velocity)
  const speedNorm = Math.min(1, speed / Math.max(120, state.targetWidth * 4.5))
  state.bulge = ease(state.bulge, state.reduced ? 0 : speedNorm, 24, dt)
  if (state.dragging) state.dragVelocity *= Math.exp(-18 * dt)
  // 弹簧冲过目标点并开始减速回弹时触发短暂的落位挤压，使中间项切换也有果冻缓冲感。
  const overshooting =
    !state.dragging && (state.position.value - state.targetCenter) * state.position.velocity > 0
  const overshootNorm = Math.min(
    1,
    Math.abs(state.position.value - state.targetCenter) / Math.max(8, state.targetWidth * 0.12),
  )
  state.impact = ease(state.impact, state.reduced || !overshooting ? 0 : overshootNorm, 26, dt)
  const springMoving =
    !state.dragging &&
    (Math.abs(state.position.value - state.targetCenter) > 0.08 ||
      Math.abs(state.size.value - state.targetWidth) > 0.08 ||
      Math.abs(state.position.velocity) > 0.4 ||
      Math.abs(state.size.velocity) > 0.4)
  const morphMoving =
    Math.abs(state.pressure - state.pressureTarget) > 0.002 ||
    state.bulge > 0.003 ||
    state.impact > 0.003
  const active = state.dragging || springMoving || morphMoving
  if (!active) settleMotion(state)
  return { active, moving: springMoving || state.dragging }
}

/** 创建预设透镜 rAF 弹簧控制器；在 `reduced` 模式下同步落位，不启动动画循环。 */
export function createPresetMotion(paint: (state: PresetMotionState, moving: boolean) => void) {
  const state: PresetMotionState = {
    position: { value: 0, velocity: 0 },
    size: { value: 100, velocity: 0 },
    targetCenter: 0,
    targetWidth: 100,
    pressure: 0,
    pressureTarget: 0,
    bulge: 0,
    impact: 0,
    dragging: false,
    dragVelocity: 0,
    reduced: false,
    frame: 0,
    previous: 0,
  }
  const stop = (): void => {
    cancelAnimationFrame(state.frame)
    state.frame = 0
    state.previous = 0
  }
  const draw = (time: number): void => {
    const result = stepMotionFrame(state, time)
    paint(state, result.moving)
    state.frame = result.active ? requestAnimationFrame(draw) : 0
  }
  const wake = (): void => {
    if (state.reduced) {
      stop()
      settleMotion(state)
      paint(state, false)
    } else if (state.frame === 0) state.frame = requestAnimationFrame(draw)
  }
  return {
    move(center: number, width: number, immediate: boolean): void {
      state.targetCenter = center
      state.targetWidth = width
      if (immediate || state.reduced) {
        stop()
        settleMotion(state)
        paint(state, false)
      } else wake()
    },
    setPressure(next: number): void {
      state.pressureTarget = clampNumber(next, 0, 1)
      wake()
    },
    setDrag(center: number, width: number, velocity: number): void {
      state.dragging = true
      state.position.value = center
      state.position.velocity = 0
      state.targetCenter = center
      state.targetWidth = width
      state.dragVelocity = velocity
      wake()
    },
    endDrag(center: number, width: number, velocity: number): void {
      state.dragging = false
      state.position.velocity = velocity
      state.targetCenter = center
      state.targetWidth = width
      state.dragVelocity = 0
      wake()
    },
    setReduced(next: boolean): void {
      state.reduced = next
      if (next) wake()
    },
    repaint: (): void => paint(state, state.frame !== 0 || state.dragging),
    getCenter: (): number => state.position.value,
    stop,
  }
}

/** 预设透镜运动控制器实例类型。 */
export type PresetMotionController = ReturnType<typeof createPresetMotion>
