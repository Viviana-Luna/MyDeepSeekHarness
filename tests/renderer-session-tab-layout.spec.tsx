// @vitest-environment jsdom
/** 验证 renderer 标签宽度与标题居中；材质替身只隔离绘制，不替代真实视觉验收。 */
import { readFileSync } from 'node:fs'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSessionTabGlass } from '../src/renderer/src/pages/workspace/components/topbar/useSessionTabGlass.ts'
import { useTabCloseLock } from '../src/renderer/src/pages/workspace/components/topbar/useTabCloseLock.ts'

const mocks = vi.hoisted(() => ({
  stripWidth: 1006,
  frameWidth: 1006,
  reducedMotion: true,
  resize: null as (() => void) | null,
  disconnect: vi.fn(),
  destroy: vi.fn(),
  setOptions: vi.fn(),
  setPosition: vi.fn(),
}))
vi.mock('liquid-glass-web-react', () => ({
  LiquidGlassEngine: class {
    private readonly host: {
      container: HTMLElement
      filtered: HTMLElement
      defsHost: HTMLElement
      shadow?: HTMLElement | null
    }
    private options: { width: number; height: number }
    private x = 0.5
    constructor(
      host: {
        container: HTMLElement
        filtered: HTMLElement
        defsHost: HTMLElement
        shadow?: HTMLElement | null
      },
      options: { width: number; height: number },
    ) {
      this.host = host
      this.options = { ...options }
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs')
      const filter = document.createElementNS('http://www.w3.org/2000/svg', 'filter')
      filter.id = 'mock-glass-filter'
      const region = document.createElementNS('http://www.w3.org/2000/svg', 'feImage')
      region.setAttribute('data-lens', '')
      region.setAttribute('x', '0')
      region.setAttribute('y', '0')
      region.setAttribute('width', '0')
      region.setAttribute('height', '0')
      filter.append(region)
      defs.append(filter)
      svg.append(defs)
      host.defsHost.replaceChildren(svg)
      host.filtered.style.filter = 'url(#mock-glass-filter)'
    }
    private syncShadow() {
      const shadow = this.host.shadow
      if (!shadow) return
      const filteredRect = this.host.filtered.getBoundingClientRect()
      const containerRect = this.host.container.getBoundingClientRect()
      if (filteredRect.width <= 0 || filteredRect.height <= 0) return
      const left = this.x * filteredRect.width - this.options.width / 2
      const ox = filteredRect.left - containerRect.left
      shadow.style.transform = `translate(${String(ox + left)}px, 0px)`
      shadow.style.width = `${String(this.options.width)}px`
      shadow.style.height = `${String(this.options.height)}px`
    }
    setOptions(partial: Partial<{ width: number; height: number }>) {
      this.options = { ...this.options, ...partial }
      mocks.setOptions(partial)
      this.syncShadow()
    }
    setPosition(x: number, y: number) {
      this.x = x
      mocks.setPosition(x, y)
      this.syncShadow()
    }
    destroy() {
      this.host.filtered.style.filter = ''
      this.host.defsHost.replaceChildren()
      mocks.destroy()
    }
  },
}))

