// @vitest-environment jsdom
/**
 * 工作台左上角快捷菜单与顶栏平台窗口控制胶囊单元测试：
 * 校验 macOS / Windows 工作台菜单项精简（移除已独立放出的三键）、快捷键提示、悬停展开行为，
 * 以及 Windows 右上角液态玻璃三键胶囊与 macOS 收起态红绿灯胶囊底托渲染与交互。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopWindowAction, DesktopWindowState } from '../src/shared/window.ts'
import {
  MacTrafficLightCapsule,
  WindowControlsCapsule,
} from '../src/renderer/src/features/window/WindowChromeCapsules.tsx'
import {
  WindowMenuButton,
  WindowStateSync,
} from '../src/renderer/src/features/window/WindowControls.tsx'

describe('WindowMenuButton 与顶栏平台窗口控制胶囊', () => {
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

  it('在 macOS 平台上渲染工作台菜单与收起态红绿灯胶囊，并展示 macOS 快捷键提示', async () => {
    document.documentElement.dataset.platform = 'darwin'
    const onCreateTab = vi.fn()
    const onOpenOverview = vi.fn()
    const onOpenSettings = vi.fn()
    render(
      <>
        <MacTrafficLightCapsule navigationCollapsed />
        <WindowControlsCapsule />
        <WindowMenuButton
          tabActions={{
            items: [
              { key: 'session', label: '新聊天', disabled: false },
              { key: 'terminal', label: '新终端', disabled: false },
              { key: 'browser', label: '新浏览器', disabled: false },
            ],
            onCreateTab,
            onOpenOverview,
            overviewDisabled: false,
          }}
          onOpenSettings={onOpenSettings}
        />
      </>,
    )
    expect(document.querySelector('[data-mac-traffic-light-capsule="true"]')).not.toBeNull()
    expect(document.querySelector('[data-window-controls-capsule="true"]')).toBeNull()

    const trigger = screen.getByRole('button', { name: '工作台菜单' })
    fireEvent.click(trigger)
    expect((await screen.findByRole('menuitem', { name: '新聊天' })).textContent).toContain('⌘T')
    expect(screen.getByRole('menuitem', { name: '平铺选择标签' }).textContent).toContain('⇧⌘O')
    expect(screen.getByRole('menuitem', { name: '进入全屏' }).textContent).toContain('⌃⌘F')
    expect(screen.getByRole('menuitem', { name: '应用设置' }).textContent).toContain('⌘,')
    expect(screen.queryByRole('menuitem', { name: '最小化窗口' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '最大化窗口' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '关闭窗口' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: '应用设置' }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('在 Windows 平台通过右上角液态玻璃胶囊派发最小化、最大化/退出全屏与关闭动作', async () => {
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
      cornerRadius: 18,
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

    const onOpenSettings = vi.fn()
    render(
      <>
        <WindowStateSync />
        <MacTrafficLightCapsule navigationCollapsed />
        <WindowControlsCapsule />
        <WindowMenuButton onOpenSettings={onOpenSettings} />
      </>,
    )

    expect(document.querySelector('[data-mac-traffic-light-capsule="true"]')).toBeNull()
    const trigger = screen.getByRole('button', { name: '工作台菜单' })
    expect(trigger.getAttribute('title')).toBe('工作台菜单')
    const glyph = trigger.querySelector('svg.window-menu-trigger__glyph')
    expect(glyph).not.toBeNull()
    expect(glyph?.getAttribute('data-brand-mark')).toBe('whale-tail')
    await waitFor(() => {
      expect(document.documentElement.dataset.windowMaximized).toBe('false')
      expect(document.documentElement.dataset.windowFullscreen).toBe('false')
      expect(document.documentElement.dataset.windowSquare).toBe('false')
      expect(document.documentElement.style.getPropertyValue('--window-clip-radius')).toBe('18px')
      expect(document.documentElement.style.getPropertyValue('--window-outline-radius')).toBe(
        '18px',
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

    fireEvent.click(trigger)
    expect(await screen.findByRole('menu', { name: '工作台菜单' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '退出全屏' })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: '应用设置' }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('将新建标签与平铺选择标签收口进左上角工作台菜单并遵守禁用态', async () => {
    const onCreateTab = vi.fn()
    const onOpenOverview = vi.fn()
    const view = render(
      <WindowMenuButton
        tabActions={{
          items: [
            { key: 'session', label: '新聊天', disabled: false },
            { key: 'terminal', label: '新终端', disabled: true },
            { key: 'browser', label: '新浏览器', disabled: false },
          ],
          onCreateTab,
          onOpenOverview,
          overviewDisabled: true,
        }}
      />,
    )

    const trigger = screen.getByRole('button', { name: '工作台菜单' })
    fireEvent.click(trigger)
    const sessionItem = (await screen.findByRole('menuitem', {
      name: '新聊天',
    })) as HTMLButtonElement
    const terminalItem = screen.getByRole('menuitem', {
      name: '新终端',
    }) as HTMLButtonElement
    const overviewItem = screen.getByRole('menuitem', { name: '平铺选择标签' }) as HTMLButtonElement
    expect(sessionItem.textContent).toContain('Ctrl+T')
    expect(terminalItem.disabled).toBe(true)
    expect(overviewItem.disabled).toBe(true)
    expect(overviewItem.textContent).toContain('Ctrl+Shift+O')

    fireEvent.click(screen.getByRole('menuitem', { name: '新浏览器' }))
    expect(onCreateTab).toHaveBeenCalledWith('browser')

    view.rerender(
      <WindowMenuButton
        tabActions={{
          items: [
            { key: 'session', label: '新聊天', disabled: false },
            { key: 'terminal', label: '新终端', disabled: false },
            { key: 'browser', label: '新浏览器', disabled: false },
          ],
          onCreateTab,
          onOpenOverview,
          overviewDisabled: false,
        }}
      />,
    )
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: '平铺选择标签' }))
    expect(onOpenOverview).toHaveBeenCalledTimes(1)
  })

  it('悬停左上角工作台菜单按钮满 1 秒自动展开弹窗，移入弹窗保活，移出后收起，提前移开取消展开', () => {
    vi.useFakeTimers()
    try {
      render(<WindowMenuButton />)
      const trigger = screen.getByRole('button', { name: '工作台菜单' })

      // 触摸指针不触发悬停展开。
      fireEvent.pointerEnter(trigger, { pointerType: 'touch' })
      act(() => {
        vi.advanceTimersByTime(1_200)
      })
      expect(screen.queryByRole('menu', { name: '工作台菜单' })).toBeNull()

      // 悬停不足 1 秒提前移开，不展开弹窗。
      fireEvent.pointerEnter(trigger, { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(700)
      })
      fireEvent.pointerLeave(trigger, { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(screen.queryByRole('menu', { name: '工作台菜单' })).toBeNull()

      // 持续悬停满 1 秒自动展开，且展开后隐藏原生 title 提示避免遮挡弹窗。
      fireEvent.pointerEnter(trigger, { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(999)
      })
      expect(screen.queryByRole('menu', { name: '工作台菜单' })).toBeNull()
      act(() => {
        vi.advanceTimersByTime(1)
      })
      const menu = screen.getByRole('menu', { name: '工作台菜单' })
      expect(trigger.getAttribute('aria-expanded')).toBe('true')
      expect(trigger.getAttribute('title')).toBeNull()

      // 从按钮移入弹窗期间取消收起，移出弹窗 260ms 后自动收起。
      fireEvent.pointerLeave(trigger, { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(120)
      })
      fireEvent.pointerEnter(menu, { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(400)
      })
      expect(screen.getByRole('menu', { name: '工作台菜单' })).toBeTruthy()

      fireEvent.pointerLeave(menu, { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(260)
      })
      expect(screen.queryByRole('menu', { name: '工作台菜单' })).toBeNull()

      // 点击展开的弹窗不因光标移出按钮而自动关闭。
      fireEvent.click(trigger)
      expect(screen.getByRole('menu', { name: '工作台菜单' })).toBeTruthy()
      fireEvent.pointerLeave(trigger, { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(screen.getByRole('menu', { name: '工作台菜单' })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})
