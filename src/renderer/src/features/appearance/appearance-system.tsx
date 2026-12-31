/**
 * 桌面外观系统：将桌面设置同步投影为工作台 CSS 变量与 Ant Design 主题配置。
 * 运行在 renderer；持有系统配色与减少动态媒体查询监听，在组件卸载时移除。
 */
import { ConfigProvider, theme, type ThemeConfig } from 'antd'
import zhCN from 'antd/es/locale/zh_CN.js'
import { GlassProvider } from 'my-liquid-glass-ui'
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'

import {
  DEFAULT_DESKTOP_EMPTY_CONVERSATION_POSITION,
  DESKTOP_EMPTY_CONVERSATION_POSITIONS,
  DESKTOP_FONT_SIZE_RANGE,
  DESKTOP_ISLAND_GAP_RANGE,
  type DesktopEmptyConversationPosition,
} from '../../../../shared/appearance.ts'
import { useWorkspaceSelector } from '../../hooks/useWorkspaceSelector.ts'
import type { DesktopFontFamily, DesktopSettings } from '../../platform/contracts.ts'
import {
  bindRootCanvasImageUrl,
  isSafeBackgroundDataUrl,
  unbindRootCanvasImageUrl,
} from './canvas-image-url.ts'
import { CANVAS_PRESETS, resolveCanvasPreset } from './canvas-presets.ts'

/** 固定默认画布不透明度（对应 32% 默认透明度），不再受旧版自定义滑块配置影响。 */
const FIXED_CANVAS_ALPHA = '0.68'

/** 固定默认内容区可读性遮罩不透明度，与 tokens.css 默认基线保持一致。 */
const FIXED_SCRIM_ALPHA = '0.84'

/** 固定官方浮岛间隙像素值，避免旧配置中的异常间隙导致布局失真。 */
const FIXED_ISLAND_GAP = `${String(DESKTOP_ISLAND_GAP_RANGE.default)}px`

/** 界面字体预设的展示文案与 CSS 字体族定义。 */
export interface FontPreset {
  readonly label: string
  readonly detail: string
  readonly cssValue: string
}

/** 内置可选界面字体预设表。 */
export const FONT_PRESETS: Readonly<Record<DesktopFontFamily, FontPreset>> = {
  system: {
    label: '系统字体',
    detail: '匹配系统原生界面',
    cssValue:
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif',
  },
  humanist: {
    label: '人文无衬线',
    detail: '更适合长文本阅读',
    cssValue: '"Avenir Next", Avenir, "Segoe UI", "PingFang SC", sans-serif',
  },
  monospace: {
    label: '等宽字体',
    detail: '保持统一的编程节奏',
    cssValue:
      'ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, "PingFang SC", "Microsoft YaHei", monospace',
  },
}

/** 主题色快捷色板预设列表。 */
export const ACCENT_PRESETS = [
  { label: '深海蓝', value: '#4d6bfe' },
  { label: '湖蓝', value: '#2d8dbd' },
  { label: '松绿', value: '#2f9d77' },
  { label: '暖橙', value: '#d97745' },
  { label: '莓红', value: '#c45a84' },
  { label: '紫藤', value: '#8069d4' },
] as const

function fontSizeVariables(fontSize: number): Readonly<Record<string, number>> {
  return {
    '--text-caption': Math.max(11, fontSize - 3),
    '--text-meta': Math.max(12, fontSize - 2),
    '--text-control': Math.max(12, fontSize - 1),
    '--text-body': fontSize,
    '--text-title': fontSize + 1,
    '--text-brand': fontSize + 2,
  }
}

function linearChannel(value: number): number {
  const normalized = value / 255
  return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
}

function relativeLuminance(color: string): number {
  const red = Number.parseInt(color.slice(1, 3), 16)
  const green = Number.parseInt(color.slice(3, 5), 16)
  const blue = Number.parseInt(color.slice(5, 7), 16)
  return 0.2126 * linearChannel(red) + 0.7152 * linearChannel(green) + 0.0722 * linearChannel(blue)
}

/**
 * 按感知相对亮度决定主题色上的前景文字颜色。
 * 传统 WCAG 2.x 的 0.179 拐点会在深海蓝（#4d6bfe）等中饱和彩色上误判为纯黑；
 * 采用 0.42 亮色阈值后，官方 6 套品牌色均使用清晰纯白前景，仅浅黄/浅粉等高亮底色回退纯黑。
 */
const LIGHT_ACCENT_LUMINANCE_THRESHOLD = 0.42

/** 根据主题色亮度返回高可读性的纯白或纯黑前景色，用于主按钮、发送键与选中标记。 */
export function accentContrastColor(accentColor: string): '#ffffff' | '#000000' {
  return relativeLuminance(accentColor) >= LIGHT_ACCENT_LUMINANCE_THRESHOLD ? '#000000' : '#ffffff'
}

