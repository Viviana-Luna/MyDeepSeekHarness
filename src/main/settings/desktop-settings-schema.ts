/**
 * 桌面外观与通知设置的持久化结构、版本兼容模式与字段校验规则：运行在 Electron 主进程。
 * 统一规范化来自 IPC 的增量补丁和历史 v1–v7 磁盘配置文件，拒绝未知字段与越界值。
 */
import {
  DEFAULT_DESKTOP_CANVAS_PRESET,
  DEFAULT_DESKTOP_EMPTY_CONVERSATION_POSITION,
  DEFAULT_DESKTOP_TOAST_POSITION,
  DESKTOP_CANVAS_COLOR_SCHEMES,
  DESKTOP_CANVAS_PRESETS,
  DESKTOP_CLOSE_BEHAVIORS,
  DESKTOP_COLOR_SCHEMES,
  DESKTOP_EDITOR_FONT_SIZE_RANGE,
  DESKTOP_EDITOR_LINE_HEIGHTS,
  DESKTOP_EMPTY_CONVERSATION_POSITIONS,
  DESKTOP_FONT_FAMILIES,
  DESKTOP_FONT_SIZE_RANGE,
  DESKTOP_ISLAND_GAP_RANGE,
  DESKTOP_MARKDOWN_DEFAULT_VIEWS,
  DESKTOP_OS_NOTIFICATION_MODES,
  DESKTOP_TOAST_POSITIONS,
  type DesktopCanvasColorScheme,
  type DesktopCanvasPreset,
  type DesktopCloseBehavior,
  type DesktopColorScheme,
  type DesktopEditorLineHeight,
  type DesktopEmptyConversationPosition,
  type DesktopFontFamily,
  type DesktopMarkdownDefaultView,
  type DesktopOsNotificationMode,
  type DesktopToastPosition,
} from '../../shared/appearance.ts'
import {
  DEFAULT_DESKTOP_PROJECT_SORT_MODE,
  DESKTOP_PROJECT_SORT_MODES,
  type DesktopProjectSortMode,
} from '../../shared/projects.ts'
import { parseShortcutOverrides, type DesktopShortcutOverrides } from '../../shared/shortcuts.ts'
import { isRecord } from '../../shared/validation.ts'
import {
  DesktopSettingsValidationError,
  normalizeEnumValue,
  parseBackgroundLayers,
  rejectUnexpectedObjectKeys,
  type DesktopBackgroundLayer,
} from './desktop-settings-background.ts'

const DESKTOP_THEME_MODES = ['classic', 'glass'] as const
type DesktopThemeMode = (typeof DESKTOP_THEME_MODES)[number]

/** 当前桌面外观持久化文件格式版本号。 */
export const DESKTOP_SETTINGS_VERSION = 7 as const

/** 允许由 renderer 提交增量更新的桌面外观、通知与窗口行为字段。 */
export interface DesktopSettingsPatch {
  colorScheme?: DesktopColorScheme
  canvasColorScheme?: DesktopCanvasColorScheme
  canvasPreset?: DesktopCanvasPreset
  emptyConversationPosition?: DesktopEmptyConversationPosition
  fontFamily?: DesktopFontFamily
  fontSize?: number
  editorFontSize?: number
  editorLineHeight?: DesktopEditorLineHeight
  editorLigatures?: boolean
  editorAutoSave?: boolean
  editorMarkdownDefaultView?: DesktopMarkdownDefaultView
  projectSortMode?: DesktopProjectSortMode
  closeBehavior?: DesktopCloseBehavior
  notificationsEnabled?: boolean
  notifyOnApproval?: boolean
  notifyOnComplete?: boolean
  osNotificationMode?: DesktopOsNotificationMode
  toastPosition?: DesktopToastPosition
  shortcuts?: DesktopShortcutOverrides
  islandGap?: number
  accentColor?: string
  canvasTransparency?: number
  contentScrimOpacity?: number
}

/** 磁盘持久化完整结构（保留历史材质字段以无损读取旧配置文件）。 */
export interface StoredDesktopSettings {
  version: typeof DESKTOP_SETTINGS_VERSION
  themeMode: DesktopThemeMode
  colorScheme: DesktopColorScheme
  canvasColorScheme: DesktopCanvasColorScheme
  canvasPreset: DesktopCanvasPreset
  emptyConversationPosition: DesktopEmptyConversationPosition
  fontFamily: DesktopFontFamily
  fontSize: number
  editorFontSize: number
  editorLineHeight: DesktopEditorLineHeight
  editorLigatures: boolean
  editorAutoSave: boolean
  editorMarkdownDefaultView: DesktopMarkdownDefaultView
  projectSortMode: DesktopProjectSortMode
  closeBehavior: DesktopCloseBehavior
  notificationsEnabled: boolean
  notifyOnApproval: boolean
  notifyOnComplete: boolean
  osNotificationMode: DesktopOsNotificationMode
  toastPosition: DesktopToastPosition
  shortcuts: DesktopShortcutOverrides
  islandGap: number
  accentColor: string
  canvasTransparency: number
  islandChromeTransparency: number
  islandContentTransparency: number
  contentScrimOpacity: number
  backgroundLayers: DesktopBackgroundLayer[]
}

