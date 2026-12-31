// @vitest-environment jsdom
/**
 * 校验苹果 HIG 对齐后的工作台动效契约：
 * - `useTabBarMotion` 的新增展开、关闭残影、保留标签 FLIP 让位、切组轻淡、减少动态与卸载清理；
 * - `useSessionTabGlass` 的多标签宽度弹簧、运动期延迟重建位移图及跨组直接落位；
 * - `MainPanel` 切换会话时外层右侧浮岛保活不重挂、仅重置作用域内视图；
 * - `session-tabs.css` 与 `layout.css` 的空间轴线（顶栏纵向显隐、侧栏水平收起无 3D 翻仰）。
 */
import { readFileSync } from 'node:fs'
import { act, cleanup, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSessionTabGlass } from '../src/renderer/src/pages/workspace/components/topbar/useSessionTabGlass.ts'
import { useTabBarMotion } from '../src/renderer/src/pages/workspace/components/topbar/useTabBarMotion.ts'
import { MainPanel } from '../src/renderer/src/pages/workspace/components/mainpanel/index.tsx'
import { UiRuntimeContext } from '../src/renderer/src/plugins/react.tsx'
import { UiRuntime } from '../src/renderer/src/plugins/registry.ts'

const glassMocks = vi.hoisted(() => ({
  stripWidth: 906,
  reducedMotion: false,
  motionListeners: new Set<() => void>(),
  setOptions: vi.fn(),
  rafQueue: new Map<number, FrameRequestCallback>(),
  nextRafId: 1,
  mainPanelSnapshot: {
    activeView: 'fixture.mode',
    activeRightIslandId: 'fixture.info',
    rightIslandsInitialized: true,
    selectedSessionId: '会话-1',
    selectedProjectId: '项目-1',
    informationCollapsed: false,
  },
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
      filter.id = 'motion-mock-filter'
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
      host.filtered.style.filter = 'url(#motion-mock-filter)'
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
      glassMocks.setOptions(partial)
      this.syncShadow()
    }
    setPosition(x: number) {
      this.x = x
      this.syncShadow()
    }
    destroy() {
      this.host.filtered.style.filter = ''
      this.host.defsHost.replaceChildren()
    }
  },
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => glassMocks.mainPanelSnapshot,
  useWorkspaceStore: () => ({
    initializeRightIsland: vi.fn(),
    selectRightIsland: vi.fn(),
    toggleInformation: vi.fn(),
  }),
}))

vi.mock('../src/renderer/src/features/workspace-tabs/useWorkTabs.ts', () => ({
  useWorkTabs: () => [],
}))

vi.mock('../src/renderer/src/features/workspace-tabs/WorkTabPanels.tsx', () => ({
  WorkTabPanels: () => null,
}))

interface MockAnimationRecord {
  readonly element: HTMLElement
  readonly keyframes: Keyframe[]
  readonly cancel: ReturnType<typeof vi.fn>
  readonly resolve: () => void
}

function installMockElementAnimate(): MockAnimationRecord[] {
  const records: MockAnimationRecord[] = []
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value(this: HTMLElement, keyframes: Keyframe[]) {
      let resolveFinished!: () => void
      const finished = new Promise<void>(resolve => {
        resolveFinished = resolve
      })
      const cancel = vi.fn(() => {
        resolveFinished()
      })
      records.push({ element: this, keyframes, cancel, resolve: resolveFinished })
      return { finished, cancel } as unknown as Animation
    },
  })
  return records
}

function flushNextAnimationFrame(nowMs: number): boolean {
  const entries = [...glassMocks.rafQueue.entries()]
  if (entries.length === 0) return false
  glassMocks.rafQueue.clear()
  for (const [, callback] of entries) {
    callback(nowMs)
  }
  return true
}

