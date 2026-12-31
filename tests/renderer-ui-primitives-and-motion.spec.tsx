// @vitest-environment jsdom

/**
 * 验证本轮新增的公共 UI 原语与对话动效引擎：
 * - `ReasoningEffortSlider` 的拖拽预览、松手提交、键盘微调与空档位隐藏；
 * - `allocateStackedMeterWidths` 的最小像素保底与余量借调；
 * - `RailSection` 的折叠摘要与可访问切换；
 * - `DeltaFadeLedger` / `StreamingSpeedTracker` / `stabilizeStreamingMarkdown` 的合成层淡入、
 *   高速降级、落定瘦身与卸载取消；
 * - `MessageMarkdown` 与 `CrossfadeText` 的真实渲染、代码免拆与退出清理。
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CrossfadeText } from '../src/renderer/src/features/conversation/CrossfadeText.tsx'
import {
  DeltaFadeLedger,
  StreamingSpeedTracker,
  resetDeltaFadeGlobalState,
} from '../src/renderer/src/features/conversation/delta-fade.ts'
import { stabilizeStreamingMarkdown } from '../src/renderer/src/features/conversation/markdown-pacer.ts'
import { MessageMarkdown } from '../src/renderer/src/features/conversation/MessageMarkdown.tsx'
import { RailSection } from '../src/renderer/src/shared/ui/RailSection.tsx'
import {
  ReasoningEffortSlider,
  resolveEffortChoiceIndex,
} from '../src/renderer/src/shared/ui/ReasoningEffortSlider.tsx'
import { allocateStackedMeterWidths } from '../src/renderer/src/shared/ui/stacked-meter.ts'
import { StackedMeter } from '../src/renderer/src/shared/ui/StackedMeter.tsx'

beforeEach(() => {
  resetDeltaFadeGlobalState()
})

afterEach(() => {
  cleanup()
  resetDeltaFadeGlobalState()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('星云推理等级滑块（ReasoningEffortSlider）', () => {
  const choices = [
    { id: 'low', label: '低', description: '快速响应' },
    { id: 'medium', label: '中', description: '平衡推理与速度' },
    { id: 'high', label: '高', description: '深度思考' },
  ] as const

  it('拖拽期间仅更新本地预览，松手后再提交一次变更；键盘与直接改变立即提交', () => {
    const onChange = vi.fn()
    render(<ReasoningEffortSlider choices={choices} selectedId="medium" onChange={onChange} />)

    const slider = screen.getByRole<HTMLInputElement>('slider', { name: '推理等级' })
    expect(slider.value).toBe('1')
    expect(screen.getByText('中')).toBeTruthy()

    // 指针拖拽过程中只更新展示值，不连续触发多次切换请求
    fireEvent.pointerDown(slider)
    fireEvent.change(slider, { target: { value: '2' } })
    expect(screen.getByText('高')).toBeTruthy()
    expect(onChange).not.toHaveBeenCalled()

    // 指针在窗口任意位置松开后才提交最终档位
    fireEvent.pointerUp(window)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(choices[2])

    // 非指针拖拽（如方向键或程序化触发）直接提交
    fireEvent.change(slider, { target: { value: '0' } })
    expect(onChange).toHaveBeenCalledTimes(2)
    expect(onChange).toHaveBeenLastCalledWith(choices[0])
  })

  it('空选项时不渲染，单选项时禁用滑块并正确解析回退索引', () => {
    expect(resolveEffortChoiceIndex([], 'low')).toBe(-1)
    expect(resolveEffortChoiceIndex(choices, 'unknown')).toBe(0)

    const empty = render(
      <ReasoningEffortSlider choices={[]} selectedId={undefined} onChange={() => {}} />,
    )
    expect(empty.container.firstChild).toBeNull()
    empty.unmount()

    render(
      <ReasoningEffortSlider
        choices={[{ id: 'only', label: '标准' }]}
        selectedId="only"
        onChange={() => {}}
      />,
    )
    expect(screen.getByRole<HTMLInputElement>('slider', { name: '推理等级' }).disabled).toBe(true)
  })
})

describe('多色分段条像素预算分配器与轻折叠分区', () => {
  it('为极小非零分段保留最小可见宽度，从较宽分段按比例借调且总宽不溢出', () => {
    const allocated = allocateStackedMeterWidths(
      [
        { id: 'tools', label: '工具定义', value: 80_000 },
        { id: 'system', label: '系统提示词', value: 19_800 },
        { id: 'messages', label: '对话消息', value: 200 },
      ],
      { capacity: 200_000, totalWidthPx: 200, minSegmentPx: 4, seamPx: 1 },
    )
    expect(allocated).toHaveLength(3)
    const tiny = allocated.find(entry => entry.segment.id === 'messages')
    expect(tiny?.widthPx).toBeGreaterThanOrEqual(4)
    const totalPixels = allocated.reduce((sum, entry) => sum + entry.widthPx, 0) + 2
    expect(totalPixels).toBeLessThanOrEqual(100.5)
  })

  it('StackedMeter 开启 showReadout 时始终保留固定高度读数槽，悬停切换不触发布局跳动', () => {
    const view = render(
      <StackedMeter
        segments={[{ id: 'used', kind: 'used', label: '已用上下文', value: 47_000, detail: '47K' }]}
        capacity={1_000_000}
        activeId={null}
        showReadout
      />,
    )
    const status = screen.getByRole('status')
    expect(status.dataset.empty).toBe('true')

    view.rerender(
      <StackedMeter
        segments={[{ id: 'used', kind: 'used', label: '已用上下文', value: 47_000, detail: '47K' }]}
        capacity={1_000_000}
        activeId="used"
        showReadout
      />,
    )
    expect(screen.getByRole('status')).toBe(status)
    expect(status.dataset.empty).toBeUndefined()
    expect(status.textContent).toContain('已用上下文')
    expect(status.textContent).toContain('47K')
  })

  it('RailSection 收起后展示单行摘要，再次点击展开正文', () => {
    render(
      <RailSection id="context" title="上下文" summary="21% · 85K / 400K" defaultOpen>
        <p>明细正文</p>
      </RailSection>,
    )
    expect(screen.getByText('明细正文')).toBeTruthy()
    expect(screen.queryByText('21% · 85K / 400K')).toBeNull()

    const toggle = screen.getByRole('button', { name: /上下文/u })
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('明细正文')).toBeNull()
    expect(screen.getByText('21% · 85K / 400K')).toBeTruthy()
  })
})

describe('流式 delta-fade 引擎、尾部语法防抖与交叉淡换', () => {
  it('尾部语法防抖仅在流式时暂扣未闭合孤立标记，不影响代码块与已完结正文', () => {
    expect(stabilizeStreamingMarkdown('正在分析 **', true)).toBe('正在分析 ')
    expect(stabilizeStreamingMarkdown('查看 [说明](https://examp', true)).toBe('查看 说明')
    expect(stabilizeStreamingMarkdown('```ts\nconst x = 1 **', true)).toBe('```ts\nconst x = 1 **')
    expect(stabilizeStreamingMarkdown('完整 **加粗**', true)).toBe('完整 **加粗**')
    expect(stabilizeStreamingMarkdown('正在分析 **', false)).toBe('正在分析 **')
  })

  it('高速输出触发速率自降级，账本落定后不再包裹临时 span', () => {
    const tracker = new StreamingSpeedTracker(0, 0)
    tracker.read(10, 100)
    expect(tracker.isFast).toBe(false)
    tracker.read(1_200, 220)
    expect(tracker.isFast).toBe(true)
    expect(tracker.shouldSkipFade(250)).toBe(true)

    const ledger = new DeltaFadeLedger()
    ledger.sync('你好', false, 1_000)
    const first = ledger.sliceText('p:0', '你好', 1_000)
    expect(first).toHaveLength(1)
    expect(ledger.isSettled(first[0]!.entry)).toBe(false)

    ledger.sync('你好世界', false, 1_150)
    const second = ledger.sliceText('p:0', '你好世界', 1_150)
    expect(second).toHaveLength(2)
    expect(second[1]!.text).toBe('世界')

    expect(ledger.advanceHorizon(2_000)).toBe(true)
    expect(ledger.isSettled(second[1]!.entry)).toBe(true)
  })

  it('MessageMarkdown 流式阶段对新增正文启动 WAAPI 淡入、跳过行内代码并在结束后撤除 span', () => {
    const cancel = vi.fn()
    const animate = vi.fn(() => ({
      playState: 'running',
      cancel,
      effect: null,
    }))
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: animate,
    })
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))

    try {
      const view = render(<MessageMarkdown text="正文 `code` 片段" streaming showCursor />)
      const fadeSpans = view.container.querySelectorAll('[data-delta-fade="true"]')
      expect(fadeSpans.length).toBeGreaterThan(0)
      expect(animate).toHaveBeenCalled()
      // 行内代码节点内部不应被拆分包裹 delta-fade span
      expect(view.container.querySelector('code [data-delta-fade="true"]')).toBeNull()

      view.rerender(<MessageMarkdown text="正文 `code` 片段完成" streaming={false} />)
      expect(view.container.querySelectorAll('[data-delta-fade="true"]')).toHaveLength(0)
      expect(cancel).toHaveBeenCalled()
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, 'animate')
    }
  })

  it('CrossfadeText 将外层进退场动画与内层文案样式解耦，复用旧节点退场并在计时后清理', () => {
    vi.useFakeTimers()
    const view = render(
      <CrossfadeText text="正在思考" className="custom-shimmer" dataLoadingQuip />,
    )
    expect(view.container.textContent).toBe('正在思考')
    const initialLayer = view.container.querySelector('[data-crossfade-phase="idle"]')
    const initialText = view.container.querySelector('[data-loading-quip="true"]')
    expect(initialLayer).not.toBeNull()
    expect(initialText?.classList.contains('custom-shimmer')).toBe(true)
    // 调用方 className 只能落在内层文字节点，避免覆盖外层进退场 animation。
    expect(initialLayer?.classList.contains('custom-shimmer')).toBe(false)

    view.rerender(<CrossfadeText text="正在检索代码" className="custom-shimmer" dataLoadingQuip />)
    const exitingLayer = view.container.querySelector('[data-crossfade-phase="exiting"]')
    const enteringLayer = view.container.querySelector('[data-crossfade-phase="entering"]')
    expect(exitingLayer).toBe(initialLayer)
    expect(exitingLayer?.textContent).toBe('正在思考')
    expect(enteringLayer?.textContent).toBe('正在检索代码')
    expect(enteringLayer?.classList.contains('custom-shimmer')).toBe(false)
    expect(view.container.querySelectorAll('[data-loading-quip="true"]')).toHaveLength(1)

    act(() => {
      vi.advanceTimersByTime(220)
    })
    expect(view.container.querySelector('[data-crossfade-phase="exiting"]')).toBeNull()
    expect(view.container.querySelector('[data-crossfade-phase="entering"]')).toBe(enteringLayer)
    expect(view.container.textContent).toBe('正在检索代码')
  })

  it('CrossfadeText 在减少动态模式下直接替换文案，不生成重叠退场层', () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
    const view = render(<CrossfadeText text="旧提示" dataLoadingQuip />)
    view.rerender(<CrossfadeText text="新提示" dataLoadingQuip />)
    expect(view.container.querySelector('[data-crossfade-phase="exiting"]')).toBeNull()
    expect(view.container.textContent).toBe('新提示')
  })

  it('CrossfadeText 在宽度变化时平滑过渡容器宽度并在完成与卸载时清理状态', () => {
    vi.useFakeTimers()
    let currentWidth = 120
    const cancel = vi.fn()
    let finishListeners: Array<() => void> = []
    const animate = vi.fn(() => {
      finishListeners = []
      return {
        cancel,
        addEventListener: (event: string, listener: () => void) => {
          if (event === 'finish') finishListeners.push(listener)
        },
      }
    })
    const originalRect = HTMLElement.prototype.getBoundingClientRect
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      value: animate,
    })
    Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: currentWidth }) as DOMRect,
    })

    try {
      const view = render(<CrossfadeText text="短提示" dataLoadingQuip />)
      const stack = view.container.firstElementChild as HTMLElement
      currentWidth = 260
      view.rerender(<CrossfadeText text="这是一条明显更长的加载提示文案" dataLoadingQuip />)
      // 切换前后测量宽度一致（均为 260px）时，跳过无意义的容器宽度动画。
      expect(animate).not.toHaveBeenCalled()

      Object.defineProperty(stack, 'getBoundingClientRect', {
        configurable: true,
        value: vi
          .fn()
          .mockReturnValueOnce({ width: 120 } as DOMRect)
          .mockReturnValueOnce({ width: 260 } as DOMRect),
      })
      view.rerender(<CrossfadeText text="第三条不同长度的提示" dataLoadingQuip />)
      expect(animate).toHaveBeenCalledTimes(1)
      expect(animate).toHaveBeenCalledWith(
        [{ width: '120px' }, { width: '260px' }],
        expect.objectContaining({ fill: 'backwards' }),
      )
      expect(stack.dataset.resizing).toBe('true')

      act(() => {
        for (const listener of finishListeners) listener()
      })
      expect(stack.dataset.resizing).toBeUndefined()

      Object.defineProperty(stack, 'getBoundingClientRect', {
        configurable: true,
        value: vi
          .fn()
          .mockReturnValueOnce({ width: 260 } as DOMRect)
          .mockReturnValueOnce({ width: 140 } as DOMRect),
      })
      view.rerender(<CrossfadeText text="再次变短" dataLoadingQuip />)
      view.unmount()
      expect(cancel).toHaveBeenCalled()
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, 'animate')
      Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
        configurable: true,
        value: originalRect,
      })
    }
  })
})
