// @vitest-environment jsdom

/**
 * 回归验证上下文压缩卡片动画、原生浏览器右侧避让计算与右侧浮岛顶栏快捷新建按钮。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpMessageList } from '../src/renderer/src/features/acp/AcpMessageList.tsx'
import {
  computeSafeBrowserBounds,
  isWorkbenchBlockingBrowser,
} from '../src/renderer/src/features/browser/browser-layout-bounds.ts'
import { CompactionCard } from '../src/renderer/src/features/conversation/CompactionCard.tsx'

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  document.body.removeAttribute('data-workbench-dragging')
  document.body.removeAttribute('data-workbench-resizing')
})

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  }
}

describe('上下文压缩卡片动画与状态反馈', () => {
  it('运行态展示进度动效与状态标记，完成后支持展开与收起压缩摘要', () => {
    const view = render(
      <CompactionCard commandId="compact-1" status="running" summary="正在压缩…" details={null} />,
    )
    const card = view.container.querySelector('[data-compaction-card="true"]')
    expect(card?.getAttribute('data-state')).toBe('running')
    expect(card?.getAttribute('aria-busy')).toBe('true')
    expect(screen.getByText('正在压缩…')).toBeTruthy()
    expect(screen.getByText('压缩中')).toBeTruthy()

    view.rerender(
      <CompactionCard
        commandId="compact-1"
        status="success"
        summary="已压缩 12 条历史记录（约 4800 tokens）"
        details="保留摘要：已完成重构并验证。"
      />,
    )
    expect(card?.getAttribute('data-state')).toBe('success')
    expect(screen.queryByText('压缩中')).toBeNull()
    const toggle = screen.getByRole('button', { name: /已压缩 12 条历史记录/u })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('保留摘要：已完成重构并验证。')).toBeTruthy()
  })

  it('ACP 会话执行 /compact 时渲染进行中的上下文压缩卡片而非普通等待行', () => {
    render(
      <AcpMessageList
        sessionKey="s-compact"
        items={[{ kind: 'user', id: 'u1', text: '/compact 保留关键结论', createdAt: 1 }]}
        projectCwd="E:\\Projects\\MyDeepSeekHarness"
        running
        visible
      />,
    )
    const card = document.querySelector('[data-compaction-card="true"]')
    expect(card).toBeTruthy()
    expect(card?.getAttribute('data-state')).toBe('running')
    expect(screen.getByText('正在压缩会话上下文…')).toBeTruthy()
  })
})

describe('内置浏览器右侧浮岛与分隔胶囊避让边界', () => {
  it('拖动左右侧栏分隔条（data-panel-resizing=true）时原生视图立即让出画面', () => {
    const shell = document.createElement('div')
    shell.className = 'app-shell'
    const viewport = document.createElement('div')
    viewport.className = 'browser-viewport'
    shell.appendChild(viewport)
    document.body.appendChild(shell)

    expect(isWorkbenchBlockingBrowser(viewport)).toBe(false)
    shell.dataset.panelResizing = 'true'
    expect(isWorkbenchBlockingBrowser(viewport)).toBe(true)
  })

  it('右侧展开/收起胶囊显现时自动内缩浏览器右边界，避免 WebContentsView 裁切胶囊', () => {
    const shell = document.createElement('div')
    shell.className = 'app-shell'
    shell.dataset.panelCapsulesPersistent = 'true'
    const divider = document.createElement('div')
    divider.className = 'panel-divider panel-divider--information'
    const capsule = document.createElement('button')
    capsule.className = 'panel-divider__capsule'
    capsule.style.opacity = '1'
    capsule.getClientRects = () => [makeRect(1256, 360, 22, 48)] as unknown as DOMRectList
    capsule.getBoundingClientRect = () => makeRect(1256, 360, 22, 48)
    divider.appendChild(capsule)
    shell.appendChild(divider)
    document.body.appendChild(shell)

    const viewportRect = makeRect(260, 88, 1012, 700)
    const bounds = computeSafeBrowserBounds(viewportRect)
    expect(bounds.x).toBe(260)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(1254)
    expect(bounds.height).toBe(700)
  })

  it('分屏中央缝隙的合并分屏胶囊显现时自动内缩相邻浏览器窗格的内侧边界', () => {
    const shell = document.createElement('div')
    shell.className = 'app-shell'
    shell.dataset.panelCapsulesPersistent = 'true'
    const divider = document.createElement('div')
    divider.className = 'workbench-divider'
    const capsule = document.createElement('button')
    capsule.className = 'panel-divider__capsule workbench-divider__capsule'
    capsule.style.opacity = '1'
    capsule.getClientRects = () => [makeRect(749, 360, 22, 48)] as unknown as DOMRectList
    capsule.getBoundingClientRect = () => makeRect(749, 360, 22, 48)
    divider.appendChild(capsule)
    shell.appendChild(divider)
    document.body.appendChild(shell)

    // 浏览器位于右侧分屏窗格：左缘退让到胶囊右侧外。
    const rightPaneBounds = computeSafeBrowserBounds(makeRect(764, 88, 500, 700))
    expect(rightPaneBounds.x).toBeGreaterThanOrEqual(773)

    // 浏览器位于左侧分屏窗格：右缘退让到胶囊左侧外。
    const leftPaneBounds = computeSafeBrowserBounds(makeRect(260, 88, 496, 700))
    expect(leftPaneBounds.x + leftPaneBounds.width).toBeLessThanOrEqual(747)
  })

  it('右侧浮岛可见时严禁浏览器右边界越过右侧浮岛左缘', () => {
    const info = document.createElement('aside')
    info.className = 'info-island'
    info.style.opacity = '1'
    info.getClientRects = () => [makeRect(1010, 88, 260, 700)] as unknown as DOMRectList
    info.getBoundingClientRect = () => makeRect(1010, 88, 260, 700)
    document.body.appendChild(info)

    const viewportRect = makeRect(260, 88, 820, 700)
    const bounds = computeSafeBrowserBounds(viewportRect)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(1009)
  })

  it('无活动胶囊与重叠侧栏时保留完整浏览器视口矩形', () => {
    vi.restoreAllMocks()
    const viewportRect = makeRect(260, 88, 720, 680)
    const bounds = computeSafeBrowserBounds(viewportRect)
    expect(bounds).toEqual({ x: 260, y: 88, width: 720, height: 680 })
  })
})
