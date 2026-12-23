/**
 * Electron 主进程自有的桌面外观设置存储与输入校验。
 *
 * 持久化文件只保存经过校验的标量与背景层标记；背景图片由主进程规范化为 PNG 后
 * 写入固定层文件名，只向 renderer 返回 data URL，永不暴露本机文件系统路径。
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_DESKTOP_CANVAS_PRESET,
  DEFAULT_DESKTOP_EMPTY_CONVERSATION_POSITION,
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
  type DesktopCanvasColorScheme,
  type DesktopCanvasPreset,
  type DesktopCloseBehavior,
  type DesktopColorScheme,
  type DesktopEditorLineHeight,
  type DesktopEmptyConversationPosition,
  type DesktopFontFamily,
  type DesktopMarkdownDefaultView,
} from '../../shared/appearance.ts'
import {
  parseShortcutOverrides,
  sameShortcutOverrides,
  type DesktopShortcutOverrides,
} from '../../shared/shortcuts.ts'
import { isRecord } from '../../shared/validation.ts'
import { migrateLegacyDesktopSettingsFiles } from './desktop-settings-migration.ts'
import {
  DESKTOP_BACKGROUND_LAYERS,
  DesktopSettingsValidationError,
  normalizeEnumValue,
  parseBackgroundLayers,
  parseDesktopBackgroundApplyRequest,
  parseDesktopBackgroundChooseRequest,
  parseDesktopBackgroundLayer,
  parseDesktopBackgroundSelectionId,
  rejectUnexpectedObjectKeys,
  type DesktopBackgroundApplyRequest,
  type DesktopBackgroundChooseRequest,
  type DesktopBackgroundCropRect,
  type DesktopBackgroundLayer,
  type DesktopBackgroundSelection,
} from './desktop-settings-background.ts'

export type {
  DesktopCanvasColorScheme,
  DesktopCanvasPreset,
  DesktopCloseBehavior,
  DesktopColorScheme,
  DesktopEditorLineHeight,
  DesktopEmptyConversationPosition,
  DesktopFontFamily,
  DesktopMarkdownDefaultView,
} from '../../shared/appearance.ts'
export type { DesktopShortcutOverrides } from '../../shared/shortcuts.ts'
export {
  DESKTOP_BACKGROUND_LAYERS,
  DesktopSettingsValidationError,
  parseDesktopBackgroundApplyRequest,
  parseDesktopBackgroundChooseRequest,
  parseDesktopBackgroundLayer,
  parseDesktopBackgroundSelectionId,
  type DesktopBackgroundApplyRequest,
  type DesktopBackgroundChooseRequest,
  type DesktopBackgroundCropRect,
  type DesktopBackgroundLayer,
  type DesktopBackgroundSelection,
}

const DESKTOP_THEME_MODES = ['classic', 'glass'] as const
type DesktopThemeMode = (typeof DESKTOP_THEME_MODES)[number]

/** 当前桌面外观持久化文件格式版本号。 */
export const DESKTOP_SETTINGS_VERSION = 7 as const

/** 桌面外观设置 IPC 通道名清单。 */
export const DESKTOP_SETTINGS_CHANNELS = Object.freeze({
  read: 'dsh-desktop:settings:read',
  update: 'dsh-desktop:settings:update',
  shortcutCapture: 'dsh-desktop:settings:shortcut-capture',
  chooseBackground: 'dsh-desktop:settings:choose-background',
  applyBackground: 'dsh-desktop:settings:apply-background',
  cancelBackground: 'dsh-desktop:settings:cancel-background',
  clearBackground: 'dsh-desktop:settings:clear-background',
  changed: 'dsh-desktop:settings:changed',
  openRequested: 'dsh-desktop:settings:open-requested',
})

/** 允许由 renderer 提交增量更新的桌面外观与窗口行为字段。 */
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
  closeBehavior?: DesktopCloseBehavior
  shortcuts?: DesktopShortcutOverrides
  islandGap?: number
  accentColor?: string
  canvasTransparency?: number
  contentScrimOpacity?: number
}

/** 主进程向 renderer 公开的只读桌面设置快照。 */
export interface DesktopSettingsSnapshot {
  version: typeof DESKTOP_SETTINGS_VERSION
  revision: number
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
  closeBehavior: DesktopCloseBehavior
  shortcuts: DesktopShortcutOverrides
  islandGap: number
  accentColor: string
  canvasTransparency: number
  contentScrimOpacity: number
  backgrounds: Record<DesktopBackgroundLayer, string | null>
  warning?: string
}

