// @vitest-environment jsdom
/**
 * 项目文件图片查看器缩放与交互单元测试（运行在 Vitest jsdom 环境）：
 * 覆盖自适应窗口倍率算法、触控板双指捏合与 Ctrl/Cmd+滚轮定点缩放、按钮步进、
 * 1:1 原始尺寸与适应窗口切换、双击缩放、键盘快捷键以及切换图片时的状态重置。
 * 每次用例结束后回收 DOM 与模块 mock。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileViewer } from '../src/renderer/src/features/files/FileViewer.tsx'
import {
  IMAGE_ZOOM_MAX,
  IMAGE_ZOOM_MIN,
  clampImageZoom,
  computeFitImageZoom,
  computeWheelImageZoom,
  formatImageZoomPercent,
  stepImageZoom,
} from '../src/renderer/src/features/files/image-zoom-math.ts'
import type { ProjectImageFile } from '../src/renderer/src/features/project-workspace/project-types.ts'
import { buildFileTreeWorkspace } from './renderer-project-tools-fixtures.ts'

const viewerMocks = vi.hoisted(() => ({
  useProjectWorkspace: vi.fn(),
  useWorkspaceTabs: vi.fn<() => unknown>(() => null),
  selectedProject: vi.fn(() => undefined as { id: string; projectAccessId?: string } | undefined),
  setView: vi.fn(),
}))

vi.mock('../src/renderer/src/features/project-workspace/ProjectWorkspaceProvider.tsx', () => ({
  useProjectWorkspace: viewerMocks.useProjectWorkspace,
  useOptionalProjectWorkspace: () => null,
}))

vi.mock('../src/renderer/src/features/workspace-tabs/WorkspaceTabsProvider.tsx', () => ({
  useWorkspaceTabs: viewerMocks.useWorkspaceTabs,
}))

vi.mock('../src/renderer/src/hooks/useWorkspace.ts', () => ({
  useWorkspaceStore: () => ({
    selectedProject: viewerMocks.selectedProject,
    setView: viewerMocks.setView,
  }),
}))

function createImageFile(
  relativePath = 'assets/hero.png',
  byteLength = 2_231_884,
): ProjectImageFile {
  return {
    kind: 'image',
    relativePath,
    mediaType: 'image/png',
    byteLength,
    base64:
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  }
}

function mockElementDimensions(
  element: HTMLElement,
  dimensions: {
    clientWidth?: number
    clientHeight?: number
    naturalWidth?: number
    naturalHeight?: number
  },
): void {
  if (dimensions.clientWidth !== undefined) {
    Object.defineProperty(element, 'clientWidth', {
      configurable: true,
      value: dimensions.clientWidth,
    })
  }
  if (dimensions.clientHeight !== undefined) {
    Object.defineProperty(element, 'clientHeight', {
      configurable: true,
      value: dimensions.clientHeight,
    })
  }
  if (dimensions.naturalWidth !== undefined) {
    Object.defineProperty(element, 'naturalWidth', {
      configurable: true,
      value: dimensions.naturalWidth,
    })
  }
  if (dimensions.naturalHeight !== undefined) {
    Object.defineProperty(element, 'naturalHeight', {
      configurable: true,
      value: dimensions.naturalHeight,
    })
  }
}

afterEach(() => {
  cleanup()
  viewerMocks.useProjectWorkspace.mockReset()
  viewerMocks.useWorkspaceTabs.mockReset().mockReturnValue(null)
  viewerMocks.selectedProject.mockReset().mockReturnValue(undefined)
  viewerMocks.setView.mockReset()
})

describe('图片缩放数学工具', () => {
  it('大图按可用画布等比自适应缩小，小图默认保持 100% 不虚放', () => {
    expect(
      computeFitImageZoom({ width: 2000, height: 1000 }, { width: 1048, height: 848 }, 24),
    ).toBeCloseTo(0.5, 4)
    expect(computeFitImageZoom({ width: 320, height: 240 }, { width: 1048, height: 848 }, 24)).toBe(
      1,
    )
    expect(clampImageZoom(0)).toBe(1)
    expect(clampImageZoom(99)).toBe(IMAGE_ZOOM_MAX)
    expect(clampImageZoom(0.001)).toBe(IMAGE_ZOOM_MIN)
  })

  it('档位步进与滚轮/捏合缩放方向正确且受上下限约束', () => {
    expect(stepImageZoom(0.5, 1)).toBe(0.67)
    expect(stepImageZoom(1, -1)).toBe(0.75)
    expect(stepImageZoom(IMAGE_ZOOM_MAX, 1)).toBe(IMAGE_ZOOM_MAX)
    expect(stepImageZoom(IMAGE_ZOOM_MIN, -1)).toBe(IMAGE_ZOOM_MIN)

    expect(computeWheelImageZoom(1, -10)).toBeGreaterThan(1)
    expect(computeWheelImageZoom(1, 10)).toBeLessThan(1)
    expect(computeWheelImageZoom(1, -120)).toBeGreaterThan(1)
    expect(computeWheelImageZoom(1, 120)).toBeLessThan(1)
    expect(formatImageZoomPercent(0.524)).toBe('52%')
  })
})

describe('FileViewer 图片查看器缩放与交互', () => {
  it('默认自适应窗口显示大图，支持按钮、双指捏合、Cmd+滚轮、双击与快捷键缩放并在切图后重置', () => {
    const firstImage = createImageFile('assets/banner.png', 2_231_884)
    viewerMocks.useProjectWorkspace.mockReturnValue(
      buildFileTreeWorkspace({ selectedFile: firstImage }),
    )

    const view = render(<FileViewer />)
    const canvas = screen.getByRole('region', { name: '图片画布：assets/banner.png' })
    const img = screen.getByRole('img', { name: 'assets/banner.png' })

    // 模拟 1048×648 视口与 2000×1200 大图加载，可用区 1000×600 -> fitScale = 50%
    mockElementDimensions(canvas, { clientWidth: 1048, clientHeight: 648 })
    mockElementDimensions(img, { naturalWidth: 2000, naturalHeight: 1200 })
    fireEvent.load(img)

    expect(screen.getByText(/2000 × 1200 · image\/png · 2,231,884 bytes/u)).toBeTruthy()
    expect(canvas.getAttribute('data-zoom-mode')).toBe('fit')
    expect(canvas.getAttribute('data-zoom-percent')).toBe('50')
    expect(canvas.getAttribute('data-pan-ready')).toBe('false')
    expect(img.style.width).toBe('1000px')
    expect(img.style.height).toBe('600px')
    expect(screen.getByRole('button', { name: '适应窗口' }).getAttribute('aria-pressed')).toBe(
      'true',
    )

    // 点击 1:1 切到 100% 原始尺寸，超过视口后允许拖拽平移
    fireEvent.click(screen.getByRole('button', { name: '查看 100% 原始尺寸' }))
    expect(canvas.getAttribute('data-zoom-mode')).toBe('custom')
    expect(canvas.getAttribute('data-zoom-percent')).toBe('100')
    expect(canvas.getAttribute('data-pan-ready')).toBe('true')
    expect(img.style.width).toBe('2000px')
    expect(img.style.height).toBe('1200px')

    // 点击放大按钮步进至 125%
    fireEvent.click(screen.getByRole('button', { name: '放大图片' }))
    expect(canvas.getAttribute('data-zoom-percent')).toBe('125')
    expect(img.style.width).toBe('2500px')

    // 点击缩小按钮回到 100%
    fireEvent.click(screen.getByRole('button', { name: '缩小图片' }))
    expect(canvas.getAttribute('data-zoom-percent')).toBe('100')

    // 普通滚轮不应被拦截，保证用户仍可正常上下/左右滑动
    const plainWheel = new WheelEvent('wheel', { deltaY: -100, cancelable: true })
    fireEvent(canvas, plainWheel)
    expect(plainWheel.defaultPrevented).toBe(false)
    expect(canvas.getAttribute('data-zoom-percent')).toBe('100')

    // 触控板双指捏合（ctrlKey: true）应拦截默认行为并平滑放大
    const pinchWheel = new WheelEvent('wheel', { deltaY: -15, ctrlKey: true, cancelable: true })
    fireEvent(canvas, pinchWheel)
    expect(pinchWheel.defaultPrevented).toBe(true)
    expect(Number(canvas.getAttribute('data-zoom-percent'))).toBeGreaterThan(100)

    // Cmd+滚轮（metaKey: true）向下应缩小
    const zoomedBeforeMeta = Number(canvas.getAttribute('data-zoom-percent'))
    const metaWheel = new WheelEvent('wheel', { deltaY: 120, metaKey: true, cancelable: true })
    fireEvent(canvas, metaWheel)
    expect(metaWheel.defaultPrevented).toBe(true)
    expect(Number(canvas.getAttribute('data-zoom-percent'))).toBeLessThan(zoomedBeforeMeta)

    // 键盘 0 恢复适应窗口，双击图片再切回 100%
    fireEvent.keyDown(canvas, { key: '0' })
    expect(canvas.getAttribute('data-zoom-mode')).toBe('fit')
    expect(canvas.getAttribute('data-zoom-percent')).toBe('50')

    fireEvent.doubleClick(img)
    expect(canvas.getAttribute('data-zoom-mode')).toBe('custom')
    expect(canvas.getAttribute('data-zoom-percent')).toBe('100')

    // 键盘 + / - 响应步进缩放
    fireEvent.keyDown(canvas, { key: '+' })
    expect(canvas.getAttribute('data-zoom-percent')).toBe('125')
    fireEvent.keyDown(canvas, { key: '-' })
    expect(canvas.getAttribute('data-zoom-percent')).toBe('100')

    // 切换到另一张图片时，缩放模式自动重置回 fit
    const secondImage = createImageFile('assets/icon.png', 4096)
    viewerMocks.useProjectWorkspace.mockReturnValue(
      buildFileTreeWorkspace({ selectedFile: secondImage }),
    )
    view.rerender(<FileViewer />)
    const nextCanvas = screen.getByRole('region', { name: '图片画布：assets/icon.png' })
    expect(nextCanvas.getAttribute('data-zoom-mode')).toBe('fit')
  })
})
