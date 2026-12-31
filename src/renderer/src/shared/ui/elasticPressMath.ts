/**
 * 弹性按压物理数学内核：提供鼓起比例、短边拖动行程、Apple 0.55 橡皮筋阻尼与闭式阻尼弹簧求解器。
 * 运行在 renderer；纯数学计算模块，无 DOM 副作用或持有资源。
 */

/** 基准按压鼓起常数（1 / 8）。 */
export const PRESS_GROWTH_BASE = 1 / 8

/** 满压等比鼓起上限（0.25），保证小尺寸图标同样具备清晰反馈。 */
export const PRESS_MAX_GROWTH = PRESS_GROWTH_BASE * 2

/** 满压尺寸增量的绝对像素封顶（16px），防止宽大按钮过度膨胀。 */
export const PRESS_GROWTH_CEILING = 16

/** 悬停预抬升目标进度：与按压组合时保持轻盈抬升，松手后平滑落回悬停态。 */
export const HOVER_SWELL = 0.4

/** 快速轻触的最低冲顶阈值：松手时至少推进到 0.975 再回弹，确保短点击视觉完整。 */
export const LIFT_SNAP = 0.975

/** 拖动最大位移占控件短边的比例（7 / 32）。 */
export const PULL_LIMIT_RATIO = 7 / 32

/** Apple UIScrollView 同源橡皮筋阻尼系数（起点斜率 0.55）。 */
export const RUBBER_BAND_COEFFICIENT = 0.55

/** 位移轴向拉伸系数：按单轴位移与对应轴向边长之比乘以 0.5 叠加缩放。 */
export const PULL_STRETCH = 0.5

const SCALE_FLOOR = 0.75
const CRITICAL_DAMPING_TOLERANCE = 1e-6
const DEFAULT_FALLBACK_STIFFNESS = 311
const AXIS_STRETCH_DEADZONE = 0.001

/** 单位质量（m = 1）阻尼弹簧参数。 */
export interface SpringConfig {
  /** 弹簧刚度 k，越大响应越迅捷。 */
  readonly stiffness: number
  /** 阻尼比 ζ；小于 1 为欠阻尼回弹，等于 1 为临界阻尼，大于 1 为过阻尼。 */
  readonly dampingRatio: number
}

/**
 * 将苹果风格的时长与弹性系数（duration / bounce）换算为刚度与阻尼比。
 * @param durationSeconds 期望主周期时长（秒）；非正值时回退到默认临界阻尼参数。
 * @param bounce 弹性系数（0 表示临界阻尼，正值产生过冲回弹）。
 */
export function springFromDurationBounce(durationSeconds: number, bounce: number): SpringConfig {
  if (!(durationSeconds > 0)) {
    return { stiffness: DEFAULT_FALLBACK_STIFFNESS, dampingRatio: 1 }
  }
  const angularFreq = (2 * Math.PI) / durationSeconds
  return {
    stiffness: angularFreq * angularFreq,
    dampingRatio: Math.max(0, 1 - bounce),
  }
}

/** 按压鼓起、松手回弹与位移复位所使用的核心欠阻尼弹簧。 */
export const PRESS_SPRING: SpringConfig = { stiffness: 311, dampingRatio: 0.593 }

/** 拖动跟手追随弹簧（120ms 临界阻尼，紧贴指针且零过冲）。 */
export const TRACK_SPRING: SpringConfig = springFromDurationBounce(0.12, 0)

/** 悬停预抬升与离开回落弹簧（500ms，轻微过冲落定）。 */
export const SETTLE_SPRING: SpringConfig = springFromDurationBounce(0.5, 0.32)

