/**
 * 桌面 Computer Use 原生 N-API 异步桥接与平台 DPI 坐标换算层：
 * 运行在 Electron 主进程，统一封装 macOS/Windows 原生模块的同步/异步双通道派发，
 * 以及 Windows 物理像素与 Electron 逻辑 DIP 之间的双向坐标映射；无持久运行期资源。
 */
import { screen } from 'electron'
import type {
  ComputerUseNativeAddon,
  NativeUiElement,
  NativeWindowCaptureResult,
} from './computer-use-native.ts'
import type { ComputerUseWindowInfo, LogicalRect } from './computer-use-policy.ts'

const DEFAULT_UI_TREE_LIMIT = 60

/** Windows 平台将原生物理像素矩形换算为 Electron 逻辑 DIP；macOS 与无 DPI 换算环境保持原值。 */
export function normalizeNativeRectForPlatform(rect: LogicalRect): LogicalRect {
  if (process.platform !== 'win32' || typeof screen.screenToDipRect !== 'function') {
    return { ...rect }
  }
  const dip = screen.screenToDipRect(null, {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
  })
  return { x: dip.x, y: dip.y, width: dip.width, height: dip.height }
}

/** Windows 平台将原生窗口清单中的物理像素矩形统一换算为逻辑 DIP；其他平台原样浅拷贝返回。 */
export function normalizeNativeWindowsForPlatform(
  windows: readonly ComputerUseWindowInfo[],
): ComputerUseWindowInfo[] {
  if (process.platform !== 'win32' || typeof screen.screenToDipRect !== 'function') {
    return [...windows]
  }
  return windows.map(win => ({
    ...win,
    bounds: normalizeNativeRectForPlatform(win.bounds),
  }))
}

/** Windows 平台将原生 `GetCursorPos` 物理坐标换算为逻辑 DIP 坐标；其他平台保持原值。 */
export function normalizeNativePointForPlatform(point: { x: number; y: number }): {
  x: number
  y: number
} {
  if (process.platform !== 'win32' || typeof screen.screenToDipPoint !== 'function') {
    return point
  }
  const dip = screen.screenToDipPoint({ x: Math.round(point.x), y: Math.round(point.y) })
  return { x: dip.x, y: dip.y }
}

/** Windows 平台将逻辑 DIP 坐标换算回原生 `SendInput` 物理像素坐标；其他平台保持原值。 */
export function toNativePointForPlatform(point: { x: number; y: number }): {
  x: number
  y: number
} {
  if (process.platform !== 'win32' || typeof screen.dipToScreenPoint !== 'function') {
    return point
  }
  const physical = screen.dipToScreenPoint({ x: Math.round(point.x), y: Math.round(point.y) })
  return { x: physical.x, y: physical.y }
}

/** 优先走异步工作线程抓取单个目标窗口 PNG 图像，缺失异步接口时回退同步实现。 */
export async function invokeNativeCaptureWindow(
  addon: ComputerUseNativeAddon | null,
  windowId: number,
  maxLongEdge: number,
): Promise<NativeWindowCaptureResult | null> {
  if (typeof addon?.captureWindowPngAsync === 'function') {
    return addon.captureWindowPngAsync(windowId, maxLongEdge)
  }
  if (typeof addon?.captureWindowPng === 'function') {
    return addon.captureWindowPng(windowId, maxLongEdge)
  }
  return null
}

/** 优先走异步工作线程采集目标窗口的无障碍交互控件树，缺失接口时返回空列表。 */
export async function invokeNativeUiTree(
  addon: ComputerUseNativeAddon | null,
  targetWindow?: ComputerUseWindowInfo,
  maxNodes = DEFAULT_UI_TREE_LIMIT,
): Promise<NativeUiElement[]> {
  if (!targetWindow) return []
  if (typeof addon?.getUiTreeAsync === 'function') {
    return addon.getUiTreeAsync(targetWindow.pid, targetWindow.windowId, maxNodes)
  }
  if (typeof addon?.getUiTree === 'function') {
    return addon.getUiTree(targetWindow.pid, targetWindow.windowId, maxNodes)
  }
  return []
}

/** 优先走异步通道执行 macOS 无焦点 AXPress 后台点击。 */
export async function invokeNativeAxPress(
  addon: ComputerUseNativeAddon,
  pid: number,
  x: number,
  y: number,
): Promise<boolean> {
  const fn = addon.axPressAtAsync ?? addon.axPressAt
  return typeof fn === 'function' ? fn(pid, x, y) : false
}

/** 优先走异步通道执行 macOS 无焦点 AXValue 文本覆写。 */
export async function invokeNativeAxSetText(
  addon: ComputerUseNativeAddon,
  args: { pid: number; x: number; y: number; text: string },
): Promise<boolean> {
  const fn = addon.axSetTextAtAsync ?? addon.axSetTextAt
  return typeof fn === 'function' ? fn(args.pid, args.x, args.y, args.text) : false
}

/** 转换平台坐标后优先走异步通道投递原生鼠标点击事件。 */
export async function invokeNativeMouseClick(
  addon: ComputerUseNativeAddon,
  args: {
    x: number
    y: number
    buttonCode: number
    clickCount: number
    modifierMask: number
    targetPid: number
    targetWindowId: number
    restoreFocus: boolean
  },
): Promise<boolean> {
  const nativePt = toNativePointForPlatform({ x: args.x, y: args.y })
  const fn = addon.mouseClickAsync ?? addon.mouseClick
  return fn(
    nativePt.x,
    nativePt.y,
    args.buttonCode,
    args.clickCount,
    args.modifierMask,
    args.targetPid,
    args.targetWindowId,
    args.restoreFocus,
  )
}

/** 转换起止平台坐标后优先走异步通道投递平滑鼠标拖拽事件。 */
export async function invokeNativeMouseDrag(
  addon: ComputerUseNativeAddon,
  args: {
    fromX: number
    fromY: number
    toX: number
    toY: number
    steps: number
    targetPid: number
    targetWindowId: number
    restoreFocus: boolean
  },
): Promise<boolean> {
  const fromPt = toNativePointForPlatform({ x: args.fromX, y: args.fromY })
  const toPt = toNativePointForPlatform({ x: args.toX, y: args.toY })
  const fn = addon.mouseDragAsync ?? addon.mouseDrag
  return fn(
    fromPt.x,
    fromPt.y,
    toPt.x,
    toPt.y,
    args.steps,
    args.targetPid,
    args.targetWindowId,
    args.restoreFocus,
  )
}

/** 转换平台坐标后优先走异步通道投递鼠标滚轮事件。 */
export async function invokeNativeMouseScroll(
  addon: ComputerUseNativeAddon,
  args: {
    x: number
    y: number
    deltaX: number
    deltaY: number
    targetPid: number
    targetWindowId: number
    occluded: boolean
  },
): Promise<boolean> {
  const nativePt = toNativePointForPlatform({ x: args.x, y: args.y })
  const fn = addon.mouseScrollAsync ?? addon.mouseScroll
  return fn(
    nativePt.x,
    nativePt.y,
    args.deltaX,
    args.deltaY,
    args.targetPid,
    args.targetWindowId,
    args.occluded,
  )
}

/** 优先走异步通道投递单次按键或组合键事件。 */
export async function invokeNativeKeyTap(
  addon: ComputerUseNativeAddon,
  args: { keyCode: number; modifierMask: number; targetPid: number; restoreFocus: boolean },
): Promise<boolean> {
  const fn = addon.keyTapAsync ?? addon.keyTap
  return fn(args.keyCode, args.modifierMask, args.targetPid, args.restoreFocus)
}
