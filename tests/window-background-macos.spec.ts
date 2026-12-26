/**
 * macOS 26pt 连续窗口圆角控制器生命周期、全屏切换、失败回退与清理测试。
 */
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocked = vi.hoisted(() => ({
  setMacWindowCornerRadius: vi.fn(),
  disposeMacWindowCornerRadius: vi.fn(),
}))

vi.mock('../src/main/window-controls.ts', () => ({
  setMacWindowCornerRadius: mocked.setMacWindowCornerRadius,
  disposeMacWindowCornerRadius: mocked.disposeMacWindowCornerRadius,
}))

import { installWindowBackground } from '../src/main/window-background.ts'
import { DESKTOP_WINDOW_CORNER_RADIUS } from '../src/shared/window.ts'

beforeEach(() => {
  mocked.setMacWindowCornerRadius.mockReset()
  mocked.disposeMacWindowCornerRadius.mockReset()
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
})
