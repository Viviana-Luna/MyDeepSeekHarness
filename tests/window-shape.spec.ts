/**
 * Windows 26 DIP 矢量圆角窗口区域与状态同步单元测试（运行在 Vitest Node 进程）：
 * 校验 `installWindowShape` 与 `roundedWindowShape` 的 26 DIP 圆角切片、抗锯齿重算、
 * 全屏/最大化/最小化/跨屏移动与销毁生命周期，以及外部全屏事实源刷新；
 * 仅使用内存窗口事件桩，无真实窗口副作用。
 */
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import {
  WINDOW_CORNER_RADIUS,
  installWindowShape,
  roundedWindowShape,
} from '../src/main/window-shape.ts'
import { DESKTOP_WINDOW_CORNER_RADIUS } from '../src/shared/window.ts'

function createShapeWindowHarness() {
  const state = {
    size: [1280, 800] as [number, number],
    destroyed: false,
    minimized: false,
    maximized: false,
    fullscreen: false,
  }
  const setShape = vi.fn()
  const onShape = vi.fn()
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => state.destroyed,
    isMinimized: () => state.minimized,
    isMaximized: () => state.maximized,
    isFullScreen: () => state.fullscreen,
    getSize: () => state.size,
    setShape,
  })
  return { state, win, setShape, onShape }
}

describe('Windows 26 DIP 窗口圆角区域与同步', () => {
  it('对齐 26 DIP 统一圆角，开启抗锯齿后同步重算 setShape 并在 dispose 时清空监听', () => {
    expect(WINDOW_CORNER_RADIUS).toBe(DESKTOP_WINDOW_CORNER_RADIUS)
    expect(WINDOW_CORNER_RADIUS).toBe(26)

    const { win, setShape, onShape } = createShapeWindowHarness()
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

  it('全屏事件先于尺寸变化到达且 isFullScreen 仍为 false 时切换直角，退出后恢复 26 DIP 圆角', () => {
    const { state, win, setShape, onShape } = createShapeWindowHarness()
    const shape = installWindowShape(win as unknown as BrowserWindow, 'win32', onShape)
    expect(onShape).toHaveBeenLastCalledWith(WINDOW_CORNER_RADIUS, 1280)

    win.emit('enter-full-screen')
    expect(setShape).toHaveBeenLastCalledWith([])

    state.size = [1600, 1000]
    win.emit('resize')
    expect(onShape).toHaveBeenLastCalledWith(0, 1600)
    expect(setShape).toHaveBeenLastCalledWith([])

    win.emit('leave-full-screen')
    state.size = [1280, 800]
    win.emit('resize')
    expect(onShape).toHaveBeenLastCalledWith(WINDOW_CORNER_RADIUS, 1280)
    expect(setShape).toHaveBeenLastCalledWith(roundedWindowShape(1280, 800, 26, 0))

    shape.dispose()
    expect(win.eventNames()).toEqual([])
  })

  it('圆角切片矩阵在多种窗口尺寸下保持四角外角剔除、圆弧内切与中心完整覆盖', () => {
    const dimensions: ReadonlyArray<readonly [number, number]> = [
      [1280, 800],
      [1600, 1000],
      [760, 480],
    ]

    for (const [width, height] of dimensions) {
      const rects = roundedWindowShape(width, height)
      const containsPoint = (x: number, y: number) =>
        rects.some(
          rect => x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height,
        )

      expect(containsPoint(0, 0)).toBe(false)
      expect(containsPoint(4, 1)).toBe(false)
      expect(containsPoint(1, 4)).toBe(false)
      expect(containsPoint(7, 7)).toBe(false)
      expect(containsPoint(width - 1, 0)).toBe(false)
      expect(containsPoint(0, height - 1)).toBe(false)
      expect(containsPoint(width - 1, height - 1)).toBe(false)

      expect(containsPoint(0, WINDOW_CORNER_RADIUS)).toBe(true)
      expect(containsPoint(WINDOW_CORNER_RADIUS, 0)).toBe(true)
      expect(containsPoint(10, 10)).toBe(true)
      expect(containsPoint(width / 2, height / 2)).toBe(true)
    }
  })

  it('跨屏移动触发重算，最大化清零圆角，最小化与销毁状态下停止派发更新', () => {
    const { state, win, setShape, onShape } = createShapeWindowHarness()
    const shape = installWindowShape(win as unknown as BrowserWindow, 'win32', onShape)
    expect(onShape).toHaveBeenLastCalledWith(WINDOW_CORNER_RADIUS, 1280)

    win.emit('move')
    expect(onShape).toHaveBeenCalledTimes(2)

    state.maximized = true
    win.emit('maximize')
    expect(onShape).toHaveBeenLastCalledWith(0, 1280)
    expect(setShape).toHaveBeenLastCalledWith([])

    state.minimized = true
    win.emit('resize')
    expect(onShape).toHaveBeenCalledTimes(3)

    state.minimized = false
    state.destroyed = true
    win.emit('restore')
    expect(onShape).toHaveBeenCalledTimes(3)

    shape.dispose()
    expect(win.eventNames()).toEqual([])
  })

  it('全屏态被外部最大化再还原后清除陈旧全屏标志，且支持外部全屏事实源 refresh 恢复圆角', () => {
    const first = createShapeWindowHarness()
    const firstShape = installWindowShape(
      first.win as unknown as BrowserWindow,
      'win32',
      first.onShape,
    )

    first.win.emit('enter-full-screen')
    expect(first.onShape).toHaveBeenLastCalledWith(0, 1280)

    first.state.maximized = true
    first.state.size = [2576, 1408]
    first.win.emit('maximize')
    expect(first.onShape).toHaveBeenLastCalledWith(0, 2576)

    first.state.maximized = false
    first.state.size = [1280, 800]
    first.win.emit('unmaximize')
    expect(first.onShape).toHaveBeenLastCalledWith(WINDOW_CORNER_RADIUS, 1280)
    expect(first.setShape).toHaveBeenLastCalledWith(roundedWindowShape(1280, 800, 26, 0))
    firstShape.dispose()
    expect(first.win.eventNames()).toEqual([])

    const second = createShapeWindowHarness()
    let externalFullScreen = true
    const secondShape = installWindowShape(
      second.win as unknown as BrowserWindow,
      'win32',
      second.onShape,
      { readFullScreen: () => externalFullScreen },
    )
    expect(second.onShape).toHaveBeenLastCalledWith(0, 1280)
    expect(second.setShape).toHaveBeenLastCalledWith([])

    externalFullScreen = false
    secondShape.refresh()
    expect(second.onShape).toHaveBeenLastCalledWith(WINDOW_CORNER_RADIUS, 1280)
    expect(second.setShape).toHaveBeenLastCalledWith(roundedWindowShape(1280, 800, 26, 0))
    secondShape.dispose()
    expect(second.win.eventNames()).toEqual([])
  })
})
