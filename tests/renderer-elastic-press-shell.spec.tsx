/**
 * ElasticPress 外壳组件与 IconButton 交互单元测试（运行在 Vitest jsdom 环境）：
 * 校验零多余 DOM 包裹、拖动触发指针捕获、大幅/越界拖动抑制误触、Escape/blur 中断复原、
 * 轻点脉冲与镜像滑块联动及 hoverSwell 预抬升。
 */
// @vitest-environment jsdom

import { cleanup, fireEvent, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { ElasticPress } from '../src/renderer/src/shared/ui/ElasticPress.tsx'
import { IconButton } from '../src/renderer/src/shared/ui/IconButton.tsx'
import {
  dispatchVirtualPointer,
  nextAnimationFrame,
  stubElasticDomEnvironment,
  waitForFrameCondition,
  waitUntilPressSettled,
} from './helpers/elastic-press-fixture.ts'

let domStub!: ReturnType<typeof stubElasticDomEnvironment>

beforeAll(() => {
  domStub = stubElasticDomEnvironment({ defaultWidth: 34, defaultHeight: 34 })
})

afterEach(() => {
  cleanup()
  domStub.clearCaptureLog()
})

function extractScaleX(transform: string): number | null {
  const matched = /scale\(([^,]+),/u.exec(transform)
  return matched ? Number(matched[1]) : null
}

function MirroredTabHost({ onClick }: { readonly onClick?: () => void }) {
  const indicatorRef = useRef<HTMLSpanElement>(null)
  return (
    <div>
      <span ref={indicatorRef} className="view-tabs__indicator" />
      <ElasticPress mirrorRef={indicatorRef}>
        <button type="button" onClick={onClick}>
          对话
        </button>
      </ElasticPress>
    </div>
  )
}

function SwitchableMirrorHost({
  activeIndex,
  tick,
  firstRef,
}: {
  readonly activeIndex: number
  readonly tick: number
  readonly firstRef: (node: HTMLButtonElement | null) => void
}) {
  const indicatorRef = useRef<HTMLSpanElement>(null)
  return (
    <div data-tick={tick}>
      <span ref={indicatorRef} className="view-tabs__indicator" />
      {[0, 1].map(idx => (
        <ElasticPress
          key={idx}
          hoverSwell
          ref={idx === 0 ? firstRef : undefined}
          mirrorRef={activeIndex === idx ? indicatorRef : undefined}
        >
          <button type="button" data-index={idx}>
            项 {idx}
          </button>
        </ElasticPress>
      ))}
    </div>
  )
}

describe('ElasticPress 外壳与 IconButton 交互契约', () => {
  it('直接克隆单个子元素而不包一层 span，按压形变后松手清空样式', async () => {
    const { container } = render(
      <ElasticPress>
        <button type="button" className="send-button">
          发送
        </button>
      </ElasticPress>,
    )
    expect(container.querySelector('span')).toBeNull()
    const button = container.querySelector<HTMLButtonElement>('button.send-button')!

    dispatchVirtualPointer(button, 'pointerdown', { pointerId: 1, clientX: 16, clientY: 16 })
    await nextAnimationFrame()
    expect(button.dataset.press).toBe('active')
    expect(button.style.transform).toMatch(/scale/u)

    dispatchVirtualPointer(window, 'pointerup', { pointerId: 1, clientX: 16, clientY: 16 })
    await waitUntilPressSettled(button)
    expect(button.dataset.press).toBeUndefined()
    expect(button.style.transform).toBe('')
  })

  it('仅在拖动超过阈值后捕获指针，轻度位移在控件内松手仍照常触发点击', () => {
    const onClick = vi.fn()
    const { container } = render(
      <ElasticPress>
        <button type="button" onClick={onClick}>
          发送
        </button>
      </ElasticPress>,
    )
    const button = container.querySelector<HTMLButtonElement>('button')!

    dispatchVirtualPointer(button, 'pointerdown', { pointerId: 1, clientX: 16, clientY: 16 })
    expect(domStub.readCaptureLog()).toHaveLength(0)

    dispatchVirtualPointer(window, 'pointermove', { pointerId: 1, clientX: 25, clientY: 18 })
    expect(domStub.readCaptureLog()).toEqual([{ element: button, pointerId: 1 }])

    dispatchVirtualPointer(window, 'pointerup', { pointerId: 1, clientX: 25, clientY: 18 })
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('大幅拖动或越界松手屏蔽当次点击，且抑制标记在短暂延时后失效不误伤后续点击', async () => {
    const onClick = vi.fn()
    const { container } = render(
      <ElasticPress>
        <button type="button" onClick={onClick}>
          发送
        </button>
      </ElasticPress>,
    )
    const button = container.querySelector<HTMLButtonElement>('button')!

    dispatchVirtualPointer(button, 'pointerdown', { pointerId: 1, clientX: 16, clientY: 16 })
    dispatchVirtualPointer(window, 'pointermove', { pointerId: 1, clientX: 44, clientY: 16 })
    dispatchVirtualPointer(window, 'pointerup', { pointerId: 1, clientX: 44, clientY: 16 })
    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()

    dispatchVirtualPointer(button, 'pointerdown', { pointerId: 2, clientX: 16, clientY: 16 })
    dispatchVirtualPointer(window, 'pointerup', { pointerId: 2, clientX: 60, clientY: 16 })
    await new Promise(resolve => window.setTimeout(resolve, 10))
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('Escape 与窗口 blur 立即终止拖动并回弹复位，不误吞后续正常点击', async () => {
    const onClick = vi.fn()
    const { container } = render(
      <ElasticPress>
        <button type="button" onClick={onClick}>
          工具
        </button>
      </ElasticPress>,
    )
    const button = container.querySelector<HTMLButtonElement>('button')!

    dispatchVirtualPointer(button, 'pointerdown', { pointerId: 3, clientX: 16, clientY: 16 })
    dispatchVirtualPointer(window, 'pointermove', { pointerId: 3, clientX: 36, clientY: 16 })
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitUntilPressSettled(button)
    expect(button.dataset.press).toBeUndefined()
    expect(button.style.transform).toBe('')

    dispatchVirtualPointer(button, 'pointerdown', { pointerId: 4, clientX: 16, clientY: 16 })
    dispatchVirtualPointer(window, 'pointermove', { pointerId: 4, clientX: 30, clientY: 16 })
    fireEvent(window, new Event('blur'))
    await waitUntilPressSettled(button)
    expect(button.style.transform).toBe('')

    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('镜像滑块同步应用与清除形变，IconButton 快速轻点可冲顶回弹并照常回调', async () => {
    const onClick = vi.fn()
    const { container } = render(
      <>
        <MirroredTabHost />
        <IconButton label="更多" onClick={onClick}>
          <span>+</span>
        </IconButton>
      </>,
    )
    const indicator = container.querySelector<HTMLSpanElement>('.view-tabs__indicator')!
    const tabButton = container.querySelectorAll<HTMLButtonElement>('button')[0]!
    const iconButton = container.querySelector<HTMLButtonElement>('button.icon-button')!

    dispatchVirtualPointer(tabButton, 'pointerdown', { pointerId: 5, clientX: 16, clientY: 16 })
    await nextAnimationFrame()
    expect(indicator.style.transform).toBe(tabButton.style.transform)
    dispatchVirtualPointer(window, 'pointerup', { pointerId: 5, clientX: 16, clientY: 16 })
    await waitUntilPressSettled(tabButton)
    expect(indicator.style.transform).toBe('')

    dispatchVirtualPointer(iconButton, 'pointerdown', { pointerId: 6, clientX: 16, clientY: 16 })
    dispatchVirtualPointer(window, 'pointerup', { pointerId: 6, clientX: 16, clientY: 16 })
    fireEvent.click(iconButton)
    expect(onClick).toHaveBeenCalledTimes(1)

    let peakScale = 1
    await waitForFrameCondition(() => {
      const currentScale = extractScaleX(iconButton.style.transform)
      if (currentScale !== null) peakScale = Math.max(peakScale, currentScale)
      return iconButton.dataset.press === undefined && iconButton.style.transform === ''
    }, 150)
    expect(peakScale).toBeGreaterThan(1.2)
    expect(iconButton.style.transform).toBe('')
  })

  it('仅显式声明 hoverSwell 且鼠标悬停时触发预抬升，按压松手落回悬停态，移出后归零', async () => {
    const { container } = render(
      <div>
        <ElasticPress>
          <button type="button" className="compact-tool">
            紧凑工具
          </button>
        </ElasticPress>
        <ElasticPress hoverSwell>
          <button type="button" className="send-button">
            发送
          </button>
        </ElasticPress>
      </div>,
    )
    const compactBtn = container.querySelector<HTMLButtonElement>('button.compact-tool')!
    const swellBtn = container.querySelector<HTMLButtonElement>('button.send-button')!

    dispatchVirtualPointer(compactBtn, 'pointerover', { pointerId: 6, pointerType: 'mouse' })
    await nextAnimationFrame()
    expect(compactBtn.dataset.press).toBeUndefined()
    expect(compactBtn.style.transform).toBe('')

    dispatchVirtualPointer(swellBtn, 'pointerover', { pointerId: 7, pointerType: 'touch' })
    await nextAnimationFrame()
    expect(swellBtn.dataset.press).toBeUndefined()
    expect(swellBtn.style.transform).toBe('')

    dispatchVirtualPointer(swellBtn, 'pointerover', { pointerId: 8, pointerType: 'mouse' })
    const reachedHover = await waitForFrameCondition(() => {
      const scale = extractScaleX(swellBtn.style.transform)
      return scale !== null && scale > 1.08
    })
    expect(reachedHover).toBe(true)
    expect(swellBtn.dataset.press).toBe('hover')

    dispatchVirtualPointer(swellBtn, 'pointerdown', { pointerId: 8, clientX: 16, clientY: 16 })
    await nextAnimationFrame()
    expect(swellBtn.dataset.press).toBe('active')
    dispatchVirtualPointer(window, 'pointerup', { pointerId: 8, clientX: 16, clientY: 16 })

    const returnedToHover = await waitForFrameCondition(() => {
      const scale = extractScaleX(swellBtn.style.transform)
      return (
        swellBtn.dataset.press === 'hover' &&
        scale !== null &&
        Math.abs(scale - 1.1) < 0.01 &&
        /scale\(1\.1/u.test(swellBtn.style.transform)
      )
    }, 200)
    expect(returnedToHover).toBe(true)
    expect(swellBtn.style.transform).toMatch(/scale\(1\.1/u)

    dispatchVirtualPointer(swellBtn, 'pointerout', { pointerId: 8, relatedTarget: document.body })
    await waitUntilPressSettled(swellBtn)
    expect(swellBtn.dataset.press).toBeUndefined()
    expect(swellBtn.style.transform).toBe('')
  })

  it('mirrorRef 切换目标项时立即解绑旧项且稳定重渲染不重复回调外层 ref', async () => {
    const outerRefSpy = vi.fn()
    const view = render(<SwitchableMirrorHost activeIndex={1} tick={0} firstRef={outerRefSpy} />)
    const indicator = view.container.querySelector<HTMLSpanElement>('.view-tabs__indicator')!
    const first = view.container.querySelector<HTMLButtonElement>('button[data-index="0"]')!
    const second = view.container.querySelector<HTMLButtonElement>('button[data-index="1"]')!
    const callsAfterMount = outerRefSpy.mock.calls.length

    view.rerender(<SwitchableMirrorHost activeIndex={1} tick={1} firstRef={outerRefSpy} />)
    expect(outerRefSpy).toHaveBeenCalledTimes(callsAfterMount)

    dispatchVirtualPointer(second, 'pointerover', { pointerId: 12, pointerType: 'mouse' })
    await nextAnimationFrame()
    expect(indicator.style.transform).toMatch(/scale/u)

    dispatchVirtualPointer(second, 'pointerout', { pointerId: 12, relatedTarget: document.body })
    view.rerender(<SwitchableMirrorHost activeIndex={0} tick={2} firstRef={outerRefSpy} />)
    expect(indicator.style.transform).toBe('')

    dispatchVirtualPointer(first, 'pointerover', { pointerId: 12, pointerType: 'mouse' })
    await nextAnimationFrame()
    expect(indicator.style.transform).toMatch(/scale/u)
    await waitUntilPressSettled(second)
    expect(indicator.style.transform).toMatch(/scale/u)
  })
})
