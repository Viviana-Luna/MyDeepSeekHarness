/**
 * 桌面画布预设与无缝抽象肌理图案定义：为外观系统与外观设置页提供统一数据来源。
 * 运行在 renderer；仅导出静态只读常量与纯解析函数，不持有运行时资源。
 */
import {
  DEFAULT_DESKTOP_CANVAS_PRESET,
  DESKTOP_CANVAS_PRESETS,
  type DesktopCanvasPreset,
} from '../../../../shared/appearance.ts'

/** 单个内置画布预设的展示元数据、渐变底板与肌理图案参数。 */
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
}

function encodeSvgMaskUrl(svg: string): string {
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
}

/**
 * 480×480 无缝地形等高线肌理（所有跨边曲线首尾纵坐标与切线斜率严格匹配，1px 极细描边）。
 */
const CONTOUR_TILE_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="480" viewBox="0 0 480 480" fill="none" stroke="#000" stroke-width="1" stroke-linecap="round">',
  // 顶部贯通舒缓等高波纹组
  '<path d="M0 32 C80 10 160 54 240 32 S400 54 480 32"/>',
  '<path d="M0 64 C84 36 164 88 244 62 C324 36 400 84 480 64"/>',
  '<path d="M0 98 C92 66 168 124 252 94 C336 64 404 122 480 98"/>',
  // 中部地形起伏轮廓
  '<path d="M0 194 C78 168 158 224 238 192 C318 160 398 220 480 194"/>',
  '<path d="M0 232 C86 202 166 260 246 228 C326 196 402 258 480 232"/>',
  '<path d="M0 272 C90 242 170 296 250 268 C330 240 404 294 480 272"/>',
  // 下部平滑延伸等高线
  '<path d="M0 374 C82 346 162 402 242 372 C322 342 400 400 480 374"/>',
  '<path d="M0 412 C86 388 166 438 246 410 C326 382 402 436 480 412"/>',
  '<path d="M0 448 C80 430 160 468 240 448 S400 468 480 448"/>',
  // 左上缓坡闭合等高环（3 层同心有机曲线）
  '<path d="M72 138 C76 112 118 104 152 114 C186 124 196 146 184 166 C172 186 124 190 94 176 C70 165 68 156 72 138 Z"/>',
  '<path d="M96 140 C99 124 124 120 146 126 C166 132 172 146 164 158 C156 170 126 172 108 162 C95 156 93 150 96 140 Z"/>',
  '<path d="M118 142 C121 135 134 134 144 138 C152 142 153 150 146 154 C138 158 122 156 118 148 Z"/>',
  // 右下缓坡闭合等高环（3 层同心有机曲线）
  '<path d="M294 316 C300 288 348 282 384 294 C418 306 428 332 412 350 C396 368 344 370 314 354 C292 342 288 332 294 316 Z"/>',
  '<path d="M318 318 C322 302 350 298 374 306 C394 314 400 330 390 342 C380 352 348 354 330 344 C317 337 315 328 318 318 Z"/>',
  '<path d="M342 322 C345 314 360 314 370 318 C378 322 378 330 370 334 C360 338 344 335 342 328 Z"/>',
  // 跨左右接缝的微鞍环（x=0 与 x=480 成对镜像闭合）
  '<path d="M446 138 C454 122 470 116 480 118 M0 118 C16 120 34 132 30 148 C26 164 10 170 0 168 M480 168 C462 166 438 154 446 138"/>',
  '</svg>',
].join('')

/**
 * 48×48 瑞士建筑点阵肌理：极细微点阵配间隔十字刻度，克制精准。
 */
const DRAFTING_TILE_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48" fill="none">',
  '<path d="M0 0h3.5M0 0v3.5M48 0h-3.5M48 0v3.5M0 48h3.5M0 48v-3.5M48 48h-3.5M48 48v-3.5" stroke="#000" stroke-width="0.9"/>',
  '<circle cx="24" cy="0" r="0.85" fill="#000"/><circle cx="24" cy="48" r="0.85" fill="#000"/>',
  '<circle cx="0" cy="24" r="0.85" fill="#000"/><circle cx="48" cy="24" r="0.85" fill="#000"/>',
  '<circle cx="24" cy="24" r="0.85" fill="#000"/>',
  '</svg>',
].join('')

/**
 * 240×120 丝绸波纹细线肌理：柔和平行波浪细线，随视口自然铺展无网格感。
 */
const SILK_WAVE_TILE_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120" viewBox="0 0 240 120" fill="none" stroke="#000" stroke-width="0.9" stroke-linecap="round">',
  '<path d="M0 15 C40 5 80 25 120 15 S200 25 240 15"/>',
  '<path d="M0 39 C44 27 84 51 124 39 S204 51 240 39"/>',
  '<path d="M0 63 C38 53 78 73 118 63 S198 73 240 63"/>',
  '<path d="M0 87 C42 75 82 99 122 87 S202 99 240 87"/>',
  '<path d="M0 111 C40 101 80 121 120 111 S200 121 240 111"/>',
  '</svg>',
].join('')

