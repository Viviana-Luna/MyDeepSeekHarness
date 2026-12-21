/**
 * 紧凑桌面控件液态玻璃底面：为模型、项目、模式、权限与 ACP 选择器胶囊提供统一的
 * WebGL2 光学折射层与明暗细描边，并关闭外溢落影以保持 28–30px 紧凑工具栏几何稳定。
 * 运行在 renderer；底层引擎生命周期由 my-liquid-glass-ui 的 GlassLayer 托管。
 */
import { GlassLayer, useGlassConfig, type GlassOptics } from 'my-liquid-glass-ui'
import { useMemo } from 'react'

/** 紧凑胶囊控件的共享光学参数。 */
export const GLASS_CONTROL_PILL_OPTICS: GlassOptics = {
  shadow: 0,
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
  /** 覆写磨砂模糊半径（像素，默认 6）。 */
  readonly blur?: number | undefined
  /** 强调态（例如 Plan / Turbo 激活胶囊）略微提亮边缘高光。 */
  readonly active?: boolean | undefined
}

/** 放在 `data-glass-host=""` 按钮首子位置，呈现随明暗主题即时重绘的液态玻璃胶囊。 */
export function GlassControlLayer({
  disabled = false,
  blur = 6,
  active = false,
}: GlassControlLayerProps) {
  const { isDark } = useGlassConfig()
  const darkBorderAlpha = active ? 0.24 : 0.16
  const lightBorderAlpha = active ? 0.14 : 0.08
  const darkTint = active ? 0.64 : 0.56
  const lightTint = active ? 0.84 : 0.78

  const optics = useMemo<GlassOptics>(
    () => ({
      ...GLASS_CONTROL_PILL_OPTICS,
      tintColor: isDark ? '#26272c' : '#ffffff',
      borderColor: isDark ? '#ffffff' : '#000000',
      borderAlpha: isDark ? darkBorderAlpha : lightBorderAlpha,
      dark: {
        tintColor: '#26272c',
        tint: darkTint,
        borderColor: '#ffffff',
        borderAlpha: darkBorderAlpha,
      },
    }),
    [darkBorderAlpha, darkTint, isDark, lightBorderAlpha],
  )

  return (
    <GlassLayer
      material="clear"
      tint={isDark ? darkTint : lightTint}
      blur={blur}
      optics={optics}
      pull={false}
      swell={false}
      disabled={disabled}
    />
  )
}

/** 与 my-liquid-glass-ui `GlassMessageBubble` 同源的用户消息气泡光学参数。 */
export const GLASS_USER_BUBBLE_OPTICS: GlassOptics = {
  bendMode: 'radial',
  borderColor: '#000000',
  borderAlpha: 0.08,
  borderWidth: 0.65,
  outlineColor: '#000000',
  outlineAlpha: 0,
  outlineWidth: 0.1,
  frostMix: 0.94,
  frostEdge: 1.08,
  saturation: 1.4,
  refraction: 0.85,
  bendDepth: 0.62,
  bendCurve: 12,
  dispersion: 0,
  magnify: 0,
  light: 0,
  cursorLight: false,
  shadow: 0,
  dark: {
    tintColor: '#26272c',
    tint: 0.66,
    borderColor: '#ffffff',
    borderAlpha: 0.28,
    outlineColor: '#000000',
    outlineAlpha: 0.18,
  },
}

const BUBBLE_SHADOW_LIGHT = '0 4px 16px rgb(0 0 0 / 0.055), 0 1px 2px rgb(0 0 0 / 0.04)'
const BUBBLE_SHADOW_DARK = '0 6px 20px rgb(0 0 0 / 0.26), inset 0 1px 0 rgb(255 255 255 / 0.08)'

/** 放在用户消息气泡 `data-glass-host=""` 首子位置，与组件库 `GlassMessageBubble` 保持 1:1 光学一致。 */
export function GlassBubbleLayer() {
  const { isDark } = useGlassConfig()
  // Windows 100% 缩放下，文字叠在 WebGL2 canvas 之上会让气泡内文字退化为灰阶抗锯齿；
  // Windows 端改由实感半透底色与外阴影呈现气泡质感，保留 ClearType 亚像素清晰度。
  const skipWebglBackdrop =
    typeof document !== 'undefined' && document.documentElement.dataset.platform === 'win32'

  const optics = useMemo<GlassOptics>(
    () => ({
      ...GLASS_USER_BUBBLE_OPTICS,
      tintColor: isDark ? '#26272c' : '#ffffff',
      borderColor: isDark ? '#ffffff' : '#000000',
      borderAlpha: isDark ? 0.28 : 0.08,
      outlineAlpha: isDark ? 0.18 : 0,
    }),
    [isDark],
  )

  if (skipWebglBackdrop) return null

  return (
    <>
      <GlassLayer
        material="clear"
        tint={isDark ? 0.66 : 0.82}
        blur={6}
        optics={optics}
        pull={false}
        swell={false}
      />
      <span
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: 0,
          borderRadius: 'inherit',
          pointerEvents: 'none',
          zIndex: -2,
          boxShadow: isDark ? BUBBLE_SHADOW_DARK : BUBBLE_SHADOW_LIGHT,
        }}
      />
    </>
  )
}
