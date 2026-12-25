// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useCallback, type RefCallback } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  useConversationScroll,
  type ConversationScrollPosition,
} from '../src/renderer/src/features/conversation/useConversationScroll.ts'

interface ScrollMetrics {
  scrollHeight: number
  clientHeight: number
  anchorTop: number
}

interface ScrollHarnessProps {
  readonly sessionKey: string
  readonly headVersion: number
  readonly tailVersion: number
  readonly metrics: ScrollMetrics
  readonly positions?: Map<string, ConversationScrollPosition>
}

function rectangle(top: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    right: 100,
    bottom: top + 20,
    left: 0,
    width: 100,
    height: 20,
    toJSON: () => ({}),
  }
}

function ScrollHarness({
  sessionKey,
  headVersion,
  tailVersion,
  metrics,
  positions,
}: ScrollHarnessProps) {
  const controller = useConversationScroll({
    sessionKey,
    headVersion,
    tailVersion,
    bottomThreshold: 24,
    ...(positions === undefined ? {} : { positions }),
  })

  const assignScrollRef = useCallback<RefCallback<HTMLElement>>(
    element => {
      if (element !== null) {
        Object.defineProperties(element, {
          scrollHeight: { configurable: true, get: () => metrics.scrollHeight },
          clientHeight: { configurable: true, get: () => metrics.clientHeight },
        })
        element.getBoundingClientRect = () => rectangle(0)
      }
      controller.scrollRef.current = element
    },
    [controller.scrollRef, metrics],
  )

  const assignAnchorRef = useCallback<RefCallback<HTMLDivElement>>(
    element => {
      if (element !== null) element.getBoundingClientRect = () => rectangle(metrics.anchorTop)
    },
    [metrics],
  )

  return (
    <div>
      <section
        ref={assignScrollRef}
        aria-label="会话滚动区"
        data-at-bottom={String(controller.isAtBottom)}
        data-has-unread={String(controller.hasUnread)}
        data-show-latest={String(controller.showLatestButton)}
        onScroll={controller.onScroll}
      >
        <div ref={assignAnchorRef} data-testid="阅读锚点" />
      </section>
      <button type="button" onClick={controller.scrollToBottom}>
        回到最新
      </button>
      <button
        type="button"
        onClick={() => {
          controller.capturePrependAnchor(screen.getByTestId('阅读锚点'))
        }}
      >
        记录节点锚点
      </button>
      <button
        type="button"
        onClick={() => {
          controller.capturePrependAnchor()
        }}
      >
        记录高度锚点
      </button>
      <button type="button" onClick={controller.cancelPrependAnchor}>
        取消锚点
      </button>
    </div>
  )
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('会话最新消息滚动控制', () => {
  it('首次进入定位最新，切回已打开会话恢复阅读位置', () => {
    const positions = new Map<string, ConversationScrollPosition>()
    const metrics: ScrollMetrics = { scrollHeight: 1_000, clientHeight: 300, anchorTop: 100 }
    const view = render(
      <ScrollHarness
        sessionKey="会话甲"
        headVersion={1}
        tailVersion={10}
        metrics={metrics}
        positions={positions}
      />,
    )
    const scrollport = screen.getByRole('region', { name: '会话滚动区' })

    expect(scrollport.scrollTop).toBe(700)
    expect(scrollport.dataset.atBottom).toBe('true')
    expect(scrollport.dataset.hasUnread).toBe('false')

    scrollport.scrollTop = 120
    fireEvent.scroll(scrollport)
    view.rerender(
      <ScrollHarness
        sessionKey="会话甲"
        headVersion={1}
        tailVersion={11}
        metrics={metrics}
        positions={positions}
      />,
    )
    expect(scrollport.dataset.hasUnread).toBe('true')

    metrics.scrollHeight = 1_400
    view.rerender(
      <ScrollHarness
        sessionKey="会话乙"
        headVersion={20}
        tailVersion={30}
        metrics={metrics}
        positions={positions}
      />,
    )

    expect(scrollport.scrollTop).toBe(1_100)
    expect(scrollport.dataset.atBottom).toBe('true')
    expect(scrollport.dataset.hasUnread).toBe('false')
    view.rerender(
      <ScrollHarness
        sessionKey="会话甲"
        headVersion={1}
        tailVersion={11}
        metrics={metrics}
        positions={positions}
      />,
    )
    expect(scrollport.scrollTop).toBe(120)
    expect(scrollport.dataset.atBottom).toBe('false')
  })

  it('位于底部时跟随尾部变化，离开底部后保持阅读位置并标记未读', () => {
    const metrics: ScrollMetrics = { scrollHeight: 1_000, clientHeight: 300, anchorTop: 100 }
    const view = render(
      <ScrollHarness sessionKey="会话甲" headVersion={1} tailVersion={10} metrics={metrics} />,
    )
    const scrollport = screen.getByRole('region', { name: '会话滚动区' })

    metrics.scrollHeight = 1_180
    view.rerender(
      <ScrollHarness sessionKey="会话甲" headVersion={1} tailVersion={11} metrics={metrics} />,
    )
    expect(scrollport.scrollTop).toBe(880)
    expect(scrollport.dataset.hasUnread).toBe('false')

    scrollport.scrollTop = 240
    fireEvent.scroll(scrollport)
    metrics.scrollHeight = 1_360
    view.rerender(
      <ScrollHarness sessionKey="会话甲" headVersion={1} tailVersion={12} metrics={metrics} />,
    )

    expect(scrollport.scrollTop).toBe(240)
    expect(scrollport.dataset.atBottom).toBe('false')
    expect(scrollport.dataset.hasUnread).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: '回到最新' }))
    expect(scrollport.scrollTop).toBe(1_060)
  })

  it('小幅离底或布局收缩钳位时不误显「回到最新」，跨过滞回阈值后才展示并在回底后收起', () => {
    const metrics: ScrollMetrics = { scrollHeight: 1_500, clientHeight: 400, anchorTop: 100 }
    render(<ScrollHarness sessionKey="会话丙" headVersion={1} tailVersion={1} metrics={metrics} />)
    const scrollport = screen.getByRole('region', { name: '会话滚动区' })

    expect(scrollport.scrollTop).toBe(1_100)
    expect(scrollport.dataset.atBottom).toBe('true')
    expect(scrollport.dataset.showLatest).toBe('false')

    // 布局收缩导致最大滚动量从 1100 降到 950，浏览器把 scrollTop 同步钳位至 950，仍贴底不误判
    metrics.scrollHeight = 1_350
    scrollport.scrollTop = 950
    fireEvent.scroll(scrollport)
    expect(scrollport.dataset.atBottom).toBe('true')
    expect(scrollport.dataset.showLatest).toBe('false')

    // 轻微上滚 80px（< 160px 且无未读）：解除吸底，但不弹出「回到最新」遮挡正文
    scrollport.scrollTop = 870
    fireEvent.scroll(scrollport)
    expect(scrollport.dataset.atBottom).toBe('false')
    expect(scrollport.dataset.showLatest).toBe('false')

    // 继续上滚至离底 220px（>= 160px）：显示「回到最新」
    scrollport.scrollTop = 730
    fireEvent.scroll(scrollport)
    expect(scrollport.dataset.showLatest).toBe('true')

    // 滚回底部缓冲区内（离底 10px）：重新吸底并隐藏按钮
    scrollport.scrollTop = 940
    fireEvent.scroll(scrollport)
    expect(scrollport.dataset.atBottom).toBe('true')
    expect(scrollport.dataset.showLatest).toBe('false')
    expect(scrollport.dataset.atBottom).toBe('true')
    expect(scrollport.dataset.hasUnread).toBe('false')
  })

  it('前插更早历史后优先保持稳定消息节点的可视位置', () => {
    const metrics: ScrollMetrics = { scrollHeight: 1_000, clientHeight: 300, anchorTop: 90 }
    const view = render(
      <ScrollHarness sessionKey="会话甲" headVersion={10} tailVersion={40} metrics={metrics} />,
    )
    const scrollport = screen.getByRole('region', { name: '会话滚动区' })
    scrollport.scrollTop = 200
    fireEvent.scroll(scrollport)
    fireEvent.click(screen.getByRole('button', { name: '记录节点锚点' }))

    // 请求尚未返回时读者仍可继续滚动；锚点应跟随新的阅读位置。
    scrollport.scrollTop = 250
    metrics.anchorTop = 40
    fireEvent.scroll(scrollport)

    metrics.scrollHeight = 1_340
    metrics.anchorTop = 380
    view.rerender(
      <ScrollHarness sessionKey="会话甲" headVersion={1} tailVersion={40} metrics={metrics} />,
    )

    expect(scrollport.scrollTop).toBe(590)
    expect(scrollport.dataset.atBottom).toBe('false')
    expect(scrollport.dataset.hasUnread).toBe('false')
  })

  it('没有稳定消息节点时使用滚动高度差保持前插位置', () => {
    const metrics: ScrollMetrics = { scrollHeight: 900, clientHeight: 300, anchorTop: 80 }
    const view = render(
      <ScrollHarness sessionKey="会话甲" headVersion={10} tailVersion={40} metrics={metrics} />,
    )
    const scrollport = screen.getByRole('region', { name: '会话滚动区' })
    scrollport.scrollTop = 160
    fireEvent.scroll(scrollport)
    fireEvent.click(screen.getByRole('button', { name: '记录高度锚点' }))

    metrics.scrollHeight = 1_150
    view.rerender(
      <ScrollHarness sessionKey="会话甲" headVersion={2} tailVersion={40} metrics={metrics} />,
    )

    expect(scrollport.scrollTop).toBe(410)
    expect(scrollport.dataset.atBottom).toBe('false')
  })

  it('滚动热路径不执行同步 DOM 节点查询，阅读锚点延迟至滚动静止后采集', () => {
    vi.useFakeTimers()
    const positions = new Map<string, ConversationScrollPosition>()
    const metrics: ScrollMetrics = { scrollHeight: 1_200, clientHeight: 300, anchorTop: 100 }
    render(
      <ScrollHarness
        sessionKey="会话丁"
        headVersion={1}
        tailVersion={10}
        metrics={metrics}
        positions={positions}
      />,
    )
    const scrollport = screen.getByRole('region', { name: '会话滚动区' })
    const row = document.createElement('div')
    row.dataset.conversationSeq = '42'
    row.getBoundingClientRect = vi.fn(() => rectangle(88))
    scrollport.appendChild(row)
    const querySpy = vi.spyOn(scrollport, 'querySelectorAll')

    // 连续滚动帧期间只保存标量 scrollTop，绝不同步扫描 [data-conversation-seq] 或读节点矩形。
    scrollport.scrollTop = 300
    fireEvent.scroll(scrollport)
    scrollport.scrollTop = 260
    fireEvent.scroll(scrollport)
    expect(querySpy).not.toHaveBeenCalled()
    expect(positions.get('会话丁')).toMatchObject({
      scrollTop: 260,
      atBottom: false,
      anchorSeq: undefined,
    })

    // 滚动静止超过防抖窗口后，再补充采集精确 DOM 阅读锚点。
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(querySpy).toHaveBeenCalledWith('[data-conversation-seq]')
    expect(positions.get('会话丁')).toMatchObject({
      scrollTop: 260,
      atBottom: false,
      anchorSeq: '42',
    })
  })
})