function TabMotionHarness({
  visible = true,
  groupKey,
  groupLabel,
  items,
  selectedId,
  closeLocked = false,
}: {
  visible?: boolean
  groupKey: string
  groupLabel: string
  items: readonly { id: string; label: string }[]
  selectedId: string | null
  closeLocked?: boolean
}) {
  const ghostLayerRef = useRef<HTMLDivElement>(null)
  const layout = JSON.stringify([groupKey, items.map(item => [item.id, item.label])])
  const glass = useSessionTabGlass(visible, selectedId, layout, vi.fn())
  useTabBarMotion({
    visible,
    groupKey,
    tabLayout: layout,
    closeLocked,
    rootRef: glass.rootRef,
    ghostLayerRef,
  })
  return (
    <div className="session-tabs-frame">
      <div
        className="session-tabs"
        ref={glass.stripRef}
        style={{ paddingLeft: 3, paddingRight: 3 }}
      >
        <div className="session-tab-glass" ref={glass.rootRef} data-testid="标签容器">
          <div className="session-tab-material" ref={glass.materialRef}>
            <div className="session-tab-track" />
          </div>
          <div className="session-tab-content">
            <div className="session-tab-ghost-layer" ref={ghostLayerRef} data-testid="残影层" />
            <div className="session-tab-items">
              <div
                className="session-tab-group"
                role="group"
                data-tab-group-id={groupKey}
                aria-label={groupLabel}
              >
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
            </div>
          </div>
          <div className="session-glass-filter" ref={glass.defsRef} />
          <div className="session-tab-lens tab-glass-lens" ref={glass.lensRef} data-testid="透镜" />
        </div>
      </div>
    </div>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  glassMocks.stripWidth = 906
  glassMocks.reducedMotion = false
  glassMocks.motionListeners.clear()
  glassMocks.rafQueue.clear()
  glassMocks.nextRafId = 1
  glassMocks.mainPanelSnapshot.selectedSessionId = '会话-1'
  vi.stubGlobal('matchMedia', () => ({
    get matches() {
      return glassMocks.reducedMotion
    },
    addEventListener: (_type: string, listener: () => void) => {
      glassMocks.motionListeners.add(listener)
    },
    removeEventListener: (_type: string, listener: () => void) => {
      glassMocks.motionListeners.delete(listener)
    },
  }))
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn((callback: FrameRequestCallback) => {
      const id = glassMocks.nextRafId++
      glassMocks.rafQueue.set(id, callback)
      return id
    }),
  )
  vi.stubGlobal(
    'cancelAnimationFrame',
    vi.fn((id: number) => {
      glassMocks.rafQueue.delete(id)
    }),
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('session-tabs') ? glassMocks.stripWidth : 0
  })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const trackWidth = Math.max(0, glassMocks.stripWidth - 6)
    if (this.classList.contains('session-tabs-frame')) {
      return {
        width: glassMocks.stripWidth,
        left: 0,
        right: glassMocks.stripWidth,
        top: 0,
        bottom: 26,
        height: 26,
      } as DOMRect
    }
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
        width: glassMocks.stripWidth,
        left: 0,
        right: glassMocks.stripWidth,
        top: -10,
        bottom: 36,
        height: 46,
      } as DOMRect
    }
    if (
      this.classList.contains('session-tab-unit') ||
      this.classList.contains('session-tab-shell')
    ) {
      const root = this.closest<HTMLElement>('.session-tab-glass')
      const shells = root ? [...root.querySelectorAll('.session-tab-shell')] : []
      const shell = this.classList.contains('session-tab-shell')
        ? this
        : this.querySelector('.session-tab-shell')
      const index = shell ? Math.max(0, shells.indexOf(shell)) : 0
      const tabWidth =
        Number.parseFloat(root?.style.getPropertyValue('--session-tab-width') ?? '') || 96
      const left = 3 + index * tabWidth
      const unit = this.closest<HTMLElement>('.session-tab-unit')
      const txMatch = /matrix\([^,]+,[^,]+,[^,]+,[^,]+,\s*([^,]+),/u.exec(
        unit?.style.transform ?? '',
      )
      const shiftX = txMatch ? Number.parseFloat(txMatch[1]!) || 0 : 0
      return {
        width: tabWidth,
        left: left + shiftX,
        right: left + shiftX + tabWidth,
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
  Reflect.deleteProperty(HTMLElement.prototype, 'animate')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('苹果 HIG 风格标签增删、透镜与浮岛动效', () => {
  it('新增标签驱动保留项 FLIP 滑让与新项展开，关闭标签生成非交互残影并在结束后自清理', async () => {
    const animations = installMockElementAnimate()
    const twoTabs = [
      { id: 't1', label: '对话一' },
      { id: 't2', label: '对话二' },
    ]
    const threeTabs = [...twoTabs, { id: 't3', label: '终端一' }]

    const view = render(
      <TabMotionHarness groupKey="p1" groupLabel="项目甲" items={twoTabs} selectedId="t1" />,
    )
    expect(animations).toHaveLength(0)

    // 2 -> 3：现有标签向右/左居中平滑让位，新标签前沿展开，且不产生残影。
    view.rerender(
      <TabMotionHarness groupKey="p1" groupLabel="项目甲" items={threeTabs} selectedId="t3" />,
    )
    const addedUnit = document.querySelector<HTMLElement>('[data-tab-unit="t3"]')!
    const movedUnit = document.querySelector<HTMLElement>('[data-tab-unit="t2"]')!
    expect(animations.some(record => record.element === addedUnit)).toBe(true)
    expect(
      animations.some(
        record =>
          record.element === movedUnit &&
          String(record.keyframes[0]?.transform).includes('translate3d'),
      ),
    ).toBe(true)
    expect(screen.getByTestId('残影层').children).toHaveLength(0)

    // 3 -> 2：被关标签生成非交互残影，不带 .session-tab / role="tab"，动画完成后移除。
    animations.length = 0
    view.rerender(
      <TabMotionHarness groupKey="p1" groupLabel="项目甲" items={twoTabs} selectedId="t2" />,
    )
    const ghostLayer = screen.getByTestId('残影层')
    expect(ghostLayer.children).toHaveLength(1)
    const ghost = ghostLayer.children[0] as HTMLElement
    expect(ghost.className).toBe('session-tab-exit-ghost')
    expect(ghost.getAttribute('aria-hidden')).toBe('true')
    expect(ghost.getAttribute('role')).toBeNull()
    expect(ghost.textContent).toBe('终端一')

    const ghostAnim = animations.find(record => record.element === ghost)
    expect(ghostAnim).toBeDefined()
    await act(async () => {
      ghostAnim!.resolve()
      await Promise.resolve()
    })
    expect(ghostLayer.children).toHaveLength(0)

    // 切换项目分组时取消旧动画与残影，并在分组容器上播放轻淡切换而非跨组 FLIP。
    animations.length = 0
    view.rerender(
      <TabMotionHarness
        groupKey="p2"
        groupLabel="项目乙"
        items={[
          { id: 'p2-a', label: '乙一' },
          { id: 'p2-b', label: '乙二' },
        ]}
        selectedId="p2-a"
      />,
    )
    const groupElement = document.querySelector<HTMLElement>('.session-tab-group')!
    expect(animations.some(record => record.element === groupElement)).toBe(true)
    expect(ghostLayer.children).toHaveLength(0)
  })

  it('开启减少动态或隐藏标签栏时跳过增删动效并立刻清理残影', () => {
    const animations = installMockElementAnimate()
    glassMocks.reducedMotion = true
    const twoTabs = [
      { id: 't1', label: '对话一' },
      { id: 't2', label: '对话二' },
    ]
    const threeTabs = [...twoTabs, { id: 't3', label: '终端一' }]

    const view = render(
      <TabMotionHarness groupKey="p1" groupLabel="项目甲" items={twoTabs} selectedId="t1" />,
    )
    view.rerender(
      <TabMotionHarness groupKey="p1" groupLabel="项目甲" items={threeTabs} selectedId="t3" />,
    )
    view.rerender(
      <TabMotionHarness groupKey="p1" groupLabel="项目甲" items={twoTabs} selectedId="t2" />,
    )
    expect(animations).toHaveLength(0)
    expect(screen.getByTestId('残影层').children).toHaveLength(0)

    // 切回正常动态后中途隐藏顶栏，须立即取消在播残影并清空 DOM。
    glassMocks.reducedMotion = false
    view.rerender(
      <TabMotionHarness groupKey="p1" groupLabel="项目甲" items={threeTabs} selectedId="t3" />,
    )
    view.rerender(
      <TabMotionHarness groupKey="p1" groupLabel="项目甲" items={twoTabs} selectedId="t2" />,
    )
    expect(screen.getByTestId('残影层').children).toHaveLength(1)
    view.rerender(
      <TabMotionHarness
        visible={false}
        groupKey="p1"
        groupLabel="项目甲"
        items={twoTabs}
        selectedId="t2"
      />,
    )
    expect(screen.getByTestId('残影层').children).toHaveLength(0)
  })

  it('多标签新增时透镜用宽度弹簧过渡并推迟重编位移图，落定后再重建一次；切组则直接落位', () => {
    const twoTabs = [
      { id: 't1', label: '对话一' },
      { id: 't2', label: '对话二' },
    ]
    const threeTabs = [...twoTabs, { id: 't3', label: '终端一' }]
    const view = render(
      <TabMotionHarness groupKey="p1" groupLabel="项目甲" items={twoTabs} selectedId="t1" />,
    )
    const lens = screen.getByTestId('透镜')
    glassMocks.setOptions.mockClear()

    // 2 -> 3（每项从 450px 变为 300px）：运动期间不触发主线程宽度重建，仅走平滑缩放。
    view.rerender(
      <TabMotionHarness groupKey="p1" groupLabel="项目甲" items={threeTabs} selectedId="t3" />,
    )
    const widthOptionsDuringMotion = () =>
      glassMocks.setOptions.mock.calls.filter(call => 'width' in (call[0] as object))
    expect(widthOptionsDuringMotion()).toHaveLength(0)

    let timestamp = 16
    for (let step = 0; step < 80; step += 1) {
      if (!flushNextAnimationFrame(timestamp)) break
      timestamp += 16
    }
    expect(lens.dataset.moving).toBeUndefined()
    expect(widthOptionsDuringMotion()).toHaveLength(1)
    expect(widthOptionsDuringMotion()[0]![0]).toMatchObject({ width: 300 })

    // 切换项目分组时直接落位到目标标签，不跨组滑飞（即使两个项目目录同名也按 data-tab-group-id 识别切组）。
    glassMocks.setOptions.mockClear()
    view.rerender(
      <TabMotionHarness
        groupKey="p2"
        groupLabel="项目甲"
        items={[
          { id: 'p2-a', label: '乙一' },
          { id: 'p2-b', label: '乙二' },
        ]}
        selectedId="p2-a"
      />,
    )
    expect(lens.dataset.moving).toBeUndefined()
  })

  it('切换会话时外层右侧浮岛保持原 DOM 实例不重挂，仅按作用域重置内部视图', async () => {
    const runtime = new UiRuntime()
    const mountSpy = vi.fn()
    function ScopedRightView() {
      mountSpy(glassMocks.mainPanelSnapshot.selectedSessionId)
      return <p>概览：{glassMocks.mainPanelSnapshot.selectedSessionId}</p>
    }
    await runtime.install('fixture.motion-scope', {
      apply(ctx) {
        ctx.mydshSlots.registerIsland({
          id: 'fixture.main',
          label: '对话',
          icon: () => null,
          component: () => <p>主区</p>,
          placements: ['main'],
          scope: 'session',
        })
        ctx.mydshSlots.registerIsland({
          id: 'fixture.info',
          label: '会话概览',
          icon: () => null,
          component: ScopedRightView,
          placements: ['right'],
          scope: 'session',
        })
        ctx.mydshSlots.registerMode({
          id: 'fixture.mode',
          label: '对话',
          icon: () => null,
          mainIslandId: 'fixture.main',
          defaultRightIslandId: 'fixture.info',
        })
      },
    })

    const view = render(
      <UiRuntimeContext.Provider value={runtime}>
        <MainPanel />
      </UiRuntimeContext.Provider>,
    )
    try {
      const rightSectionBefore = document.querySelector('.info-island')
      expect(rightSectionBefore).not.toBeNull()
      expect(screen.getByText('概览：会话-1')).toBeTruthy()

      glassMocks.mainPanelSnapshot.selectedSessionId = '会话-2'
      view.rerender(
        <UiRuntimeContext.Provider value={runtime}>
          <MainPanel />
        </UiRuntimeContext.Provider>,
      )
      expect(document.querySelector('.info-island')).toBe(rightSectionBefore)
      expect(screen.getByText('概览：会话-2')).toBeTruthy()
      expect(mountSpy).toHaveBeenCalledWith('会话-1')
      expect(mountSpy).toHaveBeenCalledWith('会话-2')
    } finally {
      view.unmount()
      await runtime.dispose()
    }
  })

  it('顶栏显隐采用纵向位移、侧栏收起采用水平滑移且移除 3D 翻仰', () => {
    const tabsCss = readFileSync(
      'src/renderer/src/pages/workspace/components/topbar/session-tabs.css',
      'utf8',
    )
    const layoutCss = readFileSync('src/renderer/src/styles/layout.css', 'utf8')
    expect(tabsCss).toContain('translateY(calc(-8px * (1 - var(--session-chrome-reveal))))')
    expect(tabsCss).not.toContain('translateX(calc(-18px * (1 - var(--session-chrome-reveal))))')
    expect(layoutCss).toContain('transform: translateX(-14px);')
    expect(layoutCss).toContain('transform: translateX(14px);')
    expect(layoutCss).not.toContain('perspective(900px)')
    expect(layoutCss).not.toContain('rotateX(-8deg)')
  })

  it('关闭标签后在 FLIP translate3d 动画中途切回选中或重算时，透镜仍对齐最终布局中心而不卡在半途', () => {
    const view = render(
      <TabMotionHarness
        groupKey="p1"
        groupLabel="项目甲"
        items={[
          { id: 'greeting', label: 'Greeting' },
          { id: 'closing', label: '已关闭标签' },
          { id: 'acp', label: 'ACP 会话' },
        ]}
        selectedId="closing"
      />,
    )
    const lens = screen.getByTestId('透镜')
    // 模拟删除标签后短暂无选中、且剩余右标签处于 useTabBarMotion FLIP 补位中途（translateX = -225px）
    view.rerender(
      <TabMotionHarness
        groupKey="p1"
        groupLabel="项目甲"
        items={[
          { id: 'greeting', label: 'Greeting' },
          { id: 'acp', label: 'ACP 会话' },
        ]}
        selectedId={null}
      />,
    )
    const acpUnit = document.querySelector<HTMLElement>('[data-tab-unit="acp"]')!
    acpUnit.style.transform = 'matrix(1, 0, 0, 1, -225, 0)'
    view.rerender(
      <TabMotionHarness
        groupKey="p1"
        groupLabel="项目甲"
        items={[
          { id: 'greeting', label: 'Greeting' },
          { id: 'acp', label: 'ACP 会话' },
        ]}
        selectedId="acp"
      />,
    )
    // 2 标签各宽 450px，右侧 ACP 最终左缘为 450px；即使 FLIP 尚偏移 -225px，透镜也必须落位到 450px 而非 225px。
    expect(lens.style.width).toBe('450px')
    expect(lens.style.transform).toContain('translate(450px, 0px)')
  })
})
