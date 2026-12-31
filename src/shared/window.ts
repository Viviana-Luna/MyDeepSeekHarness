/**
 * 桌面窗口控制、系统合成模式与矢量圆角裁剪共享契约。
 *
 * 供主进程窗口控制器、preload 桥接与 renderer 顶栏控制模块共享，保持平台与框架无关。
 * 本模块不包含状态或句柄，无需显式清理。
 */

/** 桌面窗口读写、控制、编辑与状态推送 IPC 通道表。 */
export const DESKTOP_WINDOW_CHANNELS = Object.freeze({
  read: 'dsh-desktop:window:read',
  act: 'dsh-desktop:window:act',
  edit: 'dsh-desktop:window:edit',
  changed: 'dsh-desktop:window:changed',
})

/** 允许受信任本地 renderer 请求执行的窗口控制动作。 */
export type DesktopWindowAction =
  'minimize' | 'toggle-maximize' | 'toggle-fullscreen' | 'close' | 'hide-to-tray'

/** 允许受信任本地 renderer 通过系统菜单触发的原生编辑动作白名单（不返回剪贴板内容）。 */
export const DESKTOP_EDIT_ACTIONS = Object.freeze([
  'cut',
  'copy',
  'paste',
  'pasteAndMatchStyle',
  'selectAll',
] as const)

/** 受信任本地窗口原生编辑动作类型。 */
export type DesktopEditAction = (typeof DESKTOP_EDIT_ACTIONS)[number]

/** 窗口画布底层的原生合成材质模式。 */
export type DesktopCanvasComposition = 'transparent' | 'mica' | 'acrylic' | 'opaque'

/** 跨平台统一的非最大化外窗圆角半径（26 DIP），配合 8px 外缘留白同心推导 18px 内部浮岛圆角。 */
export const DESKTOP_WINDOW_CORNER_RADIUS = 26

/** Windows 11 原生 DWM `DWMWCP_ROUND` 默认圆角常量，仅保留作历史参考。 */
export const WINDOWS_NATIVE_CORNER_RADIUS = 8

/** Windows 矢量圆角裁剪的物理像素矩形与圆角描述（实色降级与非 Windows 平台为 undefined）。 */
export interface DesktopCanvasClip {
  width: number
  height: number
  radius: number
}

/** 主进程向受信任本地 renderer 广播的窗口状态快照。 */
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

const MAX_SUBPIXEL_CLIP_OVERHANG_DIP = 2

function resolveSubpixelOverhang(viewportExtent: number, clipExtentDip: number): number {
  const overhang = viewportExtent - clipExtentDip
  // 仅吸收分数 DPI 取整引起的 0..2 DIP 细微边缘溢出；窗口异步缩放或跨屏切换产生的大差值归零，避免错裁正文。
  return overhang > 0 && overhang <= MAX_SUBPIXEL_CLIP_OVERHANG_DIP ? overhang : 0
}

/**
 * 计算前端根文档用于消除锯齿与分数 DPI 溢出的附加裁剪样式。
 * 仅 Windows `acrylic` 合成模式按物理像素区域换算圆角与右/底边余量；其余模式统一返回零裁剪。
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
  const pixelScale = viewport.scale > 0 ? viewport.scale : 1
  return {
    radius: clip.radius / pixelScale,
    right: resolveSubpixelOverhang(viewport.width, clip.width / pixelScale),
    bottom: resolveSubpixelOverhang(viewport.height, clip.height / pixelScale),
  }
}
