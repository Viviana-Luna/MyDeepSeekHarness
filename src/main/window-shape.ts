/**
 * Windows 26 DIP 外窗圆角命中区域与跨显示器 DPI 监听控制器（运行在 Electron 主进程）：
 * 根据窗口尺寸、最大化、全屏、还原与跨屏缩放状态，计算水平切片矩形交给 Electron `setShape`，
 * 裁掉圆弧外点击区域并把当前有效圆角半径与逻辑宽度同步给原生视觉层和 8 向缩放热区。
 * 持有窗口与 `electron.screen` 事件监听，由 `dispose()` 统一移除。
 */
import type { BrowserWindow, Rectangle } from 'electron'
import type { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { DESKTOP_WINDOW_CORNER_RADIUS } from '../shared/window.ts'

const requireElectron = createRequire(import.meta.url)

/** Windows 统一外窗圆角半径（26 DIP），对齐 macOS 连续圆角并与 8px 外缘留白同心推导 18px 浮岛圆角。 */
export const WINDOW_CORNER_RADIUS = DESKTOP_WINDOW_CORNER_RADIUS

/** 安装 Windows 窗口圆角区域监听器时的可选配置。 */
export interface WindowShapeOptions {
  readonly readFullScreen?: () => boolean
}

/** Windows 窗口圆角区域控制器对外句柄。 */
export interface WindowShapeController {
  setAntialiasing(enabled: boolean): void
  refresh(): void
  dispose(): void
}

interface DisplayScreenPort {
  readonly getDisplayMatching?: (rect: Rectangle) => {
    readonly id: number
    readonly scaleFactor: number
  }
  readonly on?: (event: string, listener: (...args: unknown[]) => void) => void
  readonly removeListener?: (event: string, listener: (...args: unknown[]) => void) => void
}

interface ShapeRuntimeState {
  lastSignature: string
  lastDisplayKey: string | undefined
  isApplying: boolean
  latchedFullScreen: boolean
  antialiasing: boolean
  needsResync: boolean
}

function resolveScreenPort(): DisplayScreenPort | undefined {
  try {
    const electronModule = requireElectron('electron') as { readonly screen?: DisplayScreenPort }
    return electronModule?.screen
  } catch {
    return undefined
  }
}

function queryWindowDisplayKey(win: BrowserWindow): string | undefined {
  if (typeof win.getBounds !== 'function') return undefined
  const screen = resolveScreenPort()
  if (typeof screen?.getDisplayMatching !== 'function') return undefined
  try {
    const display = screen.getDisplayMatching(win.getBounds())
    return `${String(display.id)}:${String(display.scaleFactor)}`
  } catch {
    return undefined
  }
}

function subscribeDisplayMetrics(onRelevantChange: () => void): () => void {
  const screen = resolveScreenPort()
  if (typeof screen?.on !== 'function' || typeof screen.removeListener !== 'function') {
    return () => {}
  }
  const relevantMetrics = new Set(['scaleFactor', 'bounds', 'workArea'])
  const handleMetricsChanged = (
    _event: unknown,
    _display: unknown,
    changedMetrics: unknown,
  ): void => {
    if (
      !Array.isArray(changedMetrics) ||
      changedMetrics.some(metric => relevantMetrics.has(metric))
    ) {
      onRelevantChange()
    }
  }
  screen.on('display-metrics-changed', handleMetricsChanged)
  return () => {
    screen.removeListener?.('display-metrics-changed', handleMetricsChanged)
  }
}

function computeCornerRowInset(radius: number, row: number): number {
  const dy = radius - row - 0.5
  const chordHalf = Math.sqrt(radius * radius - dy * dy)
  return Math.ceil(radius - chordHalf)
}

function padRectangle(
  rect: Rectangle,
  maxWidth: number,
  maxHeight: number,
  coverage: number,
): Rectangle {
  const x = Math.max(0, rect.x - coverage)
  const y = Math.max(0, rect.y - coverage)
  const right = Math.min(maxWidth, rect.x + rect.width + coverage)
  const bottom = Math.min(maxHeight, rect.y + rect.height + coverage)
  return { x, y, width: right - x, height: bottom - y }
}

/**
 * 生成圆角窗口的水平切片矩形列表。
 * `coverage = 1` 时向外扩展 1px 保留抗锯齿半透明边缘像素，实际平滑边缘由底层矢量裁剪与前景 `clip-path` 联合呈现。
 */
export function roundedWindowShape(
  width: number,
  height: number,
  radius = WINDOW_CORNER_RADIUS,
  coverage = 0,
): Rectangle[] {
  const clamped = Math.min(radius, Math.floor(width / 2), Math.floor(height / 2))
  const slices: Rectangle[] = [{ x: 0, y: clamped, width, height: height - clamped * 2 }]
  for (let row = 0; row < clamped; row += 1) {
    const inset = computeCornerRowInset(clamped, row)
    const sliceWidth = width - inset * 2
    slices.push({ x: inset, y: row, width: sliceWidth, height: 1 })
    slices.push({ x: inset, y: height - row - 1, width: sliceWidth, height: 1 })
  }
  return slices
    .filter(slice => slice.width > 0 && slice.height > 0)
    .map(slice => padRectangle(slice, width, height, coverage))
}

function commitWindowShape(params: {
  readonly win: BrowserWindow
  readonly width: number
  readonly height: number
  readonly isSquare: boolean
  readonly antialiasing: boolean
  readonly onShape?: ((radius: number, width: number) => void) | undefined
}): void {
  const { win, width, height, isSquare, antialiasing, onShape } = params
  const nextRadius = isSquare ? 0 : WINDOW_CORNER_RADIUS
  const coverage = antialiasing ? 1 : 0
  const rectangles = isSquare
    ? []
    : roundedWindowShape(width, height, WINDOW_CORNER_RADIUS, coverage)
  win.setShape(rectangles)
  onShape?.(nextRadius, width)
}

function bindWindowEventMap(
  emitter: EventEmitter,
  listeners: Readonly<Record<string, () => void>>,
): () => void {
  const pairs = Object.entries(listeners)
  for (const [eventName, handler] of pairs) emitter.on(eventName, handler)
  return () => {
    for (const [eventName, handler] of pairs) emitter.removeListener(eventName, handler)
  }
}

function createShapeSynchronizer(params: {
  readonly win: BrowserWindow
  readonly state: ShapeRuntimeState
  readonly onShape?: ((radius: number, width: number) => void) | undefined
  readonly readFullScreen?: (() => boolean) | undefined
}): { readonly syncShape: () => void; readonly invalidateAndSync: () => void } {
  const { win, state, onShape, readFullScreen } = params
  const syncShape = (): void => {
    if (win.isDestroyed() || state.isApplying || win.isMinimized()) return
    const [width = 0, height = 0] = win.getSize()
    const isFullScreen = readFullScreen?.() ?? (state.latchedFullScreen || win.isFullScreen())
    const isSquare = win.isMaximized() || isFullScreen
    const displayKey = queryWindowDisplayKey(win)
    state.lastDisplayKey = displayKey
    const signature = [width, height, displayKey ?? '', isSquare, state.antialiasing].join(':')
    if (signature === state.lastSignature) return

    state.isApplying = true
    try {
      state.lastSignature = signature
      commitWindowShape({
        win,
        width,
        height,
        isSquare,
        antialiasing: state.antialiasing,
        onShape,
      })
    } finally {
      state.isApplying = false
      // 防止 onShape 回调内重入调用 setAntialiasing 时丢失最新覆盖状态。
      if (state.needsResync) {
        state.needsResync = false
        syncShape()
      }
    }
  }
  const invalidateAndSync = (): void => {
    state.lastSignature = ''
    syncShape()
  }
  return { syncShape, invalidateAndSync }
}

/**
 * 在 Windows 窗口上挂载尺寸、最大化、全屏、跨屏移动与 DPI 变化监听器，
 * 实时同步原生点击裁剪区域、抗锯齿覆盖及缩放热区；非 Windows 平台返回空操作句柄。
 */
export function installWindowShape(
  win: BrowserWindow,
  platform: string,
  onShape?: (radius: number, width: number) => void,
  options?: WindowShapeOptions,
): WindowShapeController {
  if (platform !== 'win32') {
    return { setAntialiasing: () => {}, refresh: () => {}, dispose: () => {} }
  }
  const state: ShapeRuntimeState = {
    lastSignature: '',
    lastDisplayKey: queryWindowDisplayKey(win),
    isApplying: false,
    latchedFullScreen: win.isFullScreen(),
    antialiasing: false,
    needsResync: false,
  }
  const { syncShape, invalidateAndSync } = createShapeSynchronizer({
    win,
    state,
    onShape,
    readFullScreen: options?.readFullScreen,
  })
  const handleMaximizeBoundary = (): void => {
    if (state.latchedFullScreen && !win.isFullScreen()) state.latchedFullScreen = false
    syncShape()
  }
  const handleWindowMove = (): void => {
    const nextDisplayKey = queryWindowDisplayKey(win)
    if (nextDisplayKey !== undefined && nextDisplayKey === state.lastDisplayKey) return
    invalidateAndSync()
  }
  const unbindWindow = bindWindowEventMap(win, {
    resize: syncShape,
    maximize: handleMaximizeBoundary,
    unmaximize: handleMaximizeBoundary,
    restore: invalidateAndSync,
    show: invalidateAndSync,
    'enter-full-screen': () => {
      state.latchedFullScreen = true
      syncShape()
    },
    'leave-full-screen': () => {
      state.latchedFullScreen = false
      syncShape()
    },
    move: handleWindowMove,
  })
  const unbindDisplay = subscribeDisplayMetrics(invalidateAndSync)
  syncShape()
  return {
    setAntialiasing(enabled: boolean): void {
      if (state.antialiasing === enabled) return
      state.antialiasing = enabled
      if (state.isApplying) {
        state.needsResync = true
        return
      }
      syncShape()
    },
    refresh: invalidateAndSync,
    dispose(): void {
      unbindDisplay()
      unbindWindow()
    },
  }
}
