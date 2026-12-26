/**
 * Windows 26 DIP 矢量圆角窗口区域状态同步、抗锯齿覆盖与几何切片算法测试。
 */
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import {
  installWindowShape,
  roundedWindowShape,
  WINDOW_CORNER_RADIUS,
} from '../src/main/window-shape.ts'
import { DESKTOP_WINDOW_CORNER_RADIUS } from '../src/shared/window.ts'

describe('Windows 26 DIP 统一圆角与状态同步', () => {
  it('拉齐至 macOS 级 26 DIP 圆角，开启抗锯齿覆盖后更新 setShape 并按需重算', () => {
    expect(WINDOW_CORNER_RADIUS).toBe(DESKTOP_WINDOW_CORNER_RADIUS)
    expect(WINDOW_CORNER_RADIUS).toBe(26)
    const setShape = vi.fn()
    const onShape = vi.fn()
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isMinimized: () => false,
      isMaximized: () => false,
      isFullScreen: () => false,
      getSize: () => [1280, 800],
      setShape,
    })
    const shape = installWindowShape(win as unknown as BrowserWindow, 'win32', onShape)
    expect(setShape).toHaveBeenCalledTimes(1)
    expect(setShape.mock.calls[0]?.[0]).toEqual(roundedWindowShape(1280, 800, 26, 0))
    shape.setAntialiasing(true)
    expect(setShape).toHaveBeenCalledTimes(2)
    expect(setShape.mock.calls[1]?.[0]).toEqual(roundedWindowShape(1280, 800, 26, 1))
    expect(onShape).toHaveBeenLastCalledWith(WINDOW_CORNER_RADIUS, 1280)
    shape.dispose()
    expect(win.eventNames()).toEqual([])
  })

  it('全屏事件早于尺寸变化且状态查询仍为 false 时切换直角并清空 setShape，退出后恢复 26 DIP 圆角', () => {
    let size = [1280, 800]
    const setShape = vi.fn()
    const onShape = vi.fn()
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isMinimized: () => false,
      isMaximized: () => false,
      isFullScreen: () => false,
      getSize: () => size,
      setShape,
    })
    const shape = installWindowShape(win as unknown as BrowserWindow, 'win32', onShape)
    expect(onShape).toHaveBeenLastCalledWith(WINDOW_CORNER_RADIUS, 1280)
    win.emit('enter-full-screen')
    expect(setShape).toHaveBeenLastCalledWith([])
    size = [1600, 1000]
    win.emit('resize')
    expect(onShape).toHaveBeenLastCalledWith(0, 1600)
    expect(setShape).toHaveBeenLastCalledWith([])
    win.emit('leave-full-screen')
    size = [1280, 800]
    win.emit('resize')
    expect(onShape).toHaveBeenLastCalledWith(WINDOW_CORNER_RADIUS, 1280)
    expect(setShape).toHaveBeenLastCalledWith(roundedWindowShape(1280, 800, 26, 0))
    shape.dispose()
    expect(win.eventNames()).toEqual([])
  })

  it('几何圆角切片函数保持 26 DIP 四角对称裁切、外角剔除与边中点覆盖', () => {
    for (const [width, height] of [
      [1280, 800],
      [1600, 1000],
      [760, 480],
    ]) {
      const shape = roundedWindowShape(width!, height!)
      const includes = (x: number, y: number) =>
        shape.some(
          rectangle =>
            x >= rectangle.x &&
            x < rectangle.x + rectangle.width &&
            y >= rectangle.y &&
            y < rectangle.y + rectangle.height,
        )
      expect(includes(0, 0)).toBe(false)
      expect(includes(4, 1)).toBe(false)
      expect(includes(1, 4)).toBe(false)
      expect(includes(7, 7)).toBe(false)
      expect(includes(width! - 1, 0)).toBe(false)
      expect(includes(0, height! - 1)).toBe(false)
      expect(includes(width! - 1, height! - 1)).toBe(false)
      expect(includes(0, WINDOW_CORNER_RADIUS)).toBe(true)
      expect(includes(WINDOW_CORNER_RADIUS, 0)).toBe(true)
      expect(includes(10, 10)).toBe(true)
      expect(includes(width! / 2, height! / 2)).toBe(true)
    }
  })

  it('最大化置零圆角并清空区域，跨显示器移动后重算，最小化与销毁期间停止更新', () => {
    let minimized = false
    let destroyed = false
    let maximized = false
    const setShape = vi.fn()
    const onShape = vi.fn()
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => destroyed,
      isMinimized: () => minimized,
      isMaximized: () => maximized,
      isFullScreen: () => false,
      getSize: () => [1280, 800],
      setShape,
    })
    const shape = installWindowShape(win as unknown as BrowserWindow, 'win32', onShape)
    expect(onShape).toHaveBeenLastCalledWith(WINDOW_CORNER_RADIUS, 1280)
    win.emit('move')
    expect(onShape).toHaveBeenCalledTimes(2)
    maximized = true
    win.emit('maximize')
    expect(onShape).toHaveBeenLastCalledWith(0, 1280)
    expect(setShape).toHaveBeenLastCalledWith([])
    minimized = true
    win.emit('resize')
    expect(onShape).toHaveBeenCalledTimes(3)
    minimized = false
    destroyed = true
    win.emit('restore')
    expect(onShape).toHaveBeenCalledTimes(3)
    shape.dispose()
    expect(win.eventNames()).toEqual([])
  })

  it('全屏态经外部最大化再还原时清除陈旧全屏标记并恢复 26 DIP 圆角与缩放热区', () => {
    let maximized = false
    let size = [1280, 800]
    const setShape = vi.fn()
    const onShape = vi.fn()
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isMinimized: () => false,
      isMaximized: () => maximized,
      isFullScreen: () => false,
      getSize: () => size,
      setShape,
    })
    const shape = installWindowShape(win as unknown as BrowserWindow, 'win32', onShape)
    win.emit('enter-full-screen')
    expect(onShape).toHaveBeenLastCalledWith(0, 1280)
    maximized = true
    size = [2576, 1408]
    win.emit('maximize')
    expect(onShape).toHaveBeenLastCalledWith(0, 2576)
    maximized = false
    size = [1280, 800]
    win.emit('unmaximize')
    expect(onShape).toHaveBeenLastCalledWith(WINDOW_CORNER_RADIUS, 1280)
    expect(setShape).toHaveBeenLastCalledWith(roundedWindowShape(1280, 800, 26, 0))
    shape.dispose()
    expect(win.eventNames()).toEqual([])
  })

  it('注入外部全屏单一事实源后，退出全屏调用 refresh 即可立即恢复 26 DIP 圆角', () => {
    let fullScreen = true
    const setShape = vi.fn()
    const onShape = vi.fn()
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isMinimized: () => false,
      isMaximized: () => false,
      isFullScreen: () => false,
      getSize: () => [1280, 800],
      setShape,
    })
    const shape = installWindowShape(win as unknown as BrowserWindow, 'win32', onShape, {
      readFullScreen: () => fullScreen,
    })
    expect(onShape).toHaveBeenLastCalledWith(0, 1280)
    expect(setShape).toHaveBeenLastCalledWith([])
    fullScreen = false
    shape.refresh()
    expect(onShape).toHaveBeenLastCalledWith(WINDOW_CORNER_RADIUS, 1280)
    expect(setShape).toHaveBeenLastCalledWith(roundedWindowShape(1280, 800, 26, 0))
    shape.dispose()
    expect(win.eventNames()).toEqual([])
  })
})