function TabLayout({ count }: { count: number }) {
  const glass = useSessionTabGlass(true, null, String(count), vi.fn())
  return (
    <div className="session-tabs-frame" data-overflow={glass.overflow || undefined}>
      <div
        className="session-tabs"
        ref={glass.stripRef}
        style={{ paddingLeft: 3, paddingRight: 3 }}
      >
        <div ref={glass.rootRef} data-testid="标签宽度">
          <div ref={glass.materialRef} />
          <div ref={glass.defsRef} />
          <div ref={glass.lensRef} />
          {Array.from({ length: count }, (_, index) => (
            <div data-tab-unit={String(index)} key={index}>
              <div className="session-tab-shell">
                <button className="session-tab" aria-selected="false" type="button">
                  标签 {index + 1}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function GlassSelectionHarness({
  items,
  selectedId,
  renderTabs = true,
}: {
  items: readonly { id: string; label: string }[]
  selectedId: string | null
  renderTabs?: boolean
}) {
  const layout = JSON.stringify([renderTabs, items.map(item => [item.id, item.label])])
  const glass = useSessionTabGlass(true, selectedId, layout, vi.fn())
  return (
    <div className="session-tabs-frame" data-overflow={glass.overflow || undefined}>
      <div
        className="session-tabs"
        ref={glass.stripRef}
        style={{ paddingLeft: 3, paddingRight: 3 }}
      >
        <div
          className="session-tab-glass"
          ref={glass.rootRef}
          data-testid="标签宽度"
          data-no-selection={selectedId === null || undefined}
        >
          <div className="session-tab-material" ref={glass.materialRef} data-testid="标签材质">
            <div className="session-tab-track" />
          </div>
          <div className="session-tab-content">
            <div className="session-tab-items">
              {renderTabs && (
                <div className="session-tab-group" role="group" aria-label="SSH">
                  {items.map(item => {
                    const selected = item.id === selectedId
                    return (
                      <div className="session-tab-unit" data-tab-unit={item.id} key={item.id}>
                        <div className="session-tab-shell" data-selected={selected || undefined}>
                          <button
                            className="session-tab"
                            type="button"
                            role="tab"
                            data-session-tab={item.id}
                            aria-selected={selected}
                          >
                            <span>{item.label}</span>
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
          <div className="session-glass-filter" ref={glass.defsRef} />
          <div className="session-tab-lens tab-glass-lens" ref={glass.lensRef} data-testid="透镜" />
        </div>
      </div>
    </div>
  )
}

function readTabWidth() {
  return Number.parseFloat(
    screen.getByTestId('标签宽度').style.getPropertyValue('--session-tab-width'),
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.stripWidth = 1006
  mocks.frameWidth = 1006
  mocks.reducedMotion = true
  mocks.resize = null
  vi.stubGlobal('matchMedia', () => ({
    matches: mocks.reducedMotion,
    addEventListener() {},
    removeEventListener() {},
  }))
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn(() => 1),
  )
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        mocks.resize = callback
      }
      observe() {}
      disconnect() {
        mocks.disconnect()
      }
    },
  )
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('session-tabs') ? mocks.stripWidth : 0
  })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.classList.contains('session-tabs-frame')) {
      return {
        width: mocks.frameWidth,
        left: 0,
        right: mocks.frameWidth,
        top: 0,
        bottom: 26,
        height: 26,
      } as DOMRect
    }
    const trackWidth = Math.max(0, mocks.stripWidth - 6)
    if (this.classList.contains('session-tab-glass')) {
      return {
        width: trackWidth,
        left: 3,
        right: 3 + trackWidth,
        top: 0,
        bottom: 26,
        height: 26,
      } as DOMRect
    }
    if (this.classList.contains('session-tab-material')) {
      return {
        width: mocks.stripWidth,
        left: 0,
        right: mocks.stripWidth,
        top: -10,
        bottom: 36,
        height: 46,
      } as DOMRect
    }
    if (this.classList.contains('session-tab-shell')) {
      const root = this.closest<HTMLElement>('.session-tab-glass')
      const shells = root ? [...root.querySelectorAll('.session-tab-shell')] : []
      const index = Math.max(0, shells.indexOf(this))
      const tabWidth =
        Number.parseFloat(root?.style.getPropertyValue('--session-tab-width') ?? '') || 96
      const left = 3 + index * tabWidth
      return {
        width: tabWidth,
        left,
        right: left + tabWidth,
        top: 0,
        bottom: 26,
        height: 26,
      } as DOMRect
    }
    return { width: 0, left: 0, right: 0, top: 0, bottom: 26, height: 26 } as DOMRect
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function readPaintedLensBox(lens: HTMLElement) {
  const width = Number.parseFloat(lens.style.width)
  const translate = /translate\((-?\d+(?:\.\d+)?)px,/u.exec(lens.style.transform)
  const scale = /scale\((-?\d+(?:\.\d+)?),/u.exec(lens.style.transform)
  const tx = translate ? Number.parseFloat(translate[1]!) : Number.NaN
  const sx = scale ? Number.parseFloat(scale[1]!) : 1
  return {
    left: tx + (width * (1 - sx)) / 2,
    width: width * sx,
  }
}

describe('标签轨道自适应铺满', () => {
  it('图标与标题整体居中，预览固定入口和未读状态不改变对称留白', () => {
    const style = document.createElement('style')
    style.textContent = readFileSync(
      'src/renderer/src/pages/workspace/components/topbar/session-tabs.css',
      'utf8',
    )
    document.head.append(style)
    try {
      render(<TabLayout count={2} />)
      const tab = screen.getAllByRole('button')[0]!
      const normal = getComputedStyle(tab)
      expect(normal.justifyContent).toBe('center')
      expect(normal.paddingLeft).toBe('28px')
      expect(normal.paddingRight).toBe('28px')
      tab.parentElement!.dataset.preview = 'true'
      const preview = getComputedStyle(tab)
      expect(preview.paddingLeft).toBe(preview.paddingRight)
      const unread = document.createElement('i')
      unread.className = 'session-tab-unread'
      tab.append(unread)
      const updated = getComputedStyle(tab)
      expect(updated.paddingLeft).toBe(updated.paddingRight)
      expect(updated.justifyContent).toBe('center')
    } finally {
      style.remove()
    }
  })

  it('少量标签铺满，多标签等比收窄，达到 96px 后才溢出', () => {
    const view = render(<TabLayout count={2} />)
    expect(readTabWidth()).toBe(500)
    view.rerender(<TabLayout count={5} />)
    expect(readTabWidth()).toBe(200)
    view.rerender(<TabLayout count={10} />)
    expect(readTabWidth()).toBe(100)
    expect(view.container.querySelector('[data-overflow]')).toBeNull()
    view.rerender(<TabLayout count={11} />)
    expect(readTabWidth()).toBe(96)
    expect(view.container.querySelector('[data-overflow]')).toBeTruthy()
  })

  it('窗口放大后收起多余滚动按钮并重新铺满，卸载时清理观察器和材质', () => {
    mocks.stripWidth = 646
    mocks.frameWidth = 706
    const view = render(<TabLayout count={8} />)
    expect(readTabWidth()).toBe(96)
    expect(view.container.querySelector('[data-overflow]')).toBeTruthy()
    mocks.frameWidth = 806
    mocks.stripWidth = 746
    act(() => {
      mocks.resize?.()
    })
    expect(view.container.querySelector('[data-overflow]')).toBeNull()
    mocks.stripWidth = 806
    act(() => {
      mocks.resize?.()
    })
    expect(readTabWidth()).toBe(100)
    view.unmount()
    expect(mocks.disconnect).toHaveBeenCalledOnce()
    expect(mocks.destroy).toHaveBeenCalledOnce()
  })

  it('从双标签关闭对话仅剩单个 SSH 标签时，宽度铺满轨道且透镜位置与尺寸同步对齐', () => {
    vi.useFakeTimers()
    try {
      mocks.reducedMotion = false
      const view = render(
        <GlassSelectionHarness
          items={[
            { id: 'other', label: '无项目聊天' },
            { id: 'ssh:prod', label: '生产主机' },
          ]}
          selectedId="ssh:prod"
        />,
      )
      const root = screen.getByTestId('标签宽度')
      const material = screen.getByTestId('标签材质')
      const lens = screen.getByTestId('透镜')
      expect(readTabWidth()).toBe(500)
      expect(root.dataset.noActiveTab).toBeUndefined()
      expect(lens.hidden).toBe(false)
      expect(lens.style.width).toBe('500px')
      expect(lens.style.transform).toContain('translate(500px, 0px)')
      expect(material.style.filter).toContain('#mock-glass-filter')

      view.rerender(
        <GlassSelectionHarness
          items={[{ id: 'ssh:prod', label: '生产主机' }]}
          selectedId="ssh:prod"
        />,
      )
      expect(readTabWidth()).toBe(1000)
      expect(root.dataset.noActiveTab).toBeUndefined()
      expect(lens.hidden).toBe(false)
      // 首帧即可视铺满整条轨道 [0, 1000]，不会停留在旧半宽位置。
      expect(readPaintedLensBox(lens)).toEqual({ left: 0, width: 1000 })
      expect(material.style.filter).toContain('#mock-glass-filter')

      // 落地后（含节流窗口结束）保持 1000px 无缩放几何。
      act(() => {
        vi.advanceTimersByTime(120)
      })
      expect(lens.style.width).toBe('1000px')
      expect(lens.style.transform).toContain('translate(0px, 0px) scale(1, 1)')
      expect(material.style.filter).toContain('#mock-glass-filter')
    } finally {
      vi.useRealTimers()
    }
  })

  it('DOM 找不到选中标签时同步停用材质滤镜并隐藏透镜，重新出现选中标签后正常恢复', () => {
    mocks.reducedMotion = false
    const style = document.createElement('style')
    style.textContent = readFileSync(
      'src/renderer/src/pages/workspace/components/topbar/session-tabs.css',
      'utf8',
    )
    document.head.append(style)
    try {
      const view = render(
        <GlassSelectionHarness
          items={[{ id: 'ssh:prod', label: '生产主机' }]}
          selectedId="ssh:prod"
        />,
      )
      const root = screen.getByTestId('标签宽度')
      const material = screen.getByTestId('标签材质')
      const lens = screen.getByTestId('透镜')
      expect(root.dataset.noActiveTab).toBeUndefined()
      expect(lens.hidden).toBe(false)
      expect(material.style.filter).toContain('#mock-glass-filter')
      expect(getComputedStyle(material).filter).not.toBe('none')

      // selectedId 仍非空（无 data-no-selection），但 DOM 中无选中标签：必须彻底清理折射滤镜，避免残留空白胶囊。
      view.rerender(
        <GlassSelectionHarness
          items={[{ id: 'ssh:prod', label: '生产主机' }]}
          selectedId="ssh:prod"
          renderTabs={false}
        />,
      )
      expect(root.hasAttribute('data-no-selection')).toBe(false)
      expect(root.dataset.noActiveTab).toBe('true')
      expect(lens.hidden).toBe(true)
      expect(getComputedStyle(lens).display).toBe('none')
      expect(material.style.filter).toBe('')
      expect(getComputedStyle(material).filter).toBe('none')

      // 选中标签重新挂载后，透镜与折射滤镜完整恢复并同步到当前宽度与位置。
      view.rerender(
        <GlassSelectionHarness
          items={[{ id: 'ssh:prod', label: '生产主机' }]}
          selectedId="ssh:prod"
          renderTabs
        />,
      )
      expect(root.dataset.noActiveTab).toBeUndefined()
      expect(lens.hidden).toBe(false)
      expect(getComputedStyle(lens).display).not.toBe('none')
      expect(material.style.filter).toContain('#mock-glass-filter')
      expect(getComputedStyle(material).filter).not.toBe('none')
      expect(lens.style.width).toBe('1000px')
      expect(lens.style.transform).toContain('translate(0px, 0px)')
    } finally {
      style.remove()
    }
  })

  it('光标停留在标签栏点击关闭时临时锁定宽度与顶栏保活，移开光标后才恢复铺满并释放保活', () => {
    const onHoldVisibleChange = vi.fn()
    function CloseLockHarness({
      items,
      selectedId,
      onClose,
    }: {
      items: readonly { id: string; label: string }[]
      selectedId: string | null
      onClose: (id: string) => void
    }) {
      const frameRef = useRef<HTMLDivElement>(null)
      const closeLock = useTabCloseLock({
        frameRef,
        visible: true,
        groupKey: 'p1',
        tabCount: items.length,
        onHoldVisibleChange,
      })
      const layout = JSON.stringify(items.map(item => [item.id, item.label]))
      const glass = useSessionTabGlass(true, selectedId, layout, vi.fn(), undefined, closeLock)
      return (
        <div
          ref={frameRef}
          className="session-tabs-frame"
          data-testid="标签外框"
          data-overflow={glass.overflow || undefined}
          data-close-width-locked={closeLock.locked ? 'true' : undefined}
          onPointerEnter={closeLock.handleFramePointerEnter}
          onPointerLeave={closeLock.handleFramePointerLeave}
        >
          <div
            className="session-tabs"
            ref={glass.stripRef}
            style={{ paddingLeft: 3, paddingRight: 3 }}
          >
            <div className="session-tab-glass" ref={glass.rootRef} data-testid="标签宽度">
              <div className="session-tab-material" ref={glass.materialRef}>
                <div className="session-tab-track" />
              </div>
              <div className="session-tab-content">
                <div className="session-tab-items">
                  {items.map(item => (
                    <div className="session-tab-unit" data-tab-unit={item.id} key={item.id}>
                      <div
                        className="session-tab-shell"
                        data-selected={item.id === selectedId || undefined}
                      >
                        <button
                          className="session-tab"
                          type="button"
                          role="tab"
                          data-session-tab={item.id}
                          aria-selected={item.id === selectedId}
                        >
                          {item.label}
                        </button>
                        <button
                          className="session-tab-close"
                          type="button"
                          aria-label={`关闭 ${item.label}`}
                          onClick={event => {
                            if (event.detail > 0 || closeLock.isPointerInside()) {
                              closeLock.lockForClose(
                                glass.stripRef.current,
                                glass.rootRef.current,
                                glass.overflow,
                              )
                            }
                            onClose(item.id)
                          }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <div className="session-glass-filter" ref={glass.defsRef} />
              <div className="session-tab-lens" ref={glass.lensRef} />
            </div>
          </div>
        </div>
      )
    }

    const initial = [
      { id: 't1', label: '标签一' },
      { id: 't2', label: '标签二' },
      { id: 't3', label: '标签三' },
      { id: 't4', label: '标签四' },
    ]
    const onClose = vi.fn()
    const view = render(<CloseLockHarness items={initial} selectedId="t1" onClose={onClose} />)
    expect(readTabWidth()).toBe(250)

    const frame = screen.getByTestId('标签外框')
    fireEvent.pointerEnter(frame)
    fireEvent.click(screen.getByRole('button', { name: '关闭 标签一' }), { detail: 1 })
    expect(onHoldVisibleChange).toHaveBeenLastCalledWith(true)

    // 4 -> 3 -> 2 -> 1 连续关闭期间，只要光标未离开标签栏，始终保持初始 250px 宽度不跳动
    view.rerender(<CloseLockHarness items={initial.slice(1)} selectedId="t2" onClose={onClose} />)
    expect(frame.dataset.closeWidthLocked).toBe('true')
    expect(readTabWidth()).toBe(250)

    fireEvent.click(screen.getByRole('button', { name: '关闭 标签二' }), { detail: 1 })
    view.rerender(<CloseLockHarness items={initial.slice(2)} selectedId="t3" onClose={onClose} />)
    expect(readTabWidth()).toBe(250)

    fireEvent.click(screen.getByRole('button', { name: '关闭 标签三' }), { detail: 1 })
    view.rerender(<CloseLockHarness items={initial.slice(3)} selectedId="t4" onClose={onClose} />)
    expect(readTabWidth()).toBe(250)
    expect(onHoldVisibleChange).toHaveBeenLastCalledWith(true)

    // 光标移出标签栏后立即解除锁定，剩余标签铺满轨道并释放顶栏保活
    fireEvent.pointerLeave(frame)
    expect(frame.dataset.closeWidthLocked).toBeUndefined()
    expect(readTabWidth()).toBe(1000)
    expect(onHoldVisibleChange).toHaveBeenLastCalledWith(false)

    // 新增标签时也必须立刻解除锁定，避免新标签被旧窄宽误锁
    view.rerender(<CloseLockHarness items={initial.slice(2)} selectedId="t3" onClose={onClose} />)
    expect(readTabWidth()).toBe(500)
    fireEvent.pointerEnter(frame)
    fireEvent.click(screen.getByRole('button', { name: '关闭 标签三' }), { detail: 1 })
    view.rerender(<CloseLockHarness items={initial.slice(3)} selectedId="t4" onClose={onClose} />)
    expect(readTabWidth()).toBe(500)
    view.rerender(<CloseLockHarness items={initial.slice(1)} selectedId="t4" onClose={onClose} />)
    expect(frame.dataset.closeWidthLocked).toBeUndefined()
    expect(readTabWidth()).toBeCloseTo(1000 / 3, 2)
  })
})
