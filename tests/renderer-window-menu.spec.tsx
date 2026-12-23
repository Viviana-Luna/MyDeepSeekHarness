// @vitest-environment jsdom
/**
 * 左上角应用菜单式窗口控制组件单元测试：
 * 校验 macOS 与 Windows 均渲染开关菜单、按系统显示快捷键提示、点击展开菜单项及窗口状态实时同步。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopWindowAction, DesktopWindowState } from '../src/shared/window.ts'
import {
  WindowMenuButton,
  WindowStateSync,
} from '../src/renderer/src/features/window/WindowControls.tsx'

describe('WindowMenuButton', () => {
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

  it('在 macOS 平台上渲染左上角窗口菜单按钮并展示 macOS 快捷键提示', async () => {
    document.documentElement.dataset.platform = 'darwin'
    const onCreateTab = vi.fn()
    const onOpenOverview = vi.fn()
    const onOpenSettings = vi.fn()
    render(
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
      />,
    )
    const trigger = screen.getByRole('button', { name: '窗口菜单' })
    fireEvent.click(trigger)
    expect((await screen.findByRole('menuitem', { name: '新聊天' })).textContent).toContain('⌘T')
    expect(screen.getByRole('menuitem', { name: '平铺选择标签' }).textContent).toContain('⇧⌘O')
    expect(screen.getByRole('menuitem', { name: '进入全屏' }).textContent).toContain('⌃⌘F')
    expect(screen.getByRole('menuitem', { name: '应用设置' }).textContent).toContain('⌘,')
    expect(screen.getByRole('menuitem', { name: '关闭窗口' }).textContent).toContain('⇧⌘W')
    fireEvent.click(screen.getByRole('menuitem', { name: '应用设置' }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('在 Windows 平台展开应用菜单并派发全屏、最大化、最小化、设置与关闭动作', async () => {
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
        <WindowMenuButton onOpenSettings={onOpenSettings} />
      </>,
    )

    const trigger = screen.getByRole('button', { name: '窗口菜单' })
    expect(trigger.getAttribute('title')).toBe('窗口开关菜单')
    expect(trigger.querySelector('svg.window-menu-trigger__glyph')).not.toBeNull()
    await waitFor(() => {
      expect(document.documentElement.dataset.windowMaximized).toBe('false')
      expect(document.documentElement.dataset.windowFullscreen).toBe('false')
      expect(document.documentElement.dataset.windowSquare).toBe('false')
      expect(document.documentElement.style.getPropertyValue('--window-clip-radius')).toBe('18px')
      expect(document.documentElement.style.getPropertyValue('--window-outline-radius')).toBe(
        '18px',
      )
    })

    fireEvent.click(trigger)
    expect(await screen.findByRole('menu', { name: '窗口菜单' })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: '进入全屏' }))
    expect(actions).toEqual(['toggle-fullscreen'])

    listenerRef.current?.({ ...baseState, maximized: true, fullscreen: true, cornerRadius: 0 })
    expect(document.documentElement.dataset.windowFullscreen).toBe('true')
    expect(document.documentElement.dataset.windowSquare).toBe('true')
    expect(document.documentElement.style.getPropertyValue('--window-outline-radius')).toBe('0px')
    fireEvent.click(trigger)
    expect(await screen.findByRole('menuitem', { name: '退出全屏' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '还原窗口' })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitem', { name: '应用设置' }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)

    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: '最小化窗口' }))
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: '关闭窗口' }))
    expect(actions).toEqual(['toggle-fullscreen', 'minimize', 'close'])
  })

  it('将新建标签与平铺选择标签收口进左上角开关菜单并遵守禁用态', async () => {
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

    const trigger = screen.getByRole('button', { name: '窗口菜单' })
    fireEvent.click(trigger)
    const sessionItem = (await screen.findByRole('menuitem', {
      name: '新聊天',
    })) as HTMLButtonElement
    const terminalItem = screen.getByRole('menuitem', {
      name: '新终端',
    }) as HTMLButtonElement
    const overviewItem = screen.getByRole('menuitem', { name: '平铺选择标签' }) as HTMLButtonElement
    const closeItem = screen.getByRole('menuitem', { name: '关闭窗口' }) as HTMLButtonElement
    expect(sessionItem.textContent).toContain('Ctrl+T')
    expect(terminalItem.disabled).toBe(true)
    expect(overviewItem.disabled).toBe(true)
    expect(overviewItem.textContent).toContain('Ctrl+Shift+O')
    expect(closeItem.textContent).toContain('Alt+F4')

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

  it('悬停左上角开关按钮满 1 秒自动展开弹窗，移入弹窗保活，移出后收起，提前移开取消展开', () => {
    vi.useFakeTimers()
    try {
      render(<WindowMenuButton />)
      const trigger = screen.getByRole('button', { name: '窗口菜单' })

      // 触摸指针不触发悬停展开。
      fireEvent.pointerEnter(trigger, { pointerType: 'touch' })
      act(() => {
        vi.advanceTimersByTime(1_200)
      })
      expect(screen.queryByRole('menu', { name: '窗口菜单' })).toBeNull()

      // 悬停不足 1 秒提前移开，不展开弹窗。
      fireEvent.pointerEnter(trigger, { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(700)
      })
      fireEvent.pointerLeave(trigger, { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(screen.queryByRole('menu', { name: '窗口菜单' })).toBeNull()

      // 持续悬停满 1 秒自动展开，且展开后隐藏原生 title 提示避免遮挡弹窗。
      fireEvent.pointerEnter(trigger, { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(999)
      })
      expect(screen.queryByRole('menu', { name: '窗口菜单' })).toBeNull()
      act(() => {
        vi.advanceTimersByTime(1)
      })
      const menu = screen.getByRole('menu', { name: '窗口菜单' })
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
      expect(screen.getByRole('menu', { name: '窗口菜单' })).toBeTruthy()

      fireEvent.pointerLeave(menu, { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(260)
      })
      expect(screen.queryByRole('menu', { name: '窗口菜单' })).toBeNull()

      // 点击展开的弹窗不因光标移出按钮而自动关闭。
      fireEvent.click(trigger)
      expect(screen.getByRole('menu', { name: '窗口菜单' })).toBeTruthy()
      fireEvent.pointerLeave(trigger, { pointerType: 'mouse' })
      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(screen.getByRole('menu', { name: '窗口菜单' })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})
