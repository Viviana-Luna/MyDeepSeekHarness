/**
 * 侧栏弹性选择指示条的纯数学曲线：计算「前缘领先冲刺、后缘滞后追赶」的起止坐标与动态拉伸长度。
 * 运行在 renderer；纯函数计算模块，无 DOM 副作用或持有资源。
 */

/** 一次选择切换动画的总时长（毫秒），与模式栏胶囊滑块节拍对齐。 */
export const SELECTION_WORM_DURATION_MS = 260

/** 静止态指示条的标准长度（像素）。 */
export const SELECTION_WORM_REST_SIZE = 16

/** 静止态指示条的标准厚度（像素）。 */
export const SELECTION_WORM_THICKNESS = 3

/** 前缘率先抵达目标边所占用的归一化时间窗口上限。 */
const LEAD_END_FRACTION = 0.6

/** 后缘开始启动追赶前的归一化延迟比例。 */
const TRAIL_START_FRACTION = 0.35

/** 弹性选择指示条单帧插值所需的起止边界与归一化时间进度。 */
export interface SelectionWormInput {
  /** 起始区间的前边界（垂直轨道为上缘，水平轨道为左缘）。 */
  readonly fromStart: number
  /** 起始区间的后边界（垂直轨道为下缘，水平轨道为右缘）。 */
  readonly fromEnd: number
  /** 目标静止区间的前边界。 */
  readonly toStart: number
  /** 目标静止区间的后边界。 */
  readonly toEnd: number
  /** 归一化线性动画进度，范围为 `[0, 1]`。 */
  readonly progress: number
}

/** 某一动画时刻指示条的瞬时覆盖区间。 */
export interface SelectionWormSpan {
  /** 当前帧前边界坐标。 */
  readonly start: number
  /** 当前帧后边界坐标。 */
  readonly end: number
  /** 当前帧指示条长度（`end - start`）。 */
  readonly size: number
}

/** 标准三次缓出曲线（等效 `Curves.easeOutCubic`），驱动前缘快速冲刺并柔和减速。 */
export function easeOutCubic(progress: number): number {
  const unit = clampUnit(progress)
  const remainder = 1 - unit
  return 1 - remainder * remainder * remainder
}

/** 标准三次缓入缓出曲线（等效 `Curves.easeInOutCubic`），驱动后缘蓄力追赶并平滑落位。 */
export function easeInOutCubic(progress: number): number {
  const unit = clampUnit(progress)
  if (unit < 0.5) return 4 * unit * unit * unit
  const mirrored = -2 * unit + 2
  return 1 - (mirrored * mirrored * mirrored) / 2
}

/**
 * 计算给定进度下指示条的拉伸边界：
 * 前缘在 `[0, 0.6]` 区间冲至目标边缘，后缘在 `[0.35, 1.0]` 区间追赶收口，形成自然伸缩。
 */
export function computeSelectionWormSpan(input: SelectionWormInput): SelectionWormSpan {
  const unit = clampUnit(input.progress)
  const leadFactor = easeOutCubic(windowedProgress(unit, 0, LEAD_END_FRACTION))
  const trailFactor = easeInOutCubic(windowedProgress(unit, TRAIL_START_FRACTION, 1))
  const isAdvancing = input.toStart >= input.fromStart

  const startFactor = isAdvancing ? trailFactor : leadFactor
  const endFactor = isAdvancing ? leadFactor : trailFactor
  const start = mixNumber(input.fromStart, input.toStart, startFactor)
  const rawEnd = mixNumber(input.fromEnd, input.toEnd, endFactor)
  const minSpanSize = Math.max(0, input.toEnd - input.toStart)
  const end = Math.max(rawEnd, start + minSpanSize)

  return { start, end, size: end - start }
}

function windowedProgress(value: number, windowStart: number, windowEnd: number): number {
  const width = windowEnd - windowStart
  if (width <= 0) return 1
  return clampUnit((value - windowStart) / width)
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function mixNumber(from: number, to: number, factor: number): number {
  return from + (to - from) * factor
}