// 版本 1–7 的历史材质字段仅用于无损读取旧设置文件，当前公开快照与更新接口不再暴露它们。
interface StoredDesktopSettings {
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
  closeBehavior: DesktopCloseBehavior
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

const DEFAULT_SETTINGS: StoredDesktopSettings = {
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
  closeBehavior: 'ask',
  shortcuts: {},
  islandGap: DESKTOP_ISLAND_GAP_RANGE.default,
  accentColor: '#4d6bfe',
  canvasTransparency: 0.32,
  islandChromeTransparency: 0.18,
  islandContentTransparency: 0.1,
  contentScrimOpacity: 0.82,
  backgroundLayers: [],
}

const SETTINGS_FILE_NAME = 'desktop-settings.json'
const BACKGROUND_DIRECTORY_NAME = 'backgrounds'
const MAX_NORMALIZED_BACKGROUND_BYTES = 48 * 1024 * 1024
const HEX_COLOR = /^#[\da-f]{6}$/iu

const PATCHABLE_FIELDS = [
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
  'closeBehavior',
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
      'closeBehavior',
      'shortcuts',
    ],
  },
}

/**
 * 在正式产品名首次启动时只迁移桌面外观白名单文件，不复制缓存、会话或运行核心数据。
 * 目标目录已有设置文件时保持现状；设置文件最后原子落盘，避免提前引用尚未复制完的背景图。
 */