type StoredFieldKey = Exclude<keyof StoredDesktopSettings, 'version'>
type SupportedSettingsVersion = 1 | 2 | 3 | 4 | 5 | 6 | 7

interface StoredSettingsVersionSchema {
  readonly required: readonly StoredFieldKey[]
  readonly optional?: readonly StoredFieldKey[]
  readonly defaultThemeMode?: DesktopThemeMode
}

/** 桌面外观与通知设置的初始默认值。 */
export const DEFAULT_STORED_DESKTOP_SETTINGS: StoredDesktopSettings = {
  version: DESKTOP_SETTINGS_VERSION,
  themeMode: 'classic',
  colorScheme: 'system',
  canvasColorScheme: 'follow-interface',
  canvasPreset: DEFAULT_DESKTOP_CANVAS_PRESET,
  emptyConversationPosition: DEFAULT_DESKTOP_EMPTY_CONVERSATION_POSITION,
  fontFamily: 'system',
  fontSize: DESKTOP_FONT_SIZE_RANGE.default,
  editorFontSize: DESKTOP_EDITOR_FONT_SIZE_RANGE.default,
  editorLineHeight: 'standard',
  editorLigatures: false,
  editorAutoSave: true,
  editorMarkdownDefaultView: 'preview',
  projectSortMode: DEFAULT_DESKTOP_PROJECT_SORT_MODE,
  closeBehavior: 'ask',
  notificationsEnabled: true,
  notifyOnApproval: true,
  notifyOnComplete: true,
  osNotificationMode: 'background',
  toastPosition: DEFAULT_DESKTOP_TOAST_POSITION,
  shortcuts: {},
  islandGap: DESKTOP_ISLAND_GAP_RANGE.default,
  accentColor: '#4d6bfe',
  canvasTransparency: 0.32,
  islandChromeTransparency: 0.18,
  islandContentTransparency: 0.1,
  contentScrimOpacity: 0.82,
  backgroundLayers: [],
}

const HEX_COLOR = /^#[\da-f]{6}$/iu

/** 允许通过增量补丁更新的桌面设置字段白名单。 */
export const PATCHABLE_DESKTOP_SETTINGS_FIELDS = [
  'colorScheme',
  'canvasColorScheme',
  'canvasPreset',
  'emptyConversationPosition',
  'fontFamily',
  'fontSize',
  'editorFontSize',
  'editorLineHeight',
  'editorLigatures',
  'editorAutoSave',
  'editorMarkdownDefaultView',
  'projectSortMode',
  'closeBehavior',
  'notificationsEnabled',
  'notifyOnApproval',
  'notifyOnComplete',
  'osNotificationMode',
  'toastPosition',
  'shortcuts',
  'islandGap',
  'accentColor',
  'canvasTransparency',
  'contentScrimOpacity',
] as const satisfies readonly (keyof DesktopSettingsPatch)[]

const V1_FIELDS: readonly StoredFieldKey[] = [
  'accentColor',
  'canvasTransparency',
  'backgroundLayers',
]
const V2_FIELDS: readonly StoredFieldKey[] = [
  ...V1_FIELDS,
  'islandChromeTransparency',
  'islandContentTransparency',
]
const V3_FIELDS: readonly StoredFieldKey[] = [...V2_FIELDS, 'themeMode', 'contentScrimOpacity']
const V4_FIELDS: readonly StoredFieldKey[] = [...V3_FIELDS, 'fontFamily', 'fontSize']
const V5_FIELDS: readonly StoredFieldKey[] = [...V4_FIELDS, 'islandGap']
const V6_FIELDS: readonly StoredFieldKey[] = [...V5_FIELDS, 'colorScheme']
const V7_FIELDS: readonly StoredFieldKey[] = [
  ...V6_FIELDS,
  'editorFontSize',
  'editorLineHeight',
  'editorLigatures',
]

const SETTINGS_VERSION_SCHEMAS: Record<SupportedSettingsVersion, StoredSettingsVersionSchema> = {
  1: { required: V1_FIELDS, defaultThemeMode: 'glass' },
  2: { required: V2_FIELDS, defaultThemeMode: 'glass' },
  3: { required: V3_FIELDS },
  4: { required: V4_FIELDS },
  5: { required: V5_FIELDS },
  6: { required: V6_FIELDS },
  7: {
    required: V7_FIELDS,
    optional: [
      'canvasColorScheme',
      'canvasPreset',
      'emptyConversationPosition',
      'editorAutoSave',
      'editorMarkdownDefaultView',
      'projectSortMode',
      'closeBehavior',
      'notificationsEnabled',
      'notifyOnApproval',
      'notifyOnComplete',
      'osNotificationMode',
      'toastPosition',
      'shortcuts',
    ],
  },
}

