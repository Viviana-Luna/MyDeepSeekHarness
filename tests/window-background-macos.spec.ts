/**
 * macOS 26pt 连续窗口圆角控制器生命周期、全屏切换、失败回退与清理测试。
 */
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocked = vi.hoisted(() => ({
  setMacWindowCornerRadius: vi.fn(),
  disposeMacWindowCornerRadius: vi.fn(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocked.handlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      mocked.handlers.delete(channel)
    },
  },
  nativeTheme: {
    prefersReducedTransparency: false,
    shouldUseHighContrastColors: false,
    inForcedColorsMode: false,
    shouldUseDarkColors: true,
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}))

vi.mock('../src/main/window-controls.ts', () => ({
  setMacWindowCornerRadius: mocked.setMacWindowCornerRadius,
  disposeMacWindowCornerRadius: mocked.disposeMacWindowCornerRadius,
}))

import { installWindowBackground } from '../src/main/window-background.ts'
import { installWindowController } from '../src/main/window-controller.ts'
import { DESKTOP_WINDOW_CHANNELS, DESKTOP_WINDOW_CORNER_RADIUS } from '../src/shared/window.ts'

beforeEach(() => {
  mocked.setMacWindowCornerRadius.mockReset()
  mocked.disposeMacWindowCornerRadius.mockReset()
  mocked.handlers.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('macOS 26pt 连续窗口圆角同步与清理', () => {
  it('安装时应用 26pt 圆角，进入全屏归零、退出全屏恢复，并在销毁时注销监听与释放原生层', () => {
    let fullScreen = false
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isFullScreen: () => fullScreen,
      isResizable: () => true,
    })
    const background = installWindowBackground(win as unknown as BrowserWindow, 'darwin', vi.fn(), {
      readFullScreen: () => fullScreen,
    })
    expect(DESKTOP_WINDOW_CORNER_RADIUS).toBe(26)
    expect(background.readCornerRadius()).toBe(26)
    expect(mocked.setMacWindowCornerRadius).toHaveBeenLastCalledWith(win, 26)

    fullScreen = true
    win.emit('enter-full-screen')
    expect(background.readCornerRadius()).toBe(0)
    expect(mocked.setMacWindowCornerRadius).toHaveBeenLastCalledWith(win, 0)

    fullScreen = false
    win.emit('leave-full-screen')
    expect(background.readCornerRadius()).toBe(26)
    expect(mocked.setMacWindowCornerRadius).toHaveBeenLastCalledWith(win, 26)

    background.dispose()
    expect(mocked.disposeMacWindowCornerRadius).toHaveBeenCalledOnce()
    expect(mocked.disposeMacWindowCornerRadius).toHaveBeenCalledWith(win)
    expect(win.listenerCount('enter-full-screen')).toBe(0)
    expect(win.listenerCount('leave-full-screen')).toBe(0)
  })

  it('原生圆角调用或清理异常时静默告警降级，不阻断窗口启动与退出', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocked.setMacWindowCornerRadius.mockImplementation(() => {
      throw new Error('原生窗口句柄不可用')
    })
    mocked.disposeMacWindowCornerRadius.mockImplementation(() => {
      throw new Error('释放失败')
    })
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isFullScreen: () => false,
      isResizable: () => true,
    })
    const background = installWindowBackground(win as unknown as BrowserWindow, 'darwin', vi.fn())
    expect(background.readCornerRadius()).toBe(26)
    expect(() => background.dispose()).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(2)
    expect(win.eventNames()).toEqual([])
  })

  it('外部 readFullScreen 晚于 leave-full-screen 翻转时仍按真实窗口退出全屏恢复 26pt 圆角', () => {
    let latchedFullScreen = false
    let nativeFullScreen = false
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isFullScreen: () => nativeFullScreen,
      isResizable: () => true,
    })
    const background = installWindowBackground(win as unknown as BrowserWindow, 'darwin', vi.fn(), {
      readFullScreen: () => latchedFullScreen || nativeFullScreen,
    })
    expect(mocked.setMacWindowCornerRadius).toHaveBeenLastCalledWith(win, 26)

    nativeFullScreen = true
    latchedFullScreen = true
    win.emit('enter-full-screen')
    expect(mocked.setMacWindowCornerRadius).toHaveBeenLastCalledWith(win, 0)

    // 模拟原生退出全屏事件先到达、外部状态机锁存位尚未清零。
    nativeFullScreen = false
    win.emit('leave-full-screen')
    expect(mocked.setMacWindowCornerRadius).toHaveBeenLastCalledWith(win, 26)
    latchedFullScreen = false
    expect(background.readCornerRadius()).toBe(26)

    background.dispose()
  })

  it('接入 installWindowController 后，原生绿灯进出全屏与异步快捷键退出全屏均恢复 26pt 圆角', () => {
    const state = { fullScreen: false }
    const mainFrame = { url: 'file:///mydsh/renderer/index.html' }
    const webContents = Object.assign(new EventEmitter(), {
      mainFrame,
      send: vi.fn(),
      getURL: () => mainFrame.url,
      isDestroyed: () => false,
    })
    const win = Object.assign(new EventEmitter(), {
      webContents,
      isDestroyed: () => false,
      isMaximized: () => false,
      isMinimized: () => false,
      isFullScreen: () => state.fullScreen,
      isFullScreenable: () => true,
      isResizable: () => true,
      isMaximizable: () => true,
      isMinimizable: () => true,
      // 模拟 macOS AppKit 异步 Space 过渡：setFullScreen 只发起切换，真实状态与事件在动画落稳后到达。
      setFullScreen: vi.fn(),
    })

    const controller = installWindowController({
      window: win as unknown as BrowserWindow,
      platform: 'darwin',
      isTrustedPage: url => url === mainFrame.url,
    })
    expect(mocked.setMacWindowCornerRadius).toHaveBeenLastCalledWith(win, 26)
    expect(controller.read().cornerRadius).toBe(26)

    // 1. 模拟点击左上角绿色红绿灯直接由系统进出全屏（不经过 toggleFullScreen）。
    state.fullScreen = true
    win.emit('enter-full-screen')
    expect(mocked.setMacWindowCornerRadius).toHaveBeenLastCalledWith(win, 0)
    expect(controller.read()).toMatchObject({ fullscreen: true, cornerRadius: 0 })

    state.fullScreen = false
    win.emit('leave-full-screen')
    expect(mocked.setMacWindowCornerRadius).toHaveBeenLastCalledWith(win, 26)
    expect(controller.read()).toMatchObject({ fullscreen: false, cornerRadius: 26 })
    expect(webContents.send).toHaveBeenLastCalledWith(
      DESKTOP_WINDOW_CHANNELS.changed,
      expect.objectContaining({ fullscreen: false, cornerRadius: 26 }),
    )

    // 2. 模拟菜单/快捷键 toggleFullScreen 异步进入与退出全屏。
    controller.toggleFullScreen()
    state.fullScreen = true
    win.emit('enter-full-screen')
    expect(mocked.setMacWindowCornerRadius).toHaveBeenLastCalledWith(win, 0)

    controller.toggleFullScreen()
    // Space 退出动画尚未结束时 win.isFullScreen() 仍为 true，待 leave-full-screen 落稳后恢复 26pt。
    expect(controller.read().fullscreen).toBe(true)
    state.fullScreen = false
    win.emit('leave-full-screen')
    expect(mocked.setMacWindowCornerRadius).toHaveBeenLastCalledWith(win, 26)
    expect(controller.read()).toMatchObject({ fullscreen: false, cornerRadius: 26 })

    controller.dispose()
    expect(win.eventNames()).toEqual([])
  })
})
