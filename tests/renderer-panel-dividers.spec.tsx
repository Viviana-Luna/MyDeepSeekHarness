// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocked = vi.hoisted(() => ({
  snapshot: {
    activeView: 'conversation',
    pendingInteractions: [],
    navigationWidth: 260,
    informationWidth: 260,
    composerHeight: 112,
    navigationCollapsed: false,
    informationCollapsed: false,
  },
  store: {
    resizeNavigation: vi.fn(),
    resizeInformation: vi.fn(),
    resizeComposer: vi.fn(),
    toggleNavigation: vi.fn(),
    toggleInformation: vi.fn(),
    resetPanelWidth: vi.fn(),
    resetComposerHeight: vi.fn(),
  },
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceSnapshot: () => mocked.snapshot,
  useWorkspaceStore: () => mocked.store,
}))

// jsdom 不绘制 Canvas；玻璃材质由真实窗口验收，这里只验证点击与拖动。

import {
  ComposerDivider,
  PanelDividers,
} from '../src/renderer/src/pages/workspace/components/PanelDividers.tsx'
import { WorkbenchSplitDivider } from '../src/renderer/src/features/workspace-tabs/WorkbenchSplitDivider.tsx'

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: false,
      media: '',
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  )
  Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
    configurable: true,
    value: vi.fn(),
  })
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', {
    configurable: true,
    value: vi.fn(() => true),
  })
  Object.defineProperty(HTMLElement.prototype, 'releasePointerCapture', {
    configurable: true,
    value: vi.fn(),
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('浮岛面板分隔线', () => {
  it('允许从可见胶囊直接拖动，并且拖动结束不会误触收起', () => {
    render(<PanelDividers />)
    const divider = screen.getByRole('separator', { name: '调整项目面板宽度' })
    const capsule = screen.getByRole('button', { name: '收起项目面板' })

    fireEvent.pointerDown(capsule, { button: 0, pointerId: 7, clientX: 260 })
    expect(divider.classList.contains('is-resizing')).toBe(true)
    fireEvent.pointerMove(divider, { pointerId: 7, clientX: 296 })
    fireEvent.pointerUp(divider, { pointerId: 7, clientX: 296 })
    expect(divider.classList.contains('is-resizing')).toBe(false)
    fireEvent.click(capsule)

    expect(mocked.store.resizeNavigation).toHaveBeenCalledWith(296)
    expect(mocked.store.toggleNavigation).not.toHaveBeenCalled()
  })

  it('不发生拖动时仍把胶囊点击解释为收起或展开', () => {
    render(<PanelDividers />)
    const divider = screen.getByRole('separator', { name: '调整项目面板宽度' })
    const capsule = screen.getByRole('button', { name: '收起项目面板' })

    fireEvent.pointerDown(capsule, { button: 0, pointerId: 6, clientX: 260 })
    fireEvent.pointerUp(divider, { pointerId: 6, clientX: 260 })
    fireEvent.click(capsule)

    expect(mocked.store.toggleNavigation).toHaveBeenCalledTimes(1)
    expect(mocked.store.resizeNavigation).not.toHaveBeenCalled()
  })

  it('从分隔线空白区域拖动后不会吞掉下一次胶囊点击', () => {
    render(<PanelDividers />)
    const divider = screen.getByRole('separator', { name: '调整项目面板宽度' })
    const capsule = screen.getByRole('button', { name: '收起项目面板' })

    fireEvent.pointerDown(divider, { button: 0, pointerId: 8, clientX: 260 })
    fireEvent.pointerMove(divider, { pointerId: 8, clientX: 286 })
    fireEvent.pointerUp(divider, { pointerId: 8, clientX: 286 })
    fireEvent.click(capsule)

    expect(mocked.store.resizeNavigation).toHaveBeenCalledWith(286)
    expect(mocked.store.toggleNavigation).toHaveBeenCalledTimes(1)
  })

  it('支持调整输入区高度，并从交汇拖动柄同时调整右栏宽度和输入区高度', () => {
    render(
      <>
        <PanelDividers />
        <ComposerDivider />
      </>,
    )
    const composerDivider = screen.getByRole('separator', { name: '调整输入区高度' })
    const corner = screen.getByRole('button', { name: '同时调整右侧浮岛宽度和输入区高度' })

    fireEvent.pointerDown(composerDivider, { button: 0, pointerId: 9, clientY: 700 })
    fireEvent.pointerMove(composerDivider, { pointerId: 9, clientY: 660 })
    fireEvent.pointerUp(composerDivider, { pointerId: 9, clientY: 660 })

    fireEvent.pointerDown(corner, { button: 0, pointerId: 10, clientX: 900, clientY: 650 })
    fireEvent.pointerMove(corner, { pointerId: 10, clientX: 870, clientY: 620 })
    fireEvent.pointerUp(corner, { pointerId: 10, clientX: 870, clientY: 620 })

    expect(mocked.store.resizeComposer).toHaveBeenCalledWith(152)
    expect(mocked.store.resizeInformation).toHaveBeenCalledWith(290)
    expect(mocked.store.resizeComposer).toHaveBeenCalledWith(142)
  })

  it('拖动过程中仅在 app-shell 上实时更新 CSS 变量，不重复广播 Store 直至松手', () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn((cb: FrameRequestCallback) => {
        frames.push(cb)
        return frames.length
      }),
    )
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    const { container } = render(
      <div className="app-shell">
        <PanelDividers />
      </div>,
    )
    const shell = container.querySelector<HTMLElement>('.app-shell')!
    const divider = screen.getByRole('separator', { name: '调整项目面板宽度' })

    fireEvent.pointerDown(divider, { button: 0, pointerId: 11, clientX: 260 })
    expect(shell.dataset.panelResizing).toBe('true')
    fireEvent.pointerMove(divider, { pointerId: 11, clientX: 280 })
    fireEvent.pointerMove(divider, { pointerId: 11, clientX: 304 })
    expect(mocked.store.resizeNavigation).not.toHaveBeenCalled()

    for (const run of frames.splice(0)) run(16)
    expect(shell.style.getPropertyValue('--navigation-drag-width')).toBe('304px')
    expect(mocked.store.resizeNavigation).not.toHaveBeenCalled()

    fireEvent.pointerUp(divider, { pointerId: 11, clientX: 304 })
    expect(shell.dataset.panelResizing).toBeUndefined()
    expect(shell.style.getPropertyValue('--navigation-drag-width')).toBe('')
    expect(mocked.store.resizeNavigation).toHaveBeenCalledTimes(1)
    expect(mocked.store.resizeNavigation).toHaveBeenCalledWith(304)
  })

  it('分屏中央缝隙胶囊支持轻点合并分屏，直接拖动胶囊调整比例且不误触合并', () => {
    const surface = document.createElement('div')
    surface.getBoundingClientRect = () => ({
      x: 100,
      y: 0,
      left: 100,
      top: 0,
      right: 1100,
      bottom: 800,
      width: 1000,
      height: 800,
      toJSON: () => ({}),
    })
    const onRatioChange = vi.fn()
    const onMergeSplit = vi.fn()
    render(
      <WorkbenchSplitDivider
        surfaceRef={{ current: surface }}
        ratio={0.5}
        minimumRatio={0.32}
        clampRatio={value => Math.max(0.32, Math.min(0.68, value))}
        onRatioChange={onRatioChange}
        onMergeSplit={onMergeSplit}
      />,
    )
    const divider = screen.getByRole('separator', { name: '调整分屏比例' })
    const capsule = screen.getByRole('button', { name: '合并分屏' })

    // 1. 直接拖动胶囊调整分屏比例，松手后不误触合并分屏。
    fireEvent.pointerDown(capsule, { button: 0, pointerId: 12, clientX: 600 })
    fireEvent.pointerMove(divider, { pointerId: 12, clientX: 660 })
    expect(document.body.dataset.workbenchResizing).toBe('true')
    fireEvent.pointerUp(divider, { pointerId: 12, clientX: 660 })
    fireEvent.click(capsule)
    expect(document.body.dataset.workbenchResizing).toBeUndefined()
    expect(onRatioChange).toHaveBeenCalledWith(0.56)
    expect(onMergeSplit).not.toHaveBeenCalled()

    // 2. 不拖动仅轻点胶囊时合并分屏。
    fireEvent.pointerDown(capsule, { button: 0, pointerId: 13, clientX: 600 })
    fireEvent.pointerUp(divider, { pointerId: 13, clientX: 600 })
    fireEvent.click(capsule)
    expect(onMergeSplit).toHaveBeenCalledTimes(1)

    // 3. 双击分隔线轨道恢复等宽，双击胶囊不触发重置。
    onRatioChange.mockClear()
    fireEvent.doubleClick(capsule)
    expect(onRatioChange).not.toHaveBeenCalled()
    fireEvent.doubleClick(divider)
    expect(onRatioChange).toHaveBeenCalledWith(0.5)
  })
})
