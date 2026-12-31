// @vitest-environment jsdom
/**
 * 浮岛与分屏分隔线交互单元测试（运行在 Vitest jsdom 环境）：
 * 校验侧栏胶囊拖拽与点击消歧、输入区高度及交汇柄双轴调节、拖拽中 CSS 变量节流预览，
 * 以及工作台分屏分隔线的拖拽、轻点合并与双击复位。
 * 全局媒体查询与指针捕获替身在 `afterEach` 中还原。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const workspaceStub = vi.hoisted(() => ({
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
  useWorkspaceSnapshot: () => workspaceStub.snapshot,
  useWorkspaceStore: () => workspaceStub.store,
}))

import { WorkbenchSplitDivider } from '../src/renderer/src/features/workspace-tabs/WorkbenchSplitDivider.tsx'
import {
  ComposerDivider,
  PanelDividers,
} from '../src/renderer/src/pages/workspace/components/PanelDividers.tsx'

interface DragGesture {
  readonly downTarget: HTMLElement
  readonly moveTarget: HTMLElement
  readonly pointerId: number
  readonly start: { readonly clientX?: number; readonly clientY?: number }
  readonly end?: { readonly clientX?: number; readonly clientY?: number }
}

function runPointerGesture(gesture: DragGesture) {
  fireEvent.pointerDown(gesture.downTarget, {
    button: 0,
    pointerId: gesture.pointerId,
    ...gesture.start,
  })
  if (gesture.end) {
    fireEvent.pointerMove(gesture.moveTarget, {
      pointerId: gesture.pointerId,
      ...gesture.end,
    })
  }
  fireEvent.pointerUp(gesture.moveTarget, {
    pointerId: gesture.pointerId,
    ...(gesture.end ?? gesture.start),
  })
}

function createSplitSurface(width: number, left = 100): HTMLDivElement {
  const surface = document.createElement('div')
  surface.getBoundingClientRect = () => ({
    x: left,
    y: 0,
    left,
    top: 0,
    right: left + width,
    bottom: 800,
    width,
    height: 800,
    toJSON: () => ({}),
  })
  return surface
}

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
  // jsdom 未实现 Pointer Capture API，此处挂载最小替身以驱动拖拽分支。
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
  it('直接拖动胶囊可调整宽度且松手后的 click 不会误触发收起', () => {
    render(<PanelDividers />)
    const divider = screen.getByRole('separator', { name: '调整项目面板宽度' })
    const capsule = screen.getByRole('button', { name: '收起项目面板' })

    fireEvent.pointerDown(capsule, { button: 0, pointerId: 7, clientX: 260 })
    expect(divider.classList.contains('is-resizing')).toBe(true)
    fireEvent.pointerMove(divider, { pointerId: 7, clientX: 296 })
    fireEvent.pointerUp(divider, { pointerId: 7, clientX: 296 })
    expect(divider.classList.contains('is-resizing')).toBe(false)
    fireEvent.click(capsule)

    expect(workspaceStub.store.resizeNavigation).toHaveBeenCalledWith(296)
    expect(workspaceStub.store.toggleNavigation).not.toHaveBeenCalled()
  })

  it('未发生位移的胶囊点击正常切换项目面板展开与收起', () => {
    render(<PanelDividers />)
    const divider = screen.getByRole('separator', { name: '调整项目面板宽度' })
    const capsule = screen.getByRole('button', { name: '收起项目面板' })

    runPointerGesture({
      downTarget: capsule,
      moveTarget: divider,
      pointerId: 6,
      start: { clientX: 260 },
    })
    fireEvent.click(capsule)

    expect(workspaceStub.store.toggleNavigation).toHaveBeenCalledTimes(1)
    expect(workspaceStub.store.resizeNavigation).not.toHaveBeenCalled()
  })

  it('从轨道空白区拖拽结束后，后续点击胶囊仍正常触发展开或收起', () => {
    render(<PanelDividers />)
    const divider = screen.getByRole('separator', { name: '调整项目面板宽度' })
    const capsule = screen.getByRole('button', { name: '收起项目面板' })

    runPointerGesture({
      downTarget: divider,
      moveTarget: divider,
      pointerId: 8,
      start: { clientX: 260 },
      end: { clientX: 286 },
    })
    fireEvent.click(capsule)

    expect(workspaceStub.store.resizeNavigation).toHaveBeenCalledWith(286)
    expect(workspaceStub.store.toggleNavigation).toHaveBeenCalledTimes(1)
  })

  it('输入区分隔线可单独调高，右下交汇柄可同步调节右栏宽度与输入区高度', () => {
    render(
      <>
        <PanelDividers />
        <ComposerDivider />
      </>,
    )
    const composerDivider = screen.getByRole('separator', { name: '调整输入区高度' })
    const cornerHandle = screen.getByRole('button', { name: '同时调整右侧浮岛宽度和输入区高度' })

    runPointerGesture({
      downTarget: composerDivider,
      moveTarget: composerDivider,
      pointerId: 9,
      start: { clientY: 700 },
      end: { clientY: 660 },
    })

    runPointerGesture({
      downTarget: cornerHandle,
      moveTarget: cornerHandle,
      pointerId: 10,
      start: { clientX: 900, clientY: 650 },
      end: { clientX: 870, clientY: 620 },
    })

    expect(workspaceStub.store.resizeComposer).toHaveBeenCalledWith(152)
    expect(workspaceStub.store.resizeInformation).toHaveBeenCalledWith(290)
    expect(workspaceStub.store.resizeComposer).toHaveBeenCalledWith(142)
  })

  it('拖拽期间通过 rAF 仅更新 app-shell 的 CSS 变量，松手时再提交一次 Store 变更', () => {
    const queuedFrames: FrameRequestCallback[] = []
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn((callback: FrameRequestCallback) => {
        queuedFrames.push(callback)
        return queuedFrames.length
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
    expect(workspaceStub.store.resizeNavigation).not.toHaveBeenCalled()

    for (const run of queuedFrames.splice(0)) {
      run(16)
    }
    expect(shell.style.getPropertyValue('--navigation-drag-width')).toBe('304px')
    expect(workspaceStub.store.resizeNavigation).not.toHaveBeenCalled()

    fireEvent.pointerUp(divider, { pointerId: 11, clientX: 304 })
    expect(shell.dataset.panelResizing).toBeUndefined()
    expect(shell.style.getPropertyValue('--navigation-drag-width')).toBe('')
    expect(workspaceStub.store.resizeNavigation).toHaveBeenCalledTimes(1)
    expect(workspaceStub.store.resizeNavigation).toHaveBeenCalledWith(304)
  })

  it('分屏分隔线支持拖动胶囊调比例不误合并、轻点合并以及双击轨道恢复等宽', () => {
    const surface = createSplitSurface(1000, 100)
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

    fireEvent.pointerDown(capsule, { button: 0, pointerId: 12, clientX: 600 })
    fireEvent.pointerMove(divider, { pointerId: 12, clientX: 660 })
    expect(document.body.dataset.workbenchResizing).toBe('true')
    fireEvent.pointerUp(divider, { pointerId: 12, clientX: 660 })
    fireEvent.click(capsule)

    expect(document.body.dataset.workbenchResizing).toBeUndefined()
    expect(onRatioChange).toHaveBeenCalledWith(0.56)
    expect(onMergeSplit).not.toHaveBeenCalled()

    runPointerGesture({
      downTarget: capsule,
      moveTarget: divider,
      pointerId: 13,
      start: { clientX: 600 },
    })
    fireEvent.click(capsule)
    expect(onMergeSplit).toHaveBeenCalledTimes(1)

    onRatioChange.mockClear()
    fireEvent.doubleClick(capsule)
    expect(onRatioChange).not.toHaveBeenCalled()
    fireEvent.doubleClick(divider)
    expect(onRatioChange).toHaveBeenCalledWith(0.5)
  })
})
