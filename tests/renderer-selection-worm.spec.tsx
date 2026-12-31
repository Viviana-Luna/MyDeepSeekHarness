// @vitest-environment jsdom
/**
 * 侧栏弹性选择指示条单元测试（运行在 Vitest jsdom 环境）：
 * 校验 `computeSelectionWormSpan` 的双向拉长与收缩轨迹，以及 `useSelectionWorm`
 * 在真实 DOM 中的逐帧伸展回弹和减弱动态无障碍瞬时落位。
 * 每次用例结束后通过 `cleanup`、`vi.unstubAllGlobals` 与 `vi.restoreAllMocks` 还原环境。
 */
import { cleanup, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SELECTION_WORM_REST_SIZE,
  computeSelectionWormSpan,
} from '../src/renderer/src/shared/ui/selectionWormMath.ts'
import { useSelectionWorm } from '../src/renderer/src/shared/ui/useSelectionWorm.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function waitNextFrame(): Promise<void> {
  return new Promise(resolve => {
    window.requestAnimationFrame(() => resolve(undefined))
  })
}

async function trackPeakHeightUntilSettled(
  worm: HTMLSpanElement,
  targetTop: string,
  remainingFrames: number,
  currentPeak = 0,
): Promise<number> {
  if (remainingFrames <= 0) return currentPeak
  await waitNextFrame()
  const nextPeak = Math.max(currentPeak, Number.parseFloat(worm.style.height) || 0)
  const restHeight = `${String(SELECTION_WORM_REST_SIZE)}px`
  if (worm.style.top === targetTop && worm.style.height === restHeight) {
    return nextPeak
  }
  return trackPeakHeightUntilSettled(worm, targetTop, remainingFrames - 1, nextPeak)
}

function attachSyntheticMetrics(node: HTMLButtonElement | null, index: number) {
  if (node === null) return
  // jsdom 缺少真实排版引擎，手动注入与侧栏一致的项高度与纵向步进。
  Object.defineProperty(node, 'offsetTop', { configurable: true, value: index * 44 })
  Object.defineProperty(node, 'offsetHeight', { configurable: true, value: 36 })
  Object.defineProperty(node, 'offsetParent', { configurable: true, value: node.parentElement })
}

function VerticalWormFixture({ activeIndex }: { readonly activeIndex: number }) {
  const containerRef = useRef<HTMLElement>(null)
  const indicatorRef = useSelectionWorm({
    containerRef,
    activeSelector: 'button.is-active',
    activeKey: activeIndex,
  })

  return (
    <nav ref={containerRef} style={{ position: 'relative' }}>
      <span ref={indicatorRef} className="test-worm" />
      {[0, 1, 2].map(index => (
        <button
          key={index}
          type="button"
          className={activeIndex === index ? 'is-active' : ''}
          ref={node => attachSyntheticMetrics(node, index)}
        >
          项 {index}
        </button>
      ))}
    </nav>
  )
}

describe('侧栏弹性选择指示条', () => {
  it('上下切换轨迹在前缘先抵达、后缘追赶期间显著拉长，并在终点收缩为静止高度', () => {
    const startFrame = computeSelectionWormSpan({
      fromStart: 10,
      fromEnd: 26,
      toStart: 98,
      toEnd: 114,
      progress: 0,
    })
    expect(startFrame.start).toBe(10)
    expect(startFrame.size).toBe(SELECTION_WORM_REST_SIZE)

    const midDownward = computeSelectionWormSpan({
      fromStart: 10,
      fromEnd: 26,
      toStart: 98,
      toEnd: 114,
      progress: 0.45,
    })
    expect(midDownward.start).toBeLessThan(30)
    expect(midDownward.end).toBeGreaterThan(95)
    expect(midDownward.size).toBeGreaterThan(SELECTION_WORM_REST_SIZE * 3)

    const endFrame = computeSelectionWormSpan({
      fromStart: 10,
      fromEnd: 26,
      toStart: 98,
      toEnd: 114,
      progress: 1,
    })
    expect(endFrame).toEqual({ start: 98, end: 114, size: SELECTION_WORM_REST_SIZE })

    const midUpward = computeSelectionWormSpan({
      fromStart: 98,
      fromEnd: 114,
      toStart: 10,
      toEnd: 26,
      progress: 0.45,
    })
    expect(midUpward.start).toBeLessThan(30)
    expect(midUpward.end).toBeGreaterThan(90)
    expect(midUpward.size).toBeGreaterThan(SELECTION_WORM_REST_SIZE * 3)
  })

  it('真实组件切换项时逐帧伸展后收敛到目标位置，开启减少动态时直接落位', async () => {
    const view = render(<VerticalWormFixture activeIndex={0} />)
    const worm = view.container.querySelector<HTMLSpanElement>('.test-worm')!
    expect(worm.style.top).toBe('10px')
    expect(worm.style.height).toBe('16px')

    view.rerender(<VerticalWormFixture activeIndex={2} />)
    const peakHeight = await trackPeakHeightUntilSettled(worm, '98px', 40)
    expect(peakHeight).toBeGreaterThan(40)
    expect(worm.style.top).toBe('98px')
    expect(worm.style.height).toBe('16px')

    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    view.rerender(<VerticalWormFixture activeIndex={0} />)
    expect(worm.style.top).toBe('10px')
    expect(worm.style.height).toBe('16px')
  })
})
