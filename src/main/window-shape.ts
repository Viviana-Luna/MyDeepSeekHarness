/**
 * Windows 窗口圆角区域与跨显示器缩放监听：根据窗口最大化、全屏、还原与跨屏移动状态，
 * 将统一 18 DIP（拉齐 macOS 圆角级别）水平切片区域交给 Electron `setShape` 裁掉圆弧外点击，
 * 并向原生矢量圆角背景层与 8 向无边框缩放热区同步当前有效圆角半径与逻辑宽度。
 * 运行在 Electron 主进程；由 `dispose()` 移除全部窗口事件监听。
 */
import type { BrowserWindow, Rectangle } from 'electron'
import type { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { DESKTOP_WINDOW_CORNER_RADIUS } from '../shared/window.ts'

const require = createRequire(import.meta.url)

function readWindowDisplayKey(win: BrowserWindow): string | undefined {
  if (typeof win.getBounds !== 'function') return undefined
  try {
    const electronMod = require('electron') as {
      screen?: { getDisplayMatching?: (rect: Rectangle) => { id: number; scaleFactor: number } }
    }
    if (typeof electronMod?.screen?.getDisplayMatching !== 'function') return undefined
    const display = electronMod.screen.getDisplayMatching(win.getBounds())
    return `${String(display.id)}:${String(display.scaleFactor)}`
  } catch {
    return undefined
  }
}

/** Windows 外窗圆角标准半径（18 DIP），与 macOS 一致并按 8px 外缘留白同心推导 10px 浮岛圆角。 */
export const WINDOW_CORNER_RADIUS = DESKTOP_WINDOW_CORNER_RADIUS

/**
 * 计算圆角窗口的水平切片矩形；`coverage=1` 时向外预留 1px 容纳抗锯齿半透明边缘像素，
 * 真正的平滑可见边缘由底层 DirectComposition 矢量裁剪与前景 `clip-path` 共同完成。
 */
export function roundedWindowShape(
  width: number,
  height: number,
  radius = WINDOW_CORNER_RADIUS,
  coverage = 0,
): Rectangle[] {
  const clampedRadius = Math.min(radius, Math.floor(width / 2), Math.floor(height / 2))
  const rectangles: Rectangle[] = [
    { x: 0, y: clampedRadius, width, height: height - clampedRadius * 2 },
  ]
  for (let y = 0; y < clampedRadius; y += 1) {
    const inset = Math.ceil(
      clampedRadius - Math.sqrt(clampedRadius * clampedRadius - (clampedRadius - y - 0.5) ** 2),
    )
    rectangles.push({ x: inset, y, width: width - inset * 2, height: 1 })
    rectangles.push({ x: inset, y: height - y - 1, width: width - inset * 2, height: 1 })
  }
  return rectangles
    .filter(rectangle => rectangle.width > 0 && rectangle.height > 0)
    .map(rectangle => {
      const x = Math.max(0, rectangle.x - coverage)
      const y = Math.max(0, rectangle.y - coverage)
      return {
        x,
        y,
        width: Math.min(width, rectangle.x + rectangle.width + coverage) - x,
        height: Math.min(height, rectangle.y + rectangle.height + coverage) - y,
      }
    })
}

function bindShapeListeners(
  emitter: EventEmitter,
  handlers: {
    readonly update: () => void
    readonly syncMaximizeBoundary: () => void
    readonly forceUpdate: () => void
    readonly enterFullScreen: () => void
    readonly leaveFullScreen: () => void
    readonly move: () => void
  },
): () => void {
  const entries: readonly [string, () => void][] = [
    ['resize', handlers.update],
    ['maximize', handlers.syncMaximizeBoundary],
    ['unmaximize', handlers.syncMaximizeBoundary],
    ['restore', handlers.forceUpdate],
    ['show', handlers.forceUpdate],
    ['enter-full-screen', handlers.enterFullScreen],
    ['leave-full-screen', handlers.leaveFullScreen],
    ['move', handlers.move],
  ]
  for (const [event, listener] of entries) emitter.on(event, listener)
  return () => {
    for (const [event, listener] of entries) emitter.removeListener(event, listener)
  }
}

/**
 * 监听 Windows 窗口尺寸、最大化、全屏与跨显示器移动变化，同步原生窗口圆角区域、抗锯齿覆盖与缩放热区。
 */
export function installWindowShape(
  win: BrowserWindow,
  platform: string,
  onShape?: (radius: number, width: number) => void,
): { setAntialiasing: (enabled: boolean) => void; dispose: () => void } {
  if (platform !== 'win32') return { setAntialiasing: () => {}, dispose: () => {} }
  let previous = ''
  let previousDisplay = readWindowDisplayKey(win)
  let updating = false
  let isFullScreen = win.isFullScreen()
  let antialiasing = false
  let pendingAntialiasing = false

  const update = (): void => {
    if (win.isDestroyed() || updating || win.isMinimized()) return
    const [width = 0, height = 0] = win.getSize()
    const isSquare = win.isMaximized() || isFullScreen || win.isFullScreen()
    const display = readWindowDisplayKey(win)
    previousDisplay = display
    const key = `${String(width)}:${String(height)}:${display ?? ''}:${String(isSquare)}:${String(antialiasing)}`
    if (previous === key) return
    updating = true
    try {
      previous = key
      win.setShape(
        isSquare
          ? []
          : roundedWindowShape(width, height, WINDOW_CORNER_RADIUS, antialiasing ? 1 : 0),
      )
      onShape?.(isSquare ? 0 : WINDOW_CORNER_RADIUS, width)
    } finally {
      updating = false
      if (pendingAntialiasing) {
        pendingAntialiasing = false
        update()
      }
    }
  }

  const forceUpdate = (): void => {
    previous = ''
    update()
  }
  const unbind = bindShapeListeners(win, {
    update,
    syncMaximizeBoundary: () => {
      // 外部快捷操作在最大化或还原时离开全屏，若原生状态已非全屏则清掉陈旧标记，防止圆角与缩放热区被永久锁死。
      if (isFullScreen && !win.isFullScreen()) isFullScreen = false
      update()
    },
    forceUpdate,
    // 无厚边框的 Windows 窗口发送全屏事件，但 Electron 的 isFullScreen 仍可能返回 false。
    enterFullScreen: () => {
      isFullScreen = true
      update()
    },
    leaveFullScreen: () => {
      isFullScreen = false
      update()
    },
    // 同显示器平移不重复写 SetWindowRgn；跨显示器或缩放比变化时再重算，测试无 screen 时保持重算语义。
    move: () => {
      const nextDisplay = readWindowDisplayKey(win)
      if (nextDisplay !== undefined && nextDisplay === previousDisplay) return
      forceUpdate()
    },
  })
  update()

  return {
    setAntialiasing(enabled: boolean) {
      if (antialiasing === enabled) return
      antialiasing = enabled
      if (updating) {
        pendingAntialiasing = true
        return
      }
      update()
    },
    dispose: unbind,
  }
}