function normalizeAccentColor(value: unknown): string {
  if (typeof value !== 'string' || !HEX_COLOR.test(value)) {
    throw new DesktopSettingsValidationError('主题色必须是 #RRGGBB 格式')
  }
  return value.toLowerCase()
}

function normalizeTransparency(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new DesktopSettingsValidationError('透明度必须是 0 到 1 之间的有限数值')
  }
  return Math.round(value * 100) / 100
}

function normalizeIntegerRange(
  value: unknown,
  range: { readonly minimum: number; readonly maximum: number },
  label: string,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < range.minimum ||
    value > range.maximum
  ) {
    throw new DesktopSettingsValidationError(
      `${label}必须是 ${String(range.minimum)} 到 ${String(range.maximum)} 之间的整数`,
    )
  }
  return value
}

function normalizeBooleanField(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new DesktopSettingsValidationError(`${label}必须是布尔值`)
  return value
}

const STORED_FIELD_APPLIERS: {
  readonly [K in StoredFieldKey]: (target: StoredDesktopSettings, raw: unknown) => void
} = {
  themeMode: (t, raw) => {
    t.themeMode = normalizeEnumValue(raw, DESKTOP_THEME_MODES, '主题模式必须是 classic 或 glass')
  },
  colorScheme: (t, raw) => {
    t.colorScheme = normalizeEnumValue(
      raw,
      DESKTOP_COLOR_SCHEMES,
      '配色模式必须是 system、light 或 dark',
    )
  },
  canvasColorScheme: (t, raw) => {
    t.canvasColorScheme = normalizeEnumValue(
      raw,
      DESKTOP_CANVAS_COLOR_SCHEMES,
      '画布配色必须是 follow-interface、light 或 dark',
    )
  },
  canvasPreset: (t, raw) => {
    const legacyPresetMap: Readonly<Record<string, DesktopCanvasPreset>> = {
      contour: 'aurora',
      drafting: 'aurora',
      mist: 'aurora',
      linen: 'aurora',
      solid: 'clean',
      'tg-meadow': 'aurora',
      'tg-mist': 'aurora',
      'tg-lavender': 'aurora',
      'tg-sand': 'aurora',
    }
    const mapped = typeof raw === 'string' ? (legacyPresetMap[raw] ?? raw) : raw
    t.canvasPreset = normalizeEnumValue(
      mapped,
      DESKTOP_CANVAS_PRESETS,
      '画布预设必须是受支持的内置标识',
    )
  },
  emptyConversationPosition: (t, raw) => {
    t.emptyConversationPosition = normalizeEnumValue(
      raw,
      DESKTOP_EMPTY_CONVERSATION_POSITIONS,
      '空会话引导位置必须是 center 或 bottom',
    )
  },
  fontFamily: (t, raw) => {
    t.fontFamily = normalizeEnumValue(
      raw,
      DESKTOP_FONT_FAMILIES,
      '字体必须是 system、humanist 或 monospace',
    )
  },
  fontSize: (t, raw) => {
    t.fontSize = normalizeIntegerRange(raw, DESKTOP_FONT_SIZE_RANGE, '字号')
  },
  editorFontSize: (t, raw) => {
    t.editorFontSize = normalizeIntegerRange(raw, DESKTOP_EDITOR_FONT_SIZE_RANGE, '代码字号')
  },
  editorLineHeight: (t, raw) => {
    t.editorLineHeight = normalizeEnumValue(
      raw,
      DESKTOP_EDITOR_LINE_HEIGHTS,
      '代码行高必须是 compact、standard 或 relaxed',
    )
  },
  editorLigatures: (t, raw) => {
    t.editorLigatures = normalizeBooleanField(raw, '代码连字开关')
  },
  editorAutoSave: (t, raw) => {
    t.editorAutoSave = normalizeBooleanField(raw, '自动保存开关')
  },
  editorMarkdownDefaultView: (t, raw) => {
    t.editorMarkdownDefaultView = normalizeEnumValue(
      raw,
      DESKTOP_MARKDOWN_DEFAULT_VIEWS,
      'Markdown 默认视图必须是 preview 或 source',
    )
  },
  projectSortMode: (t, raw) => {
    t.projectSortMode = normalizeEnumValue(
      raw,
      DESKTOP_PROJECT_SORT_MODES,
      '项目排序规则必须是 recent、active、manual、name 或 created',
    )
  },
  closeBehavior: (t, raw) => {
    t.closeBehavior = normalizeEnumValue(
      raw,
      DESKTOP_CLOSE_BEHAVIORS,
      '关闭窗口行为必须是 ask、tray 或 quit',
    )
  },
  notificationsEnabled: (t, raw) => {
    t.notificationsEnabled = normalizeBooleanField(raw, '通知总开关')
  },
  notifyOnApproval: (t, raw) => {
    t.notifyOnApproval = normalizeBooleanField(raw, '审批通知开关')
  },
  notifyOnComplete: (t, raw) => {
    t.notifyOnComplete = normalizeBooleanField(raw, '完成通知开关')
  },
  osNotificationMode: (t, raw) => {
    t.osNotificationMode = normalizeEnumValue(
      raw,
      DESKTOP_OS_NOTIFICATION_MODES,
      '系统通知策略必须是 background、always 或 off',
    )
  },
  toastPosition: (t, raw) => {
    t.toastPosition = normalizeEnumValue(
      raw,
      DESKTOP_TOAST_POSITIONS,
      '应用内通知位置必须是 top-left、top-center 或 top-right',
    )
  },
  shortcuts: (t, raw) => {
    try {
      t.shortcuts = parseShortcutOverrides(raw)
    } catch (error) {
      throw new DesktopSettingsValidationError(
        error instanceof Error ? error.message : '快捷键设置无效',
      )
    }
  },
  islandGap: (t, raw) => {
    t.islandGap = normalizeIntegerRange(raw, DESKTOP_ISLAND_GAP_RANGE, '浮岛间隙')
  },
  accentColor: (t, raw) => {
    t.accentColor = normalizeAccentColor(raw)
  },
  canvasTransparency: (t, raw) => {
    t.canvasTransparency = normalizeTransparency(raw)
  },
  islandChromeTransparency: (t, raw) => {
    t.islandChromeTransparency = normalizeTransparency(raw)
  },
  islandContentTransparency: (t, raw) => {
    t.islandContentTransparency = normalizeTransparency(raw)
  },
  contentScrimOpacity: (t, raw) => {
    t.contentScrimOpacity = normalizeTransparency(raw)
  },
  backgroundLayers: (t, raw) => {
    t.backgroundLayers = parseBackgroundLayers(raw)
  },
}