/** 无缝地形等高线 SVG Mask URL。 */
export const CONTOUR_PATTERN_URL = encodeSvgMaskUrl(CONTOUR_TILE_SVG)

/** 建筑点阵 SVG Mask URL。 */
export const DRAFTING_PATTERN_URL = encodeSvgMaskUrl(DRAFTING_TILE_SVG)

/** 丝绸波纹 SVG Mask URL。 */
export const SILK_WAVE_PATTERN_URL = encodeSvgMaskUrl(SILK_WAVE_TILE_SVG)

/** 内置画布背景预设注册表，保持与 `DESKTOP_CANVAS_PRESETS` 一一对应。 */
export const CANVAS_PRESETS: Readonly<Record<DesktopCanvasPreset, CanvasPresetDescriptor>> = {
  contour: {
    id: 'contour',
    label: '极简等高线',
    detail: '纯净中性灰白与深黑碳灰，配极细地形等高线暗纹，百搭任意主题色',
    hasPattern: true,
    patternUrl: CONTOUR_PATTERN_URL,
    patternSize: '480px 480px',
    previewPatternSize: '180px 180px',
    lightGradient: 'linear-gradient(155deg, #eff0f3 0%, #e7e9ee 54%, #edeef2 100%)',
    darkGradient: 'linear-gradient(155deg, #212123 0%, #252527 54%, #202022 100%)',
    lightPatternColor: 'rgb(28 30 36 / 0.078)',
    darkPatternColor: 'rgb(255 255 255 / 0.07)',
  },
  drafting: {
    id: 'drafting',
    label: '建筑点阵',
    detail: '纯中性工作室底色与极细点阵十字刻度，利落通透',
    hasPattern: true,
    patternUrl: DRAFTING_PATTERN_URL,
    patternSize: '48px 48px',
    previewPatternSize: '20px 20px',
    lightGradient: 'linear-gradient(155deg, #eff0f3 0%, #e7e8ec 56%, #edeef1 100%)',
    darkGradient: 'linear-gradient(155deg, #212123 0%, #252527 56%, #202022 100%)',
    lightPatternColor: 'rgb(28 30 36 / 0.13)',
    darkPatternColor: 'rgb(255 255 255 / 0.115)',
  },
  mist: {
    id: 'mist',
    label: '冷雾波纹',
    detail: '克制低饱和银雾灰蓝与深石墨夜色，配极细丝绸波纹',
    hasPattern: true,
    patternUrl: SILK_WAVE_PATTERN_URL,
    patternSize: '240px 120px',
    previewPatternSize: '96px 48px',
    lightGradient: 'linear-gradient(155deg, #ecf0f5 0%, #e4e8f0 54%, #ebeff4 100%)',
    darkGradient: 'linear-gradient(155deg, #202227 0%, #24272d 54%, #1f2126 100%)',
    lightPatternColor: 'rgb(34 46 66 / 0.078)',
    darkPatternColor: 'rgb(225 234 248 / 0.07)',
  },
  linen: {
    id: 'linen',
    label: '暖纸肌理',
    detail: '低饱和温润原纸灰与暖炭黑，配柔和等高线暗纹',
    hasPattern: true,
    patternUrl: CONTOUR_PATTERN_URL,
    patternSize: '480px 480px',
    previewPatternSize: '180px 180px',
    lightGradient: 'linear-gradient(155deg, #f1efe9 0%, #e9e5de 54%, #efede7 100%)',
    darkGradient: 'linear-gradient(155deg, #242321 0%, #282725 54%, #232220 100%)',
    lightPatternColor: 'rgb(60 52 44 / 0.078)',
    darkPatternColor: 'rgb(242 234 222 / 0.07)',
  },
  clean: {
    id: 'clean',
    label: '纯净素底',
    detail: '极简中性柔光渐变画布，无底纹干扰',
    hasPattern: false,
    patternUrl: 'none',
    patternSize: 'auto',
    previewPatternSize: 'auto',
    lightGradient: 'linear-gradient(155deg, #eff0f3 0%, #e6e8ed 54%, #edeef2 100%)',
    darkGradient: 'linear-gradient(155deg, #212123 0%, #252527 54%, #202022 100%)',
    lightPatternColor: 'transparent',
    darkPatternColor: 'transparent',
  },
}

/** 规范化画布预设标识，缺省或未知值安全回退到默认预设。 */
export function resolveCanvasPreset(
  value?: DesktopCanvasPreset | string | null,
): DesktopCanvasPreset {
  if (typeof value === 'string' && (DESKTOP_CANVAS_PRESETS as readonly string[]).includes(value)) {
    return value as DesktopCanvasPreset
  }
  return DEFAULT_DESKTOP_CANVAS_PRESET
}
