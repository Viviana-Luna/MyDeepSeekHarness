// @vitest-environment jsdom
/**
 * 顶栏平台窗口控制胶囊与窗口几何状态同步单元测试：
 * 校验 Windows 右上角液态玻璃三键胶囊与 26px 矢量裁剪/外轮廓同步、macOS 收起态红绿灯透明占位，
 * 以及工作台不再渲染已移除的左上角菜单按钮或平铺选择标签按钮。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopWindowAction, DesktopWindowState } from '../src/shared/window.ts'
import {
  MacTrafficLightCapsule,
  WindowControlsCapsule,
} from '../src/renderer/src/features/window/WindowChromeCapsules.tsx'
import { WindowStateSync } from '../src/renderer/src/features/window/WindowControls.tsx'
import { SpaceSectionHeader } from '../src/renderer/src/pages/workspace/components/leftpanel/chat-leftpanel/ProjectSessionList.tsx'

describe('顶栏平台窗口控制胶囊与窗口状态同步', () => {
  const originalPlatform = document.documentElement.dataset.platform
  const originalDesktop = window.dshDesktop

  beforeEach(() => {
    document.documentElement.dataset.platform = 'win32'
  })

  afterEach(() => {
    cleanup()
    if (originalPlatform === undefined) delete document.documentElement.dataset.platform
    else document.documentElement.dataset.platform = originalPlatform
    if (originalDesktop === undefined) delete window.dshDesktop
    else window.dshDesktop = originalDesktop
    vi.restoreAllMocks()
  })

  it('在 macOS 平台上渲染收起态红绿灯避让占位并隐藏 Windows 三键胶囊', () => {
    document.documentElement.dataset.platform = 'darwin'
    render(
      <>
        <MacTrafficLightCapsule navigationCollapsed />
        <WindowControlsCapsule />
      </>,
    )
    expect(document.querySelector('[data-mac-traffic-light-capsule="true"]')).not.toBeNull()
    expect(document.querySelector('[data-window-controls-capsule="true"]')).toBeNull()
    expect(document.querySelector('[data-window-menu-trigger="true"]')).toBeNull()
  })

  it('在 Windows 平台通过右上角液态玻璃胶囊派发最小化、最大化/退出全屏与关闭动作并同步 26px 圆角', async () => {
    const actions: DesktopWindowAction[] = []
    const listenerRef: { current: ((state: DesktopWindowState) => void) | null } = {
      current: null,
    }
    const baseState: DesktopWindowState = {
      platform: 'win32',
      maximized: false,
      maximizable: true,
      minimizable: true,
      fullscreen: false,
      canvasComposition: 'acrylic',
      cornerRadius: 26,
    }
    window.dshDesktop = {
      window: {
        read: vi.fn(async () => baseState),
        act: vi.fn(async (action: DesktopWindowAction) => {
          actions.push(action)
        }),
        onChanged: vi.fn((cb: (state: DesktopWindowState) => void) => {
          listenerRef.current = cb
          return () => {
            listenerRef.current = null
          }
        }),
      },
    } as never

    render(
      <>
        <WindowStateSync />
        <MacTrafficLightCapsule navigationCollapsed />
        <WindowControlsCapsule />
      </>,
    )

    expect(document.querySelector('[data-mac-traffic-light-capsule="true"]')).toBeNull()
    expect(document.querySelector('[data-window-menu-trigger="true"]')).toBeNull()
    await waitFor(() => {
      expect(document.documentElement.dataset.windowMaximized).toBe('false')
      expect(document.documentElement.dataset.windowFullscreen).toBe('false')
      expect(document.documentElement.dataset.windowSquare).toBe('false')
      expect(document.documentElement.style.getPropertyValue('--window-clip-radius')).toBe('26px')
      expect(document.documentElement.style.getPropertyValue('--window-outline-radius')).toBe(
        '26px',
      )
    })

    fireEvent.click(screen.getByRole('button', { name: '最小化窗口' }))
    fireEvent.click(screen.getByRole('button', { name: '最大化窗口' }))
    fireEvent.click(screen.getByRole('button', { name: '关闭窗口' }))
    expect(actions).toEqual(['minimize', 'toggle-maximize', 'close'])

    act(() => {
      listenerRef.current?.({ ...baseState, maximized: true, fullscreen: false, cornerRadius: 0 })
    })
    expect(screen.getByRole('button', { name: '还原窗口' })).toBeTruthy()

    act(() => {
      listenerRef.current?.({ ...baseState, maximized: true, fullscreen: true, cornerRadius: 0 })
    })
    expect(document.documentElement.dataset.windowFullscreen).toBe('true')
    expect(document.documentElement.dataset.windowSquare).toBe('true')
    expect(document.documentElement.style.getPropertyValue('--window-outline-radius')).toBe('0px')
    fireEvent.click(screen.getByRole('button', { name: '退出全屏' }))
    expect(actions).toEqual(['minimize', 'toggle-maximize', 'close', 'toggle-fullscreen'])
  })

  it('会话行头部仅渲染更多操作与新建聊天按钮，不再渲染平铺选择标签按钮', () => {
    const anchorRef = createRef<HTMLButtonElement>()
    const onCreateSession = vi.fn()
    render(
      <SpaceSectionHeader
        spaceKind="work"
        headerTitle="会话"
        spaceName="测试项目"
        createLabel="新建聊天"
        menuOpen={false}
        anchorRef={anchorRef}
        onToggleMenu={vi.fn()}
        onCreateSession={onCreateSession}
      />,
    )

    expect(screen.queryByRole('button', { name: '平铺选择标签' })).toBeNull()
    expect(document.querySelector('[data-tab-overview-trigger="true"]')).toBeNull()
    const createButton = screen.getByRole('button', { name: '新建聊天' }) as HTMLButtonElement
    fireEvent.click(createButton)
    expect(onCreateSession).toHaveBeenCalledTimes(1)
  })

  it('macOS 红绿灯避让占位不绘制胶囊描边、圆角、底色或毛玻璃', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'src/renderer/src/styles/window-controls.css'),
      'utf8',
    )
    const rule = css.match(/\.mac-traffic-light-capsule\s*\{[^}]*\}/u)?.[0] ?? ''
    expect(rule).toContain('width: 72px;')
    expect(rule).toContain('height: 32px;')
    expect(rule).toContain('border: 0;')
    expect(rule).toContain('background: transparent;')
    expect(rule).not.toContain('border-radius')
    expect(rule).not.toContain('backdrop-filter')
    expect(css).not.toMatch(/\.window-controls-capsule,\s*\.mac-traffic-light-capsule/u)
  })
})