/** 单帧弹性按压形变所需的控件尺寸、抬升进度与位移快照。 */
export interface ElasticPressFrame {
  /** 控件布局宽度（像素）。 */
  readonly width: number
  /** 控件布局高度（像素）。 */
  readonly height: number
  /** 组合抬升进度（0 为静止、0.4 为悬停、1 为满压，过冲阶段可大于 1）。 */
  readonly lift: number
  /** 经橡皮筋与追随弹簧平滑后的水平偏移（像素）。 */
  readonly pullX: number
  /** 经橡皮筋与追随弹簧平滑后的垂直偏移（像素）。 */
  readonly pullY: number
  /** 满压最大增量像素上限，默认 16px。 */
  readonly maxGrowth?: number
}

/** 单通道阻尼弹簧的当前位置与速度状态。 */
export interface SpringStep {
  readonly value: number
  readonly velocity: number
}

/** 单步闭式弹簧积分的驱动参数。 */
export interface SpringStepConfig {
  readonly target: number
  readonly deltaSeconds: number
  readonly stiffness: number
  readonly dampingRatio: number
}

interface OscillatorInput {
  readonly offset: number
  readonly velocity: number
  readonly target: number
  readonly omega: number
  readonly zeta: number
  readonly dt: number
}

/**
 * 计算控件满压时的统一等比鼓起比例：以最长边为基准，小控件封顶 25%，宽控件按像素上限封顶。
 * @param longestSide 控件较长边的像素尺寸。
 * @param maxGrowth 允许增加的最大像素数，默认 16。
 */
export function pressGrowth(longestSide: number, maxGrowth = PRESS_GROWTH_CEILING): number {
  if (!(longestSide > 0) || !(maxGrowth > 0)) return 0
  return Math.min(PRESS_MAX_GROWTH, maxGrowth / longestSide)
}

/**
 * 计算控件允许的最大拖动行程：取短边的 7 / 32。
 * @param shortestSide 控件较短边的像素尺寸。
 */
export function pullLimit(shortestSide: number): number {
  if (!(shortestSide > 0)) return 0
  return shortestSide * PULL_LIMIT_RATIO
}

/**
 * 对原始指针位移施加 Apple 0.55 橡皮筋非线性压缩，单调递增且渐近于 `limit`。
 * @param offset 指针相对按下点的原始位移。
 * @param limit 该控件允许的最大拖动行程。
 */
export function rubberBand(offset: number, limit: number): number {
  if (!(limit > 0) || !Number.isFinite(offset) || offset === 0) return 0
  const magnitude = Math.abs(offset)
  const damped = limit * (1 - 1 / ((magnitude * RUBBER_BAND_COEFFICIENT) / limit + 1))
  return Math.sign(offset) * damped
}

/**
 * 组合按压进度与悬停进度，使悬停态按下平滑过渡至 1、松手后回落至悬停态。
 * @param press 当前按压弹簧位置。
 * @param hover 当前悬停弹簧位置。
 */
export function combineLift(press: number, hover: number): number {
  return clampNumber(press + (1 - press) * hover, 0, 2)
}

/**
 * 将单帧物理状态格式化为 CSS `transform` 字符串（统一等比鼓起 + 纯轴向位移拉伸，无斜切）。
 * @param frame 当前帧的尺寸、抬升进度与位移信息。
 */
export function elasticTransform(frame: ElasticPressFrame): string {
  const { width, height, lift, pullX, pullY, maxGrowth = PRESS_GROWTH_CEILING } = frame
  if (width <= 0 || height <= 0) return 'none'
  const uniformSwell = 1 + lift * pressGrowth(Math.max(width, height), maxGrowth)
  const stretchX = axisStretch(pullX, width)
  const stretchY = axisStretch(pullY, height)
  const scaleX = Math.max(SCALE_FLOOR, uniformSwell * (1 + stretchX))
  const scaleY = Math.max(SCALE_FLOOR, uniformSwell * (1 + stretchY))
  return `translate3d(${roundMilli(pullX)}px, ${roundMilli(pullY)}px, 0) scale(${roundMilli(scaleX)}, ${roundMilli(scaleY)})`
}

