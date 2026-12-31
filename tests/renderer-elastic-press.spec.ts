/**
 * 弹性按压数学模型单元测试（运行在 Vitest Node 环境）：
 * 验证按压膨胀比例封顶、短边拖拽行程、0.55 橡皮筋阻尼、悬停抬升合成、纯轴向 CSS 变换以及解析弹簧阻尼特性。
 */
import { describe, expect, it } from 'vitest'

import {
  combineLift,
  elasticTransform,
  HOVER_SWELL,
  PRESS_SPRING,
  pressGrowth,
  pullLimit,
  rubberBand,
  SETTLE_SPRING,
  springToward,
  stepSpring,
  TRACK_SPRING,
} from '../src/renderer/src/shared/ui/elasticPressMath.ts'

function simulateToward(target: number, frames: number) {
  let state = { value: 0, velocity: 0 }
  let peak = 0
  for (let step = 0; step < frames; step += 1) {
    state = springToward(state.value, state.velocity, target, 1 / 60)
    peak = Math.max(peak, state.value)
  }
  return { finalValue: state.value, peak }
}

function simulateTrack(target: number, frames: number) {
  let state = { value: 0, velocity: 0 }
  let peak = 0
  for (let step = 0; step < frames; step += 1) {
    state = stepSpring(state, { ...TRACK_SPRING, target, deltaSeconds: 1 / 60 })
    peak = Math.max(peak, state.value)
  }
  return { finalValue: state.value, peak }
}

describe('elasticPressMath 数值与物理曲线', () => {
  it('按最长边推导鼓起比例：小尺寸封顶 25%，大尺寸按 16px 绝对增量封顶', () => {
    const cases: readonly [length: number, expected: number][] = [
      [32, 0.25],
      [64, 0.25],
      [128, 16 / 128],
      [320, 16 / 320],
    ]
    for (const [length, expected] of cases) {
      expect(pressGrowth(length)).toBeCloseTo(expected)
    }
    expect(pressGrowth(0)).toBe(0)
  })

  it('拖拽位移上限等于短边长度的 7 / 32，非正尺寸返回 0', () => {
    expect(pullLimit(16)).toBeCloseTo(3.5)
    expect(pullLimit(32)).toBeCloseTo(7)
    expect(pullLimit(64)).toBeCloseTo(14)
    expect(pullLimit(-4)).toBe(0)
  })

  it('橡皮筋曲线起始斜率为 0.55，单调递增有界且呈奇函数对称', () => {
    const cap = pullLimit(32)
    expect(rubberBand(0, cap)).toBe(0)
    expect(rubberBand(0.001, cap) / 0.001).toBeCloseTo(0.55, 3)

    const outputs = [1, 4, 12, 40, 400].map(offset => rubberBand(offset, cap))
    for (let idx = 0; idx < outputs.length; idx += 1) {
      const current = outputs[idx]!
      expect(current).toBeGreaterThan(0)
      expect(current).toBeLessThan(cap)
      if (idx > 0) {
        expect(current).toBeGreaterThan(outputs[idx - 1]!)
      }
    }

    expect(rubberBand(-12, cap)).toBeCloseTo(-rubberBand(12, cap))
    expect(rubberBand(12, 0)).toBe(0)
  })

  it('组合抬升平滑衔接悬停预抬与按压满程，并裁剪负输入', () => {
    expect(combineLift(0, HOVER_SWELL)).toBeCloseTo(0.4)
    expect(combineLift(1, HOVER_SWELL)).toBeCloseTo(1)
    expect(combineLift(0.5, HOVER_SWELL)).toBeCloseTo(0.7)
    expect(combineLift(-0.2, 0)).toBe(0)
  })

  it('生成的 CSS 变换仅含平移与轴向缩放，不包含旋转斜切，零尺寸退化为 none', () => {
    const pressedBar = elasticTransform({ width: 128, height: 32, lift: 1, pullX: 0, pullY: 0 })
    expect(pressedBar).toBe('translate3d(0px, 0px, 0) scale(1.125, 1.125)')

    const pulledBox = elasticTransform({ width: 40, height: 40, lift: 0, pullX: 6, pullY: 8 })
    expect(pulledBox).toBe('translate3d(6px, 8px, 0) scale(1.075, 1.1)')
    expect(pulledBox).not.toContain('rotate')

    expect(elasticTransform({ width: 0, height: 32, lift: 1, pullX: 0, pullY: 0 })).toBe('none')
  })

  it('按压与回落弹簧具备欠阻尼回弹，跟手追踪弹簧保持临界阻尼无过冲', () => {
    expect(PRESS_SPRING).toEqual({ stiffness: 311, dampingRatio: 0.593 })
    expect(SETTLE_SPRING.dampingRatio).toBeCloseTo(0.68)

    const underdamped = simulateToward(1, 60)
    expect(underdamped.peak).toBeGreaterThan(1.04)
    expect(underdamped.finalValue).toBeCloseTo(1, 2)

    const critical = simulateTrack(10, 15)
    expect(critical.peak).toBeLessThanOrEqual(10.001)
    expect(critical.finalValue).toBeGreaterThan(9.8)
  })
})
