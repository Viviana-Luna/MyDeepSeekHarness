/**
 * 桌面背景图层与裁剪请求的输入校验模块：从 `desktop-settings.ts` 拆出纯校验逻辑，
 * 供主进程 IPC 处理器与持久化存储共用。
 */

import { isRecord } from '../../shared/validation.ts'

/** 支持自定义背景图的桌面图层标识列表。 */
export const DESKTOP_BACKGROUND_LAYERS = ['canvas', 'sidebar', 'content'] as const

/** 桌面自定义背景图层标识。 */
export type DesktopBackgroundLayer = (typeof DESKTOP_BACKGROUND_LAYERS)[number]

/** 发起背景图片系统文件选择与预览准备的请求载荷。 */
export interface DesktopBackgroundChooseRequest {
  layer: DesktopBackgroundLayer
  targetAspectRatio: number
}

/** 背景图片选择成功后返回给裁剪弹窗的会话预览描述。 */
export interface DesktopBackgroundSelection {
  id: string
  layer: DesktopBackgroundLayer
  previewDataUrl: string
  sourceWidth: number
  sourceHeight: number
  targetAspectRatio: number
}

/** 归一化到源图宽高比例（0–1）的裁剪矩形。 */
export interface DesktopBackgroundCropRect {
  x: number
  y: number
  width: number
  height: number
}

/** 提交背景图裁剪结果并写入指定层文件的请求载荷。 */
export interface DesktopBackgroundApplyRequest {
  selectionId: string
  crop: DesktopBackgroundCropRect
}

const SELECTION_ID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu

/** 桌面设置与背景裁剪请求的输入校验错误。 */
export class DesktopSettingsValidationError extends Error {}

/** 拒绝包含白名单之外字段的输入对象。 */
export function rejectUnexpectedObjectKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
): void {
  const unknownKey = Object.keys(value).find(key => !allowed.has(key))
  if (unknownKey !== undefined) {
    throw new DesktopSettingsValidationError(`${prefix}：${unknownKey}`)
  }
}

/** 校验并规范化受支持的枚举字符串值。 */
export function normalizeEnumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  message: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new DesktopSettingsValidationError(message)
  }
  return value as T
}

function roundToSixDecimals(input: number): number {
  return Math.round(input * 1_000_000) / 1_000_000
}

function parseNormalizedCropRect(value: unknown): DesktopBackgroundCropRect {
  if (!isRecord(value)) throw new DesktopSettingsValidationError('背景图片裁剪区域必须是对象')
  rejectUnexpectedObjectKeys(
    value,
    new Set(['x', 'y', 'width', 'height']),
    '背景图片裁剪区域不支持字段',
  )
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    const coordinate = value[key]
    if (typeof coordinate !== 'number' || !Number.isFinite(coordinate)) {
      throw new DesktopSettingsValidationError('背景图片裁剪区域必须使用有限数值')
    }
  }
  const { x, y, width, height } = value as Record<'x' | 'y' | 'width' | 'height', number>
  if (
    x < 0 ||
    y < 0 ||
    width <= 0 ||
    height <= 0 ||
    width > 1 ||
    height > 1 ||
    x + width > 1.000_001 ||
    y + height > 1.000_001
  ) {
    throw new DesktopSettingsValidationError('背景图片裁剪区域必须完整位于源图范围内')
  }
  return {
    x: roundToSixDecimals(x),
    y: roundToSixDecimals(y),
    width: roundToSixDecimals(width),
    height: roundToSixDecimals(height),
  }
}

/** 校验并返回受支持的背景图层名称。 */
export function parseDesktopBackgroundLayer(value: unknown): DesktopBackgroundLayer {
  return normalizeEnumValue(
    value,
    DESKTOP_BACKGROUND_LAYERS,
    '背景目标必须是 canvas、sidebar 或 content',
  )
}

/** 校验背景图层数组且禁止重复项。 */
export function parseBackgroundLayers(value: unknown): DesktopBackgroundLayer[] {
  if (!Array.isArray(value)) throw new DesktopSettingsValidationError('背景层列表必须是数组')
  const backgroundLayers = value.map(parseDesktopBackgroundLayer)
  if (new Set(backgroundLayers).size !== backgroundLayers.length) {
    throw new DesktopSettingsValidationError('背景层列表不能包含重复项')
  }
  return backgroundLayers
}

/** 校验背景图文件选择请求，并将目标宽高比收敛到四位小数。 */
export function parseDesktopBackgroundChooseRequest(
  value: unknown,
): DesktopBackgroundChooseRequest {
  if (!isRecord(value)) throw new DesktopSettingsValidationError('背景图片选择请求必须是对象')
  rejectUnexpectedObjectKeys(
    value,
    new Set(['layer', 'targetAspectRatio']),
    '背景图片选择不支持字段',
  )
  if (
    typeof value.targetAspectRatio !== 'number' ||
    !Number.isFinite(value.targetAspectRatio) ||
    value.targetAspectRatio < 0.1 ||
    value.targetAspectRatio > 6
  ) {
    throw new DesktopSettingsValidationError('背景裁剪比例必须是 0.1 到 6 之间的有限数值')
  }
  return {
    layer: parseDesktopBackgroundLayer(value.layer),
    targetAspectRatio: Math.round(value.targetAspectRatio * 10_000) / 10_000,
  }
}

/** 校验一次性背景图片裁剪会话 UUID 标识。 */
export function parseDesktopBackgroundSelectionId(value: unknown): string {
  if (typeof value !== 'string' || !SELECTION_ID.test(value)) {
    throw new DesktopSettingsValidationError('背景图片选择标识无效或已经过期')
  }
  return value.toLowerCase()
}

/** 校验背景图裁剪提交请求，确保裁剪框位于归一化源图范围内。 */
export function parseDesktopBackgroundApplyRequest(value: unknown): DesktopBackgroundApplyRequest {
  if (!isRecord(value)) throw new DesktopSettingsValidationError('背景图片裁剪请求必须是对象')
  rejectUnexpectedObjectKeys(value, new Set(['selectionId', 'crop']), '背景图片裁剪不支持字段')
  return {
    selectionId: parseDesktopBackgroundSelectionId(value.selectionId),
    crop: parseNormalizedCropRect(value.crop),
  }
}