/**
 * 使用默认核心按压弹簧（`PRESS_SPRING`）向目标值推进单步积分。
 */
export function springToward(
  current: number,
  velocity: number,
  target: number,
  deltaSeconds: number,
): SpringStep {
  return stepSpring(
    { value: current, velocity },
    {
      target,
      deltaSeconds,
      stiffness: PRESS_SPRING.stiffness,
      dampingRatio: PRESS_SPRING.dampingRatio,
    },
  )
}

/**
 * 闭式解析求解单自由度阻尼谐振子，连续覆盖欠阻尼、临界阻尼与过阻尼三种区间。
 * @param state 当前通道的位置与速度。
 * @param config 目标位置、步进时长及弹簧刚度/阻尼比。
 */
export function stepSpring(state: SpringStep, config: SpringStepConfig): SpringStep {
  const dt = Number.isFinite(config.deltaSeconds) ? Math.max(0, config.deltaSeconds) : 0
  if (dt === 0) return { value: state.value, velocity: state.velocity }
  if (!(config.stiffness > 0)) return { value: config.target, velocity: 0 }

  const input: OscillatorInput = {
    offset: state.value - config.target,
    velocity: state.velocity,
    target: config.target,
    omega: Math.sqrt(config.stiffness),
    zeta: Math.max(0, config.dampingRatio),
    dt,
  }

  if (Math.abs(input.zeta - 1) <= CRITICAL_DAMPING_TOLERANCE) {
    return solveCriticalDamping(input)
  }
  if (input.zeta < 1) {
    return solveUnderDamping(input)
  }
  return solveOverDamping(input)
}

function solveCriticalDamping(input: OscillatorInput): SpringStep {
  const { offset, velocity, target, omega, dt } = input
  const envelope = Math.exp(-omega * dt)
  const linearTerm = velocity + omega * offset
  return {
    value: target + (offset + linearTerm * dt) * envelope,
    velocity: (velocity - omega * linearTerm * dt) * envelope,
  }
}

function solveUnderDamping(input: OscillatorInput): SpringStep {
  const { offset, velocity, target, omega, zeta, dt } = input
  const dampedOmega = omega * Math.sqrt(1 - zeta * zeta)
  const envelope = Math.exp(-zeta * omega * dt)
  const decayRate = zeta * omega
  const cosPhase = Math.cos(dampedOmega * dt)
  const sinPhase = Math.sin(dampedOmega * dt)
  const coeffCos = offset
  const coeffSin = (velocity + decayRate * offset) / dampedOmega
  const nextOffset = envelope * (coeffCos * cosPhase + coeffSin * sinPhase)
  const nextVelocity =
    envelope *
    ((coeffSin * dampedOmega - decayRate * coeffCos) * cosPhase -
      (coeffCos * dampedOmega + decayRate * coeffSin) * sinPhase)
  return { value: target + nextOffset, velocity: nextVelocity }
}

function solveOverDamping(input: OscillatorInput): SpringStep {
  const { offset, velocity, target, omega, zeta, dt } = input
  const spread = omega * Math.sqrt(zeta * zeta - 1)
  const rootFast = -omega * zeta - spread
  const rootSlow = -omega * zeta + spread
  const coeffSlow = (velocity - rootFast * offset) / (2 * spread)
  const coeffFast = (rootSlow * offset - velocity) / (2 * spread)
  const expSlow = Math.exp(rootSlow * dt)
  const expFast = Math.exp(rootFast * dt)
  return {
    value: target + coeffSlow * expSlow + coeffFast * expFast,
    velocity: coeffSlow * rootSlow * expSlow + coeffFast * rootFast * expFast,
  }
}

function axisStretch(pull: number, axisSize: number): number {
  const absPull = Math.abs(pull)
  if (absPull <= AXIS_STRETCH_DEADZONE) return 0
  return (absPull / axisSize) * PULL_STRETCH
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function roundMilli(value: number): number {
  return Math.round(value * 1000) / 1000
}
