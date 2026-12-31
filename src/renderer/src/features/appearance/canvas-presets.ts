/**
 * 桌面画布预设与电报风格无缝高密涂鸦图案定义：为外观系统与外观设置页提供统一数据来源。
 * 内置预设精简为「深海极光」（高密鲸海涂鸦 + 多点渐变发光暗纹）与「纯净纯色」两项。
 * 运行在 renderer；仅导出静态只读常量与纯解析函数，不持有运行时资源。
 */
import {
  DEFAULT_DESKTOP_CANVAS_PRESET,
  DESKTOP_CANVAS_PRESETS,
  type DesktopCanvasPreset,
} from '../../../../shared/appearance.ts'
import { WHALE_AURORA_PATTERN_URL } from './whale-aurora-pattern.ts'

/** 单个内置画布预设的展示元数据、底板背景与多点渐变图案参数。 */
export interface CanvasPresetDescriptor {
  readonly id: DesktopCanvasPreset
  readonly label: string
  readonly detail: string
  readonly hasPattern: boolean
  readonly patternUrl: string
  readonly patternSize: string
  readonly previewPatternSize: string
  readonly lightGradient: string
  readonly darkGradient: string
  readonly lightPatternColor: string
  readonly darkPatternColor: string
  readonly lightPatternFill: string
  readonly darkPatternFill: string
  readonly lightPatternOpacity: string
  readonly darkPatternOpacity: string
}

const AURORA_DARK_BASE = [
  'radial-gradient(62% 58% at 14% 16%, rgb(56 168 232 / 0.16), transparent 68%)',
  'radial-gradient(56% 56% at 86% 20%, rgb(139 92 246 / 0.15), transparent 68%)',
  'radial-gradient(58% 58% at 22% 88%, rgb(45 212 191 / 0.13), transparent 70%)',
  'radial-gradient(55% 55% at 84% 84%, rgb(96 135 255 / 0.14), transparent 70%)',
  'linear-gradient(155deg, #10131a 0%, #131722 52%, #101219 100%)',
].join(', ')

const AURORA_DARK_PATTERN_FILL = [
  'radial-gradient(58% 54% at 12% 16%, #5ee7ff 0%, transparent 64%)',
  'radial-gradient(56% 56% at 88% 18%, #b392ff 0%, transparent 64%)',
  'radial-gradient(58% 58% at 18% 88%, #4bf0c8 0%, transparent 66%)',
  'radial-gradient(58% 56% at 86% 86%, #6fa2ff 0%, transparent 66%)',
  'linear-gradient(135deg, #6dc4ff 0%, #99a6ff 50%, #5ce2d2 100%)',
].join(', ')

const AURORA_LIGHT_BASE = [
  'radial-gradient(64% 60% at 14% 14%, #d6eaf9 0%, transparent 66%)',
  'radial-gradient(60% 58% at 88% 18%, #e4def7 0%, transparent 66%)',
  'radial-gradient(62% 60% at 18% 88%, #d6efe9 0%, transparent 68%)',
  'radial-gradient(58% 56% at 84% 86%, #e7edf8 0%, transparent 68%)',
  'linear-gradient(145deg, #e7eef6 0%, #eef0f6 52%, #e6f0ef 100%)',
].join(', ')

const AURORA_LIGHT_PATTERN_FILL = [
  'radial-gradient(60% 60% at 15% 15%, #2b6f9e 0%, transparent 65%)',
  'radial-gradient(60% 60% at 85% 20%, #584c9c 0%, transparent 65%)',
  'radial-gradient(60% 60% at 20% 85%, #257a72 0%, transparent 65%)',
  'linear-gradient(135deg, #3a6085 0%, #53508a 52%, #2f7572 100%)',
].join(', ')

export { WHALE_AURORA_PATTERN_URL }

/** 内置画布背景预设注册表，保持与 `DESKTOP_CANVAS_PRESETS` 一一对应。 */
export const CANVAS_PRESETS: Readonly<Record<DesktopCanvasPreset, CanvasPresetDescriptor>> = {
  aurora: {
    id: 'aurora',
    label: '深海极光',
    detail: '鲸海高密度手绘暗纹配多点极光渐变，深色泛微光、浅色如海雾',
    hasPattern: true,
    patternUrl: WHALE_AURORA_PATTERN_URL,
    patternSize: '360px 360px',
    previewPatternSize: '150px 150px',
    lightGradient: AURORA_LIGHT_BASE,
    darkGradient: AURORA_DARK_BASE,
    lightPatternColor: '#3a6085',
    darkPatternColor: '#6dc4ff',
    lightPatternFill: AURORA_LIGHT_PATTERN_FILL,
    darkPatternFill: AURORA_DARK_PATTERN_FILL,
    lightPatternOpacity: '0.16',
    darkPatternOpacity: '0.24',
  },
  clean: {
    id: 'clean',
    label: '纯净纯色',
    detail: '无图案纯色画布，深浅模式自动切换中性纯底',
    hasPattern: false,
    patternUrl: 'none',
    patternSize: 'auto',
    previewPatternSize: 'auto',
    lightGradient: 'linear-gradient(0deg, #eff0f3, #eff0f3)',
    darkGradient: 'linear-gradient(0deg, #212123, #212123)',
    lightPatternColor: 'transparent',
    darkPatternColor: 'transparent',
    lightPatternFill: 'none',
    darkPatternFill: 'none',
    lightPatternOpacity: '0',
    darkPatternOpacity: '0',
  },
}

/** 规范化画布预设标识，缺省或历史旧值安全回退到默认预设。 */
export function resolveCanvasPreset(
  value?: DesktopCanvasPreset | string | null,
): DesktopCanvasPreset {
  if (value === 'solid') return 'clean'
  if (typeof value === 'string' && (DESKTOP_CANVAS_PRESETS as readonly string[]).includes(value)) {
    return value as DesktopCanvasPreset
  }
  return DEFAULT_DESKTOP_CANVAS_PRESET
}
