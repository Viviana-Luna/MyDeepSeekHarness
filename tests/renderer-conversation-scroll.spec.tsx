/**
 * 对话滚动控制 Hook `useConversationScroll` 单元测试（运行在 Vitest jsdom 环境）：
 * 校验首屏贴底、跨会话阅读位置记忆、吸底跟随与滞回阈值、前插历史节点/高度锚点补偿，
 * 以及滚动热路径延迟采集 DOM 阅读锚点以规避布局抖动。
 */
// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useCallback, type RefCallback } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  useConversationScroll,
  type ConversationScrollPosition,
} from '../src/renderer/src/features/conversation/useConversationScroll.ts'

interface ViewportMetrics {
  scrollHeight: number
  clientHeight: number
  anchorTop: number
}

interface HarnessProps {
  readonly sessionKey: string
  readonly headVersion: number
  readonly tailVersion: number
  readonly metrics: ViewportMetrics
  readonly positions?: Map<string, ConversationScrollPosition>
}

function makeRect(top: number): DOMRect {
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

function ConversationScrollHarness({
  sessionKey,
  headVersion,
  tailVersion,
  metrics,
  positions,
}: HarnessProps) {
  const scroll = useConversationScroll({
    sessionKey,
    headVersion,
    tailVersion,
    bottomThreshold: 24,
    ...(positions === undefined ? {} : { positions }),
  })

  const bindScrollport = useCallback<RefCallback<HTMLElement>>(
    node => {
      if (node !== null) {
        Object.defineProperties(node, {
          scrollHeight: { configurable: true, get: () => metrics.scrollHeight },
          clientHeight: { configurable: true, get: () => metrics.clientHeight },
        })
        node.getBoundingClientRect = () => makeRect(0)
      }
      scroll.scrollRef.current = node
    },
    [metrics, scroll.scrollRef],
  )

  const bindAnchor = useCallback<RefCallback<HTMLDivElement>>(
    node => {
      if (node !== null) {
        node.getBoundingClientRect = () => makeRect(metrics.anchorTop)
      }
    },
    [metrics],
  )

  return (
    <div>
      <section
        ref={bindScrollport}
        aria-label="会话滚动区"
        data-at-bottom={String(scroll.isAtBottom)}
        data-has-unread={String(scroll.hasUnread)}
        data-show-latest={String(scroll.showLatestButton)}
        onScroll={scroll.onScroll}
      >
        <div ref={bindAnchor} data-testid="阅读锚点" />
      </section>
      <button type="button" onClick={scroll.scrollToBottom}>
        回到最新
      </button>
      <button
        type="button"
        onClick={() => scroll.capturePrependAnchor(screen.getByTestId('阅读锚点'))}
      >
        记录节点锚点
      </button>
      <button type="button" onClick={() => scroll.capturePrependAnchor()}>
        记录高度锚点
      </button>
      <button type="button" onClick={scroll.cancelPrependAnchor}>
        取消锚点
      </button>
    </div>
  )
}

function getScrollport(): HTMLElement {
  return screen.getByRole('region', { name: '会话滚动区' })
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useConversationScroll 滚动与锚点行为', () => {
  it('首次进入滚动至最新位置，切换会话后切回恢复原阅读偏移', () => {
    const positions = new Map<string, ConversationScrollPosition>()
    const metrics: ViewportMetrics = { scrollHeight: 1_000, clientHeight: 300, anchorTop: 100 }
    const view = render(
      <ConversationScrollHarness
        sessionKey="会话甲"
        headVersion={1}
        tailVersion={10}
        metrics={metrics}
        positions={positions}
      />,
    )
    const scrollport = getScrollport()

    expect(scrollport.scrollTop).toBe(700)
    expect(scrollport.dataset.atBottom).toBe('true')
    expect(scrollport.dataset.hasUnread).toBe('false')

    scrollport.scrollTop = 120
    fireEvent.scroll(scrollport)
    view.rerender(
      <ConversationScrollHarness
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
      <ConversationScrollHarness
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
      <ConversationScrollHarness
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

  it('吸底时随尾部增长自动跟随，离底阅读时冻结视口并点亮未读，点击按钮直达底部', () => {
    const metrics: ViewportMetrics = { scrollHeight: 1_000, clientHeight: 300, anchorTop: 100 }
    const view = render(
      <ConversationScrollHarness
        sessionKey="会话甲"
        headVersion={1}
        tailVersion={10}
        metrics={metrics}
      />,
    )
    const scrollport = getScrollport()

    metrics.scrollHeight = 1_180
    view.rerender(
      <ConversationScrollHarness
        sessionKey="会话甲"
        headVersion={1}
        tailVersion={11}
        metrics={metrics}
      />,
    )
    expect(scrollport.scrollTop).toBe(880)
    expect(scrollport.dataset.hasUnread).toBe('false')

    scrollport.scrollTop = 240
    fireEvent.scroll(scrollport)
    metrics.scrollHeight = 1_360
    view.rerender(
      <ConversationScrollHarness
        sessionKey="会话甲"
        headVersion={1}
        tailVersion={12}
        metrics={metrics}
      />,
    )
    expect(scrollport.scrollTop).toBe(240)
    expect(scrollport.dataset.atBottom).toBe('false')
    expect(scrollport.dataset.hasUnread).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: '回到最新' }))
    expect(scrollport.scrollTop).toBe(1_060)
  })

  it('在布局收缩钳位与轻度上滚时抑制回到最新按钮，跨过滞回阈值后展示且回底收起', () => {
    const metrics: ViewportMetrics = { scrollHeight: 1_500, clientHeight: 400, anchorTop: 100 }
    render(
      <ConversationScrollHarness
        sessionKey="会话丙"
        headVersion={1}
        tailVersion={1}
        metrics={metrics}
      />,
    )
    const scrollport = getScrollport()

    expect(scrollport.scrollTop).toBe(1_100)
    expect(scrollport.dataset.atBottom).toBe('true')
    expect(scrollport.dataset.showLatest).toBe('false')

    metrics.scrollHeight = 1_350
    scrollport.scrollTop = 950
    fireEvent.scroll(scrollport)
    expect(scrollport.dataset.atBottom).toBe('true')
    expect(scrollport.dataset.showLatest).toBe('false')

    scrollport.scrollTop = 870
    fireEvent.scroll(scrollport)
    expect(scrollport.dataset.atBottom).toBe('false')
    expect(scrollport.dataset.showLatest).toBe('false')

    scrollport.scrollTop = 730
    fireEvent.scroll(scrollport)
    expect(scrollport.dataset.showLatest).toBe('true')

    scrollport.scrollTop = 940
    fireEvent.scroll(scrollport)
    expect(scrollport.dataset.atBottom).toBe('true')
    expect(scrollport.dataset.showLatest).toBe('false')
    expect(scrollport.dataset.hasUnread).toBe('false')
  })

  it('前插历史消息优先基于稳定节点偏移补偿 scrollTop，兼容加载期间继续滚动', () => {
    const metrics: ViewportMetrics = { scrollHeight: 1_000, clientHeight: 300, anchorTop: 90 }
    const view = render(
      <ConversationScrollHarness
        sessionKey="会话甲"
        headVersion={10}
        tailVersion={40}
        metrics={metrics}
      />,
    )
    const scrollport = getScrollport()

    scrollport.scrollTop = 200
    fireEvent.scroll(scrollport)
    fireEvent.click(screen.getByRole('button', { name: '记录节点锚点' }))

    // 模拟历史请求在途时用户继续向下滚动，锚点位置应同步刷新。
    scrollport.scrollTop = 250
    metrics.anchorTop = 40
    fireEvent.scroll(scrollport)

    metrics.scrollHeight = 1_340
    metrics.anchorTop = 380
    view.rerender(
      <ConversationScrollHarness
        sessionKey="会话甲"
        headVersion={1}
        tailVersion={40}
        metrics={metrics}
      />,
    )

    expect(scrollport.scrollTop).toBe(590)
    expect(scrollport.dataset.atBottom).toBe('false')
    expect(scrollport.dataset.hasUnread).toBe('false')
  })

  it('缺少节点锚点时回退按总滚动高度增量保持阅读位置', () => {
    const metrics: ViewportMetrics = { scrollHeight: 900, clientHeight: 300, anchorTop: 80 }
    const view = render(
      <ConversationScrollHarness
        sessionKey="会话甲"
        headVersion={10}
        tailVersion={40}
        metrics={metrics}
      />,
    )
    const scrollport = getScrollport()

    scrollport.scrollTop = 160
    fireEvent.scroll(scrollport)
    fireEvent.click(screen.getByRole('button', { name: '记录高度锚点' }))

    metrics.scrollHeight = 1_150
    view.rerender(
      <ConversationScrollHarness
        sessionKey="会话甲"
        headVersion={2}
        tailVersion={40}
        metrics={metrics}
      />,
    )

    expect(scrollport.scrollTop).toBe(410)
    expect(scrollport.dataset.atBottom).toBe('false')
  })

  it('滚动热路径零同步 DOM 查询，静止防抖窗口后再采集阅读锚点', () => {
    vi.useFakeTimers()
    const positions = new Map<string, ConversationScrollPosition>()
    const metrics: ViewportMetrics = { scrollHeight: 1_200, clientHeight: 300, anchorTop: 100 }
    render(
      <ConversationScrollHarness
        sessionKey="会话丁"
        headVersion={1}
        tailVersion={10}
        metrics={metrics}
        positions={positions}
      />,
    )
    const scrollport = getScrollport()
    const seqNode = document.createElement('div')
    seqNode.dataset.conversationSeq = '42'
    seqNode.getBoundingClientRect = vi.fn(() => makeRect(88))
    scrollport.appendChild(seqNode)

    const queryAllSpy = vi.spyOn(scrollport, 'querySelectorAll')

    scrollport.scrollTop = 300
    fireEvent.scroll(scrollport)
    scrollport.scrollTop = 260
    fireEvent.scroll(scrollport)

    expect(queryAllSpy).not.toHaveBeenCalled()
    expect(positions.get('会话丁')).toMatchObject({
      scrollTop: 260,
      atBottom: false,
      anchorSeq: undefined,
    })

    act(() => {
      vi.advanceTimersByTime(200)
    })

    expect(queryAllSpy).toHaveBeenCalledWith('[data-conversation-seq]')
    expect(positions.get('会话丁')).toMatchObject({
      scrollTop: 260,
      atBottom: false,
      anchorSeq: '42',
    })
  })
})