function setStylePropertyIfChanged(root: HTMLElement, name: string, value: string): void {
  if (root.style.getPropertyValue(name) !== value) {
    root.style.setProperty(name, value)
  }
}

function removeStylePropertyIfPresent(root: HTMLElement, name: string): void {
  if (root.style.getPropertyValue(name) !== '') {
    root.style.removeProperty(name)
  }
}

function setDatasetIfChanged(root: HTMLElement, key: string, value: string): void {
  if (root.dataset[key] !== value) {
    root.dataset[key] = value
  }
}

function resolveEmptyConversationPosition(
  position: DesktopEmptyConversationPosition | undefined,
): DesktopEmptyConversationPosition {
  if (position !== undefined && DESKTOP_EMPTY_CONVERSATION_POSITIONS.includes(position)) {
    return position
  }
  return DEFAULT_DESKTOP_EMPTY_CONVERSATION_POSITION
}

/**
 * 将桌面外观设置写入目标根节点的数据属性与 CSS 变量。
 * 保留画布自定义背景图与内置抽象肌理预设投影，同时维持官方默认浮岛间隙与通透度基线；
 * 自定义背景图经短 `blob:` Object URL 投影，避免超过 2 MiB 的 Data URL 被 CSS 变量静默截断。
 */
export function applyAppearance(
  settings: DesktopSettings | null,
  root: HTMLElement = document.documentElement,
): void {
  if (settings === null) return
  setDatasetIfChanged(root, 'colorScheme', settings.colorScheme)
  setDatasetIfChanged(root, 'canvasColorScheme', 'follow-interface')
  const presetId = resolveCanvasPreset(settings.canvasPreset)
  const preset = CANVAS_PRESETS[presetId]
  setDatasetIfChanged(root, 'canvasPreset', presetId)
  setDatasetIfChanged(
    root,
    'emptyConversationPosition',
    resolveEmptyConversationPosition(settings.emptyConversationPosition),
  )
  const nextColorScheme = settings.colorScheme === 'system' ? 'dark light' : settings.colorScheme
  if (root.style.colorScheme !== nextColorScheme) {
    root.style.colorScheme = nextColorScheme
  }
  setStylePropertyIfChanged(root, '--accent', settings.accentColor)
  setStylePropertyIfChanged(root, '--accent-contrast', accentContrastColor(settings.accentColor))
  // 浮岛间隙、通透度与遮罩维持官方基线，防止旧配置异常值破坏窗口可读性与缩放边界。
  setStylePropertyIfChanged(root, '--canvas-alpha', FIXED_CANVAS_ALPHA)
  setStylePropertyIfChanged(root, '--canvas-layer-bg', 'var(--canvas-bg)')
  setStylePropertyIfChanged(root, '--scrim-alpha', FIXED_SCRIM_ALPHA)
  setStylePropertyIfChanged(root, '--font-ui', FONT_PRESETS[settings.fontFamily].cssValue)
  // 代码排版由内置样式统一决定；兼容读取的旧设置不再覆盖代码区域。
  removeStylePropertyIfPresent(root, '--code-editor-font-size')
  removeStylePropertyIfPresent(root, '--code-editor-line-height')
  removeStylePropertyIfPresent(root, '--code-editor-font-ligatures')
  setStylePropertyIfChanged(root, '--window-gap', FIXED_ISLAND_GAP)
  setStylePropertyIfChanged(root, '--window-edge', FIXED_ISLAND_GAP)
  for (const [name, value] of Object.entries(fontSizeVariables(settings.fontSize))) {
    setStylePropertyIfChanged(root, name, `${String(value)}px`)
  }
  const customCanvas = isSafeBackgroundDataUrl(settings.backgrounds?.canvas)
    ? settings.backgrounds.canvas
    : null
  const boundCanvas = bindRootCanvasImageUrl(root, customCanvas)
  setStylePropertyIfChanged(root, '--canvas-image', boundCanvas.cssValue)
  boundCanvas.finalize()
  setDatasetIfChanged(root, 'customCanvas', customCanvas === null ? 'false' : 'true')
  setStylePropertyIfChanged(
    root,
    '--canvas-pattern-image',
    customCanvas === null && preset.hasPattern ? preset.patternUrl : 'none',
  )
  setStylePropertyIfChanged(root, '--canvas-pattern-size', preset.patternSize)
  setStylePropertyIfChanged(root, '--canvas-preset-gradient-light', preset.lightGradient)
  setStylePropertyIfChanged(root, '--canvas-preset-gradient-dark', preset.darkGradient)
  setStylePropertyIfChanged(root, '--canvas-pattern-color-light', preset.lightPatternColor)
  setStylePropertyIfChanged(root, '--canvas-pattern-color-dark', preset.darkPatternColor)
  setStylePropertyIfChanged(root, '--canvas-pattern-fill-light', preset.lightPatternFill)
  setStylePropertyIfChanged(root, '--canvas-pattern-fill-dark', preset.darkPatternFill)
  setStylePropertyIfChanged(root, '--canvas-pattern-opacity-light', preset.lightPatternOpacity)
  setStylePropertyIfChanged(root, '--canvas-pattern-opacity-dark', preset.darkPatternOpacity)
  setStylePropertyIfChanged(root, '--sidebar-image', 'none')
  setStylePropertyIfChanged(root, '--content-image', 'none')
}

