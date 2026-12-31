/**
 * 紧凑桌面控件液态玻璃底面：为模型、项目、模式、权限与 ACP 选择器胶囊提供统一的
 * WebGL2 光学质感层与明暗细描边，并关闭外溢落影以保持 28–30px 紧凑工具栏几何稳定。
 * 使用 `material="tinted"` 读取宿主自身 CSS 底色，避免注册全局 `scroll` 监听与逐帧 `drawDom` 整页截图。
 * 运行在 renderer；底层引擎生命周期由 my-liquid-glass-ui 的 GlassLayer 托管。
 */
import { GlassLayer, useGlassConfig, type GlassOptics } from 'my-liquid-glass-ui'
import { useMemo } from 'react'

/** 紧凑胶囊控件的共享光学参数。 */
export const GLASS_CONTROL_PILL_OPTICS: GlassOptics = {
  shadow: 0,
  light: 0.9,
  rim: 0.85,
  bevel: 0.72,
  fresnel: 0.75,
  borderColor: '#000000',
  borderAlpha: 0.08,
  borderWidth: 1,
  dark: {
    tintColor: '#26272c',
    tint: 0.58,
    borderColor: '#ffffff',
    borderAlpha: 0.16,
  },
}

/** 紧凑选择器触发胶囊的液态玻璃层属性。 */
export interface GlassControlLayerProps {
  /** 禁用态下关闭 WebGL2 层，保持低对比度静息回退。 */
  readonly disabled?: boolean | undefined
  /** 保留兼容属性；tinted 材质不触发整页背景模糊截图。 */
  readonly blur?: number | undefined
  /** 强调态（例如 Plan / Turbo 激活胶囊）略微提亮边缘高光。 */
  readonly active?: boolean | undefined
}

/** 放在 `data-glass-host=""` 按钮首子位置，呈现不监听全局滚动的轻量 WebGL2 光学胶囊。 */
export function GlassControlLayer({ disabled = false, active = false }: GlassControlLayerProps) {
  const { isDark } = useGlassConfig()
  const darkBorderAlpha = active ? 0.24 : 0.16
  const lightBorderAlpha = active ? 0.14 : 0.08

  const optics = useMemo<GlassOptics>(
    () => ({
      ...GLASS_CONTROL_PILL_OPTICS,
      light: active ? 1.05 : 0.9,
      rim: active ? 1 : 0.85,
      borderColor: isDark ? '#ffffff' : '#000000',
      borderAlpha: isDark ? darkBorderAlpha : lightBorderAlpha,
      dark: {
        tintColor: '#26272c',
        tint: active ? 0.64 : 0.56,
        borderColor: '#ffffff',
        borderAlpha: darkBorderAlpha,
      },
    }),
    [active, darkBorderAlpha, isDark, lightBorderAlpha],
  )

  return (
    <GlassLayer material="tinted" optics={optics} pull={false} swell={false} disabled={disabled} />
  )
}
