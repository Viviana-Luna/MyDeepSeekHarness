/**
 * 推理等级星云滑块的光谱色板插值与弹簧物理纯函数模块：
 * 提供低/中/高/极高四段星云光谱在明暗主题下的平滑连续插值，以及拖拽跟随与松手磁吸的半隐式弹簧积分。
 * 运行在 renderer 或纯单元测试环境，无 DOM 副作用。
 */

/** 单个星云光谱阶段的颜色定义。 */
export interface EffortPalette {
  readonly stops: readonly [string, string, string, string]
  readonly accent: string
  readonly glow: string
  readonly sparkCore: string
  readonly sparkOuter: string
  readonly border: string
}

/** 弹簧积分器状态。 */
export interface SpringProgressState {
  readonly value: number
  readonly velocity: number
}

type RgbTuple = readonly [number, number, number]

interface PaletteKeypoint {
  readonly energy: number
  readonly stops: readonly [RgbTuple, RgbTuple, RgbTuple, RgbTuple]
  readonly accent: RgbTuple
  readonly glow: RgbTuple
  readonly sparkCore: RgbTuple
  readonly sparkOuter: RgbTuple
  readonly border: RgbTuple
}

const DARK_KEYPOINTS: readonly PaletteKeypoint[] = [
  {
    energy: 0,
    stops: [
      [24, 32, 84],
      [37, 99, 235],
      [96, 165, 250],
      [186, 230, 253],
    ],
    accent: [125, 211, 252],
    glow: [59, 130, 246],
    sparkCore: [224, 242, 254],
    sparkOuter: [96, 165, 250],
    border: [96, 165, 250],
  },
  {
    energy: 0.36,
    stops: [
      [46, 16, 101],
      [109, 40, 217],
      [168, 85, 247],
      [233, 213, 255],
    ],
    accent: [192, 132, 252],
    glow: [168, 85, 247],
    sparkCore: [245, 208, 254],
    sparkOuter: [168, 85, 247],
    border: [168, 85, 247],
  },
  {
    energy: 0.72,
    stops: [
      [59, 7, 100],
      [124, 58, 237],
      [217, 70, 239],
      [245, 208, 254],
    ],
    accent: [245, 165, 36],
    glow: [217, 70, 239],
    sparkCore: [254, 240, 138],
    sparkOuter: [232, 121, 249],
    border: [217, 70, 239],
  },
  {
    energy: 1,
    stops: [
      [52, 11, 104],
      [147, 51, 234],
      [236, 72, 153],
      [251, 191, 36],
    ],
    accent: [251, 191, 36],
    glow: [245, 158, 11],
    sparkCore: [254, 249, 195],
    sparkOuter: [251, 146, 60],
    border: [245, 158, 11],
  },
]

const LIGHT_KEYPOINTS: readonly PaletteKeypoint[] = [
  {
    energy: 0,
    stops: [
      [30, 64, 175],
      [59, 130, 246],
      [96, 165, 250],
      [191, 219, 254],
    ],
    accent: [29, 78, 216],
    glow: [59, 130, 246],
    sparkCore: [255, 255, 255],
    sparkOuter: [59, 130, 246],
    border: [59, 130, 246],
  },
  {
    energy: 0.36,
    stops: [
      [76, 29, 149],
      [124, 58, 237],
      [168, 85, 247],
      [233, 213, 255],
    ],
    accent: [109, 40, 217],
    glow: [139, 92, 246],
    sparkCore: [255, 255, 255],
    sparkOuter: [147, 51, 234],
    border: [124, 58, 237],
  },
  {
    energy: 0.72,
    stops: [
      [88, 28, 135],
      [147, 51, 234],
      [217, 70, 239],
      [245, 208, 254],
    ],
    accent: [180, 83, 9],
    glow: [192, 38, 211],
    sparkCore: [255, 251, 235],
    sparkOuter: [217, 70, 239],
    border: [192, 38, 211],
  },
  {
    energy: 1,
    stops: [
      [88, 28, 135],
      [168, 85, 247],
      [236, 72, 153],
      [245, 158, 11],
    ],
    accent: [194, 65, 12],
    glow: [234, 88, 12],
    sparkCore: [255, 251, 235],
    sparkOuter: [245, 158, 11],
    border: [234, 88, 12],
  },
]

/** 将数值限制在闭区间 `[min, max]` 内。 */
export function clampUnit(value: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, value))
}

function lerpRgb(a: RgbTuple, b: RgbTuple, t: number): string {
  const r = Math.round(a[0] + (b[0] - a[0]) * t)
  const g = Math.round(a[1] + (b[1] - a[1]) * t)
  const blue = Math.round(a[2] + (b[2] - a[2]) * t)
  return `rgb(${String(r)} ${String(g)} ${String(blue)})`
}

/** 按连续能量进度 `0..1` 平滑插值对应明暗主题的星云光谱色板。 */
export function sampleEffortPalette(energy: number, light: boolean): EffortPalette {
  const clamped = clampUnit(energy)
  const table = light ? LIGHT_KEYPOINTS : DARK_KEYPOINTS
  let lower = table[0]!
  let upper = table.at(-1)!
  for (let index = 0; index < table.length - 1; index += 1) {
    const start = table[index]!
    const end = table[index + 1]!
    if (clamped >= start.energy && clamped <= end.energy) {
      lower = start
      upper = end
      break
    }
  }
  const span = Math.max(0.0001, upper.energy - lower.energy)
  const t = clampUnit((clamped - lower.energy) / span)
  return {
    stops: [
      lerpRgb(lower.stops[0], upper.stops[0], t),
      lerpRgb(lower.stops[1], upper.stops[1], t),
      lerpRgb(lower.stops[2], upper.stops[2], t),
      lerpRgb(lower.stops[3], upper.stops[3], t),
    ],
    accent: lerpRgb(lower.accent, upper.accent, t),
    glow: lerpRgb(lower.glow, upper.glow, t),
    sparkCore: lerpRgb(lower.sparkCore, upper.sparkCore, t),
    sparkOuter: lerpRgb(lower.sparkOuter, upper.sparkOuter, t),
    border: lerpRgb(lower.border, upper.border, t),
  }
}

/** 推进一帧半隐式弹簧积分：拖动期间高刚度紧跟指针，松手归位时保留轻盈弹性阻尼。 */
export function stepSpring(
  state: SpringProgressState,
  target: number,
  dtSeconds: number,
  dragging: boolean,
): SpringProgressState {
  const dt = Math.min(dtSeconds, 0.04)
  const stiffness = dragging ? 420 : 250
  const damping = dragging ? 34 : 21
  const force = (target - state.value) * stiffness
  const nextVelocity = (state.velocity + force * dt) * Math.exp(-damping * dt)
  const nextValue = clampUnit(state.value + nextVelocity * dt)
  if (Math.abs(target - nextValue) < 0.0008 && Math.abs(nextVelocity) < 0.002) {
    return { value: target, velocity: 0 }
  }
  return { value: nextValue, velocity: nextVelocity }
}