const ANT_BUTTON_CONFIG = { autoInsertSpace: false } as const

/** 透传布局盒，确保外层 GlassProvider 容器不影响 #root 与浮岛外壳的视口贴合定位。 */
const GLASS_PROVIDER_STYLE: CSSProperties = { display: 'contents' }

/** 外观主题提供者：用唯一一份设置同时驱动工作台 CSS 变量与 Ant Design 弹层主题。 */
export function AppearanceSystem({ children }: { children: ReactNode }) {
  const settings = useWorkspaceSelector(snapshot => snapshot.settings)
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia('(prefers-color-scheme: dark)').matches,
  )
  // 首帧禁用动效，使 Ant Design 从首次挂载就保留 MotionProvider；偏好变化不再重建终端等工作区。
  const [reducedMotion, setReducedMotion] = useState(true)
  const [systemReducedMotion, setSystemReducedMotion] = useState(
    () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )

  useEffect(() => {
    const dark = window.matchMedia('(prefers-color-scheme: dark)')
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => {
      setSystemDark(dark.matches)
      setReducedMotion(motion.matches)
      setSystemReducedMotion(motion.matches)
    }
    update()
    dark.addEventListener('change', update)
    motion.addEventListener('change', update)
    return () => {
      dark.removeEventListener('change', update)
      motion.removeEventListener('change', update)
    }
  }, [])
  const isDark =
    settings?.colorScheme === 'dark' ||
    ((settings?.colorScheme ?? 'system') === 'system' && systemDark)
  const accentColor = settings?.accentColor ?? ACCENT_PRESETS[0].value

  useLayoutEffect(() => {
    const root = document.documentElement
    applyAppearance(settings, root)
    // 合并主题与强调色写入，避免启动期连续触发根节点 MutationObserver 导致液态玻璃层多次全量重绘。
    setDatasetIfChanged(root, 'mlgTheme', isDark ? 'dark' : 'light')
    setStylePropertyIfChanged(root, '--mlg-accent', accentColor)
  }, [accentColor, isDark, settings])

  useEffect(
    () => () => {
      unbindRootCanvasImageUrl(document.documentElement)
    },
    [],
  )

  const antTheme = useMemo<ThemeConfig>(() => {
    const baseFontSize = settings?.fontSize ?? DESKTOP_FONT_SIZE_RANGE.default
    const smallFontSize = Math.max(11, baseFontSize - 1)
    return {
      algorithm: isDark ? theme.darkAlgorithm : theme.defaultAlgorithm,
      token: {
        colorPrimary: accentColor,
        fontFamily: FONT_PRESETS[settings?.fontFamily ?? 'system'].cssValue,
        fontSize: baseFontSize,
        controlHeight: 34,
        borderRadius: 8,
        motion: !reducedMotion,
      },
      components: {
        Button: {
          borderRadius: 10,
          borderRadiusSM: 8,
          borderRadiusLG: 11,
          controlHeight: 32,
          controlHeightSM: 26,
          controlHeightLG: 36,
          paddingInline: 12,
          paddingInlineSM: 10,
          paddingInlineLG: 16,
          fontWeight: 500,
          iconGap: 6,
          contentFontSize: baseFontSize,
          contentFontSizeSM: smallFontSize,
          contentFontSizeLG: baseFontSize + 1,
          primaryColor: accentContrastColor(accentColor),
          defaultShadow: 'none',
          primaryShadow: 'none',
          dangerShadow: 'none',
        },
      },
    }
  }, [accentColor, isDark, reducedMotion, settings])

  return (
    <ConfigProvider locale={zhCN} theme={antTheme} button={ANT_BUTTON_CONFIG}>
      <GlassProvider
        theme={isDark ? 'dark' : 'light'}
        tempo={systemReducedMotion ? 'quick' : 'default'}
        accentColor={accentColor}
        syncDocumentRoot={false}
        style={GLASS_PROVIDER_STYLE}
      >
        {children}
      </GlassProvider>
    </ConfigProvider>
  )
}