/** 深拷贝持久化设置对象以避免共享可变字段。 */
export function cloneStoredDesktopSettings(settings: StoredDesktopSettings): StoredDesktopSettings {
  return {
    ...settings,
    shortcuts: { ...settings.shortcuts },
    backgroundLayers: [...settings.backgroundLayers],
  }
}

/** 校验来自 IPC 的桌面外观增量补丁，拒绝未知字段与越界值。 */
export function parseDesktopSettingsPatch(value: unknown): DesktopSettingsPatch {
  if (!isRecord(value)) throw new DesktopSettingsValidationError('桌面设置更新必须是对象')
  rejectUnexpectedObjectKeys(
    value,
    new Set<string>(PATCHABLE_DESKTOP_SETTINGS_FIELDS),
    '桌面设置不支持字段',
  )
  const scratch = cloneStoredDesktopSettings(DEFAULT_STORED_DESKTOP_SETTINGS)
  const patch: DesktopSettingsPatch = {}
  for (const field of PATCHABLE_DESKTOP_SETTINGS_FIELDS) {
    const candidate = value[field]
    if (candidate === undefined) continue
    STORED_FIELD_APPLIERS[field](scratch, candidate)
    ;(patch as Record<string, unknown>)[field] = scratch[field]
  }
  return patch
}

/** 校验并归一化磁盘持久化设置文件，支持 v1–v7 向前兼容读取。 */
export function parseStoredDesktopSettings(value: unknown): StoredDesktopSettings {
  if (
    !isRecord(value) ||
    typeof value.version !== 'number' ||
    !Object.hasOwn(SETTINGS_VERSION_SCHEMAS, value.version)
  ) {
    throw new DesktopSettingsValidationError('桌面设置版本必须是 1、2、3、4、5、6 或 7')
  }
  const schema = SETTINGS_VERSION_SCHEMAS[value.version as SupportedSettingsVersion]
  const allowed = new Set<string>(['version', ...schema.required, ...(schema.optional ?? [])])
  rejectUnexpectedObjectKeys(value, allowed, '桌面设置文件不支持字段')
  const parsed = cloneStoredDesktopSettings(DEFAULT_STORED_DESKTOP_SETTINGS)
  if (schema.defaultThemeMode !== undefined) {
    parsed.themeMode = schema.defaultThemeMode
  }
  for (const field of schema.required) {
    STORED_FIELD_APPLIERS[field](parsed, value[field])
  }
  for (const field of schema.optional ?? []) {
    if (value[field] !== undefined) {
      STORED_FIELD_APPLIERS[field](parsed, value[field])
    }
  }
  return parsed
}
