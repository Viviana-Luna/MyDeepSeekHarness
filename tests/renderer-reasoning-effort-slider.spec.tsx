// @vitest-environment jsdom
/**
 * 推理等级星海粒子滑块单元测试：
 * 覆盖四段星云光谱色板插值、弹簧物理收敛、连续拖拽预览与松手磁吸提交、满档标记及减少动态降级。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ReasoningEffortSlider,
  type ReasoningEffortChoice,
} from '../src/renderer/src/shared/ui/ReasoningEffortSlider.tsx'
import {
  sampleEffortPalette,
  stepSpring,
} from '../src/renderer/src/shared/ui/reasoning-effort-palette.ts'

const CHOICES: readonly ReasoningEffortChoice[] = [
  { id: 'low', label: '低', description: '快速响应' },
  { id: 'medium', label: '中', description: '平衡深度' },
  { id: 'high', label: '高', description: '深度推理' },
  { id: 'max', label: '极高', description: '全力思考' },
]

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ReasoningEffortSlider 星海粒子与弹簧交互', () => {
  it('四段星云光谱随能量平滑过渡且区分明暗主题色板', () => {
    const lowDark = sampleEffortPalette(0, false)
    const midDark = sampleEffortPalette(0.5, false)
    const maxDark = sampleEffortPalette(1, false)
    const maxLight = sampleEffortPalette(1, true)

    expect(lowDark.accent).not.toBe(midDark.accent)
    expect(midDark.accent).not.toBe(maxDark.accent)
    expect(maxDark.accent).not.toBe(maxLight.accent)
    expect(sampleEffortPalette(-1, false)).toEqual(lowDark)
    expect(sampleEffortPalette(2, false)).toEqual(maxDark)
  })

  it('半隐式弹簧积分在有限步内平滑收敛至目标档位且不越出 [0, 1]', () => {
    let state = { value: 0, velocity: 0 }
    for (let step = 0; step < 90; step += 1) {
      state = stepSpring(state, 1, 1 / 60, false)
      expect(state.value).toBeGreaterThanOrEqual(0)
      expect(state.value).toBeLessThanOrEqual(1)
    }
    expect(state.value).toBe(1)
    expect(state.velocity).toBe(0)
  })

  it('支持无级拖拽实时预览并在松手时磁吸提交，同时在满档激活能量标记', () => {
    const onChange = vi.fn()
    const { container } = render(
      <ReasoningEffortSlider choices={CHOICES} selectedId="low" onChange={onChange} />,
    )

    const card = container.querySelector<HTMLElement>('[data-reasoning-slider="true"]')!
    const canvas = container.querySelector<HTMLCanvasElement>('canvas[data-effort-fx="true"]')
    const shell = canvas?.parentElement as HTMLElement
    expect(canvas).not.toBeNull()
    expect(card.dataset.maxEffort).toBeUndefined()

    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 228,
      bottom: 28,
      width: 228,
      height: 28,
      toJSON: () => ({}),
    })

    // 拖动到约 66% 处（高）仅实时预览，不提前提交
    fireEvent.pointerDown(shell, { button: 0, pointerId: 1, clientX: 148 })
    expect(card.dataset.dragging).toBe('true')
    expect(screen.getByText('高')).toBeTruthy()
    expect(onChange).not.toHaveBeenCalled()

    // 继续拖到最右端（极高）触发满档标记，松手后提交
    fireEvent.pointerMove(shell, { pointerId: 1, clientX: 220 })
    expect(screen.getByText('极高')).toBeTruthy()
    expect(card.dataset.maxEffort).toBe('true')

    fireEvent.pointerUp(shell, { pointerId: 1, clientX: 220 })
    expect(card.dataset.dragging).toBeUndefined()
    expect(onChange).toHaveBeenCalledWith(CHOICES[3])
  })

  it('支持原生 range 键盘变更并在 prefers-reduced-motion 下不启动持续动画循环', () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')
    vi.stubGlobal(
      'matchMedia',
      vi.fn(
        (query: string) =>
          ({
            matches: query.includes('prefers-reduced-motion'),
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
          }) as unknown as MediaQueryList,
      ),
    )

    const onChange = vi.fn()
    render(<ReasoningEffortSlider choices={CHOICES} selectedId="medium" onChange={onChange} />)
    expect(rafSpy).not.toHaveBeenCalled()

    const slider = screen.getByRole<HTMLInputElement>('slider', { name: '推理等级' })
    fireEvent.change(slider, { target: { value: '2' } })
    expect(onChange).toHaveBeenCalledWith(CHOICES[2])
  })

  it('拖拽期间父级重建相同档位数组引用不会打断当前拖拽预览与松手提交', () => {
    const onChange = vi.fn()
    const view = render(
      <ReasoningEffortSlider choices={CHOICES} selectedId="low" onChange={onChange} />,
    )
    const card = view.container.querySelector<HTMLElement>('[data-reasoning-slider="true"]')!
    const shell = view.container.querySelector<HTMLCanvasElement>('canvas[data-effort-fx="true"]')!
      .parentElement as HTMLElement
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 228,
      bottom: 28,
      width: 228,
      height: 28,
      toJSON: () => ({}),
    })

    fireEvent.pointerDown(shell, { button: 0, pointerId: 1, clientX: 220 })
    expect(card.dataset.dragging).toBe('true')
    expect(screen.getByText('极高')).toBeTruthy()

    // 模拟后台目录静默刷新产生的新 choices 数组引用（档位列表未变）
    view.rerender(
      <ReasoningEffortSlider
        choices={CHOICES.map(item => ({ ...item }))}
        selectedId="low"
        onChange={onChange}
      />,
    )
    expect(card.dataset.dragging).toBe('true')
    expect(screen.getByText('极高')).toBeTruthy()

    fireEvent.pointerUp(shell, { pointerId: 1, clientX: 220 })
    expect(onChange).toHaveBeenCalledWith(CHOICES[3])
  })

  it('pointercancel 中断拖拽时取消预览且不误提交新档位', () => {
    const onChange = vi.fn()
    const { container } = render(
      <ReasoningEffortSlider choices={CHOICES} selectedId="low" onChange={onChange} />,
    )
    const card = container.querySelector<HTMLElement>('[data-reasoning-slider="true"]')!
    const shell = container.querySelector<HTMLCanvasElement>('canvas[data-effort-fx="true"]')!
      .parentElement as HTMLElement
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 228,
      bottom: 28,
      width: 228,
      height: 28,
      toJSON: () => ({}),
    })

    fireEvent.pointerDown(shell, { button: 0, pointerId: 1, clientX: 220 })
    expect(card.dataset.dragging).toBe('true')
    expect(screen.getByText('极高')).toBeTruthy()

    fireEvent.pointerCancel(shell, { pointerId: 1 })
    expect(card.dataset.dragging).toBeUndefined()
    expect(screen.getByText('低')).toBeTruthy()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('识别 data-color-scheme="light" 浅色主题色板，并在空档位挂载后更新为非空时正常初始化画布', () => {
    const onChange = vi.fn()
    document.documentElement.dataset.colorScheme = 'light'
    try {
      const view = render(
        <ReasoningEffortSlider choices={[]} selectedId="max" onChange={onChange} />,
      )
      expect(view.container.querySelector('[data-reasoning-slider="true"]')).toBeNull()

      view.rerender(
        <ReasoningEffortSlider choices={CHOICES} selectedId="max" onChange={onChange} />,
      )
      const card = view.container.querySelector<HTMLElement>('[data-reasoning-slider="true"]')!
      expect(card).not.toBeNull()
      expect(card.style.getPropertyValue('--effort-accent')).toBe(
        sampleEffortPalette(1, true).accent,
      )
    } finally {
      delete document.documentElement.dataset.colorScheme
    }
  })
})