export function migrateLegacyDesktopSettings(
  targetRoot: string,
  legacyRoots: readonly string[],
): string | undefined {
  return migrateLegacyDesktopSettingsFiles(targetRoot, legacyRoots, {
    settingsFileName: SETTINGS_FILE_NAME,
    backgroundDirectoryName: BACKGROUND_DIRECTORY_NAME,
    backgroundLayers: DESKTOP_BACKGROUND_LAYERS,
  })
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
      'tg-meadow': 'contour',
      'tg-mist': 'mist',
      'tg-lavender': 'contour',
      'tg-sand': 'linen',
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
    if (typeof raw !== 'boolean')
      throw new DesktopSettingsValidationError('代码连字开关必须是布尔值')
    t.editorLigatures = raw
  },
  editorAutoSave: (t, raw) => {
    if (typeof raw !== 'boolean')
      throw new DesktopSettingsValidationError('自动保存开关必须是布尔值')
    t.editorAutoSave = raw
  },
  editorMarkdownDefaultView: (t, raw) => {
    t.editorMarkdownDefaultView = normalizeEnumValue(
      raw,
      DESKTOP_MARKDOWN_DEFAULT_VIEWS,
      'Markdown 默认视图必须是 preview 或 source',
    )
  },
  closeBehavior: (t, raw) => {
    t.closeBehavior = normalizeEnumValue(
      raw,
      DESKTOP_CLOSE_BEHAVIORS,
      '关闭窗口行为必须是 ask、tray 或 quit',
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

/** 校验来自 IPC 的桌面外观增量补丁，拒绝未知字段与越界值。 */
export function parseDesktopSettingsPatch(value: unknown): DesktopSettingsPatch {
  if (!isRecord(value)) throw new DesktopSettingsValidationError('桌面设置更新必须是对象')
  rejectUnexpectedObjectKeys(value, new Set<string>(PATCHABLE_FIELDS), '桌面设置不支持字段')
  const scratch = cloneSettings(DEFAULT_SETTINGS)
  const patch: DesktopSettingsPatch = {}
  for (const field of PATCHABLE_FIELDS) {
    const candidate = value[field]
    if (candidate === undefined) continue
    STORED_FIELD_APPLIERS[field](scratch, candidate)
    ;(patch as Record<string, unknown>)[field] = scratch[field]
  }
  return patch
}

function parseStoredSettings(value: unknown): StoredDesktopSettings {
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
  const parsed = cloneSettings(DEFAULT_SETTINGS)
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

function cloneSettings(settings: StoredDesktopSettings): StoredDesktopSettings {
  return {
    ...settings,
    shortcuts: { ...settings.shortcuts },
    backgroundLayers: [...settings.backgroundLayers],
  }
}

/**
 * 桌面外观设置存储：管理 `desktop-settings.json` 与 `backgrounds/<layer>.png` 原子持久化。
 * 损坏文件在读取时回退内存默认值并携带告警，不会覆盖磁盘上的原文件。
 */
export class DesktopSettingsStore {
  readonly #root: string
  readonly #settingsPath: string
  readonly #backgroundDirectory: string
  #settings = cloneSettings(DEFAULT_SETTINGS)
  #revision = 0
  #warning: string | undefined
  readonly #backgroundCache = new Map<
    DesktopBackgroundLayer,
    { signature: string; dataUrl: string }
  >()

  constructor(root: string) {
    this.#root = root
    this.#settingsPath = join(root, SETTINGS_FILE_NAME)
    this.#backgroundDirectory = join(root, BACKGROUND_DIRECTORY_NAME)
    this.#load()
  }

  #load(): void {
    if (!existsSync(this.#settingsPath)) return
    try {
      this.#settings = parseStoredSettings(JSON.parse(readFileSync(this.#settingsPath, 'utf8')))
    } catch {
      this.#settings = cloneSettings(DEFAULT_SETTINGS)
      this.#warning = '桌面设置文件无法读取，当前已使用默认值；原文件没有被覆盖。'
    }
  }

  #backgroundPath(layer: DesktopBackgroundLayer): string {
    return join(this.#backgroundDirectory, `${layer}.png`)
  }

  #persist(): void {
    mkdirSync(this.#root, { recursive: true, mode: 0o700 })
    const temporaryPath = `${this.#settingsPath}.tmp-${String(process.pid)}`
    try {
      writeFileSync(temporaryPath, `${JSON.stringify(this.#settings, null, 2)}\n`, { mode: 0o600 })
      renameSync(temporaryPath, this.#settingsPath)
      this.#warning = undefined
    } finally {
      rmSync(temporaryPath, { force: true })
    }
  }

  #backgroundDataUrl(layer: DesktopBackgroundLayer): string | null {
    if (!this.#settings.backgroundLayers.includes(layer)) {
      this.#backgroundCache.delete(layer)
      return null
    }
    const filePath = this.#backgroundPath(layer)
    try {
      const stat = statSync(filePath)
      const signature = `${String(stat.mtimeMs)}:${String(stat.size)}`
      const cached = this.#backgroundCache.get(layer)
      if (cached !== undefined && cached.signature === signature) return cached.dataUrl
      const dataUrl = `data:image/png;base64,${readFileSync(filePath).toString('base64')}`
      this.#backgroundCache.set(layer, { signature, dataUrl })
      return dataUrl
    } catch {
      this.#backgroundCache.delete(layer)
      this.#warning = `“${layer}”背景文件缺失，已保留设置供用户重新选择。`
      return null
    }
  }

  read(): DesktopSettingsSnapshot {
    const {
      backgroundLayers: _layers,
      themeMode: _themeMode,
      islandChromeTransparency: _chromeTransparency,
      islandContentTransparency: _contentTransparency,
      ...rest
    } = this.#settings
    const backgrounds = Object.fromEntries(
      DESKTOP_BACKGROUND_LAYERS.map(layer => [layer, this.#backgroundDataUrl(layer)]),
    ) as Record<DesktopBackgroundLayer, string | null>
    const snapshot: DesktopSettingsSnapshot = {
      ...rest,
      shortcuts: { ...rest.shortcuts },
      version: DESKTOP_SETTINGS_VERSION,
      revision: this.#revision,
      backgrounds,
    }
    return this.#warning === undefined ? snapshot : { ...snapshot, warning: this.#warning }
  }

  update(value: unknown): DesktopSettingsSnapshot {
    const patch = parseDesktopSettingsPatch(value)
    const next: StoredDesktopSettings = {
      ...this.#settings,
      ...patch,
      shortcuts:
        patch.shortcuts === undefined ? { ...this.#settings.shortcuts } : { ...patch.shortcuts },
      backgroundLayers: [...this.#settings.backgroundLayers],
    }
    const unchanged = PATCHABLE_FIELDS.every(field =>
      field === 'shortcuts'
        ? sameShortcutOverrides(next.shortcuts, this.#settings.shortcuts)
        : next[field] === this.#settings[field],
    )
    if (unchanged) {
      return this.read()
    }
    this.#settings = next
    this.#persist()
    this.#revision += 1
    return this.read()
  }

  setBackground(value: unknown, png: Uint8Array): DesktopSettingsSnapshot {
    const layer = parseDesktopBackgroundLayer(value)
    if (png.byteLength === 0 || png.byteLength > MAX_NORMALIZED_BACKGROUND_BYTES) {
      throw new DesktopSettingsValidationError('规范化背景图必须大于 0 字节且不超过 48 MB')
    }
    mkdirSync(this.#backgroundDirectory, { recursive: true, mode: 0o700 })
    const path = this.#backgroundPath(layer)
    if (
      this.#settings.backgroundLayers.includes(layer) &&
      existsSync(path) &&
      Buffer.from(png).equals(readFileSync(path))
    ) {
      return this.read()
    }
    const temporaryPath = `${path}.tmp-${String(process.pid)}`
    try {
      writeFileSync(temporaryPath, png, { mode: 0o600 })
      renameSync(temporaryPath, path)
    } finally {
      rmSync(temporaryPath, { force: true })
    }
    if (!this.#settings.backgroundLayers.includes(layer)) {
      this.#settings.backgroundLayers.push(layer)
    }
    this.#backgroundCache.delete(layer)
    this.#persist()
    this.#revision += 1
    return this.read()
  }

  clearBackground(value: unknown): DesktopSettingsSnapshot {
    const layer = parseDesktopBackgroundLayer(value)
    if (!this.#settings.backgroundLayers.includes(layer)) return this.read()
    rmSync(this.#backgroundPath(layer), { force: true })
    this.#backgroundCache.delete(layer)
    this.#settings.backgroundLayers = this.#settings.backgroundLayers.filter(item => item !== layer)
    this.#persist()
    this.#revision += 1
    return this.read()
  }
}
