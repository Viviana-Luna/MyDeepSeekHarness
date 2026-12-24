/**
 * 桌面窗口状态、背景合成模式与圆角几何共享契约。
 * 供主进程窗口控制器、preload 与 renderer 状态栏共享，保持平台与框架无关。
 */

/** 桌面窗口控制与状态广播 IPC 通道定义。 */
export const DESKTOP_WINDOW_CHANNELS = Object.freeze({
  read: 'dsh-desktop:window:read',
  act: 'dsh-desktop:window:act',
  edit: 'dsh-desktop:window:edit',
  changed: 'dsh-desktop:window:changed',
})

/** 允许本地受信任 renderer 请求的窗口控制动作。 */
export type DesktopWindowAction = 'minimize' | 'toggle-maximize' | 'toggle-fullscreen' | 'close'

/** 允许本地受信任 renderer 通过菜单触发的原生编辑动作白名单（不读取或返回剪贴板内容）。 */
export const DESKTOP_EDIT_ACTIONS = Object.freeze([
  'cut',
  'copy',
  'paste',
  'pasteAndMatchStyle',
  'selectAll',
] as const)

/** 受信任本地窗口原生编辑动作枚举。 */
export type DesktopEditAction = (typeof DESKTOP_EDIT_ACTIONS)[number]

/** 窗口画布底层的系统合成材质类别。 */
export type DesktopCanvasComposition = 'transparent' | 'mica' | 'acrylic' | 'opaque'

/** 跨平台统一的窗口外角半径（18 DIP），Windows 与 macOS 共用此基准并按 8px 外缘留白同心推导 10px 内部浮岛圆角。 */
export const DESKTOP_WINDOW_CORNER_RADIUS = 18

/** Windows 11 系统默认 DWM `DWMWCP_ROUND` 半径常量（仅供历史兼容参考；实际外窗已拉齐至 18 DIP）。 */
export const WINDOWS_NATIVE_CORNER_RADIUS = 8

/** Windows 矢量圆角裁剪的原生像素矩形描述（实色降级与非 Windows 平台为空）。 */
export interface DesktopCanvasClip {
  width: number
  height: number
  radius: number
}

/** 主进程向受信任本地页面同步的窗口状态快照。 */
export interface DesktopWindowState {
  platform: string
  maximized: boolean
  maximizable: boolean
  minimizable: boolean
  fullscreen?: boolean | undefined
  canvasComposition: DesktopCanvasComposition
  cornerRadius: number
  canvasClip?: DesktopCanvasClip | undefined
}

const MAX_FRACTIONAL_CLIP_DELTA_DIP = 2

function clampFractionalClipDelta(viewportSize: number, clipSizeDip: number): number {
  const delta = viewportSize - clipSizeDip
  // 仅修正分数 DPI 取整造成的 0..2 DIP 边缘余量；异步缩放或 DPI 切换瞬间的较大差值归零，避免大面积裁切内容。
  return delta > 0 && delta <= MAX_FRACTIONAL_CLIP_DELTA_DIP ? delta : 0
}

/**
 * 计算前端根文档所需的附加抗锯齿裁剪样式。
 * Windows 矢量圆角合成模式（`acrylic`）下按真实物理像素尺寸对齐 18 DIP 圆弧并裁掉分数缩放余量；
 * 最大化/全屏、实色降级与 macOS 系统窗口返回零裁剪。
 */
export function windowClipStyle(
  state: DesktopWindowState,
  viewport: { width: number; height: number; scale: number },
): { radius: number; right: number; bottom: number } {
  if (state.canvasComposition !== 'acrylic') {
    return { radius: 0, right: 0, bottom: 0 }
  }
  const clip = state.canvasClip
  if (clip === undefined) {
    return { radius: state.cornerRadius, right: 0, bottom: 0 }
  }
  const scale = viewport.scale > 0 ? viewport.scale : 1
  return {
    radius: clip.radius / scale,
    right: clampFractionalClipDelta(viewport.width, clip.width / scale),
    bottom: clampFractionalClipDelta(viewport.height, clip.height / scale),
  }
}
