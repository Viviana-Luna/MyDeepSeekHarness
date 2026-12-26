/**
 * Electron 主进程自有的桌面外观设置存储与 IPC 契约导出。
 *
 * 持久化文件只保存经过校验的标量与背景层标记；背景图片由主进程规范化为 PNG 后
 * 写入固定层文件名，只向 renderer 返回 data URL，永不暴露本机文件系统路径。
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  removeFileSyncBestEffort,
  renameSyncWithRetry,
  type RenameSyncWithRetryOptions,
} from '../../runtime/filesystem/file-operations.ts'
import type {
  DesktopCanvasColorScheme,
  DesktopCanvasPreset,
  DesktopCloseBehavior,
  DesktopColorScheme,
  DesktopEditorLineHeight,
  DesktopEmptyConversationPosition,
  DesktopFontFamily,
  DesktopMarkdownDefaultView,
  DesktopOsNotificationMode,
  DesktopToastPosition,
} from '../../shared/appearance.ts'
import type { DesktopProjectSortMode } from '../../shared/projects.ts'
import { sameShortcutOverrides, type DesktopShortcutOverrides } from '../../shared/shortcuts.ts'
import { migrateLegacyDesktopSettingsFiles } from './desktop-settings-migration.ts'
import {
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
} from './desktop-settings-background.ts'
import {
  cloneStoredDesktopSettings,
  DEFAULT_STORED_DESKTOP_SETTINGS,
  DESKTOP_SETTINGS_VERSION,
  parseDesktopSettingsPatch,
  parseStoredDesktopSettings,
  PATCHABLE_DESKTOP_SETTINGS_FIELDS,
  type DesktopSettingsPatch,
  type StoredDesktopSettings,
} from './desktop-settings-schema.ts'

export type {
  DesktopCanvasColorScheme,
  DesktopCanvasPreset,
  DesktopCloseBehavior,
  DesktopColorScheme,
  DesktopEditorLineHeight,
  DesktopEmptyConversationPosition,
  DesktopFontFamily,
  DesktopMarkdownDefaultView,
  DesktopOsNotificationMode,
  DesktopToastPosition,
} from '../../shared/appearance.ts'
export type { DesktopProjectSortMode } from '../../shared/projects.ts'
export type { DesktopShortcutOverrides } from '../../shared/shortcuts.ts'
export {
  DESKTOP_BACKGROUND_LAYERS,
  DESKTOP_SETTINGS_VERSION,
  DesktopSettingsValidationError,
  parseDesktopBackgroundApplyRequest,
  parseDesktopBackgroundChooseRequest,
  parseDesktopBackgroundLayer,
  parseDesktopBackgroundSelectionId,
  parseDesktopSettingsPatch,
  type DesktopBackgroundApplyRequest,
  type DesktopBackgroundChooseRequest,
  type DesktopBackgroundCropRect,
  type DesktopBackgroundLayer,
  type DesktopBackgroundSelection,
  type DesktopSettingsPatch,
}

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
  contentScrimOpacity: number
  backgrounds: Record<DesktopBackgroundLayer, string | null>
  warning?: string
}

const SETTINGS_FILE_NAME = 'desktop-settings.json'
const BACKGROUND_DIRECTORY_NAME = 'backgrounds'
const MAX_NORMALIZED_BACKGROUND_BYTES = 48 * 1024 * 1024

function removeFileBestEffortSync(path: string, renameOptions?: RenameSyncWithRetryOptions): void {
  removeFileSyncBestEffort(path, {
    platform: renameOptions?.platform,
    sleep: renameOptions?.sleep,
  })
}

/**
 * 在正式产品名首次启动时只迁移桌面外观白名单文件，不复制缓存、会话或运行核心数据。
 * 目标目录已有设置文件时保持现状；设置文件最后原子落盘，避免提前引用尚未复制完的背景图。
 */
export function migrateLegacyDesktopSettings(
  targetRoot: string,
  legacyRoots: readonly string[],
  renameOptions?: RenameSyncWithRetryOptions,
): string | undefined {
  return migrateLegacyDesktopSettingsFiles(targetRoot, legacyRoots, {
    settingsFileName: SETTINGS_FILE_NAME,
    backgroundDirectoryName: BACKGROUND_DIRECTORY_NAME,
    backgroundLayers: DESKTOP_BACKGROUND_LAYERS,
    renameOptions,
  })
}

/**
 * 桌面外观设置存储：管理 `desktop-settings.json` 与 `backgrounds/<layer>.png` 原子持久化。
 * 损坏文件在读取时回退内存默认值并携带告警，不会覆盖磁盘上的原文件。
 */
export class DesktopSettingsStore {
  readonly #root: string
  readonly #settingsPath: string
  readonly #backgroundDirectory: string
  readonly #renameOptions: RenameSyncWithRetryOptions
  #settings = cloneStoredDesktopSettings(DEFAULT_STORED_DESKTOP_SETTINGS)
  #revision = 0
  #warning: string | undefined
  readonly #backgroundCache = new Map<
    DesktopBackgroundLayer,
    { signature: string; dataUrl: string }
  >()

  constructor(root: string, renameOptions: RenameSyncWithRetryOptions = {}) {
    this.#root = root
    this.#settingsPath = join(root, SETTINGS_FILE_NAME)
    this.#backgroundDirectory = join(root, BACKGROUND_DIRECTORY_NAME)
    this.#renameOptions = renameOptions
    this.#load()
  }

  #load(): void {
    if (!existsSync(this.#settingsPath)) return
    try {
      this.#settings = parseStoredDesktopSettings(
        JSON.parse(readFileSync(this.#settingsPath, 'utf8')),
      )
    } catch {
      this.#settings = cloneStoredDesktopSettings(DEFAULT_STORED_DESKTOP_SETTINGS)
      this.#warning = '桌面设置文件无法读取，当前已使用默认值；原文件没有被覆盖。'
    }
  }

  #backgroundPath(layer: DesktopBackgroundLayer): string {
    return join(this.#backgroundDirectory, `${layer}.png`)
  }

  #persist(settings: StoredDesktopSettings): void {
    mkdirSync(this.#root, { recursive: true, mode: 0o700 })
    const temporaryPath = `${this.#settingsPath}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporaryPath, `${JSON.stringify(settings, null, 2)}\n`, {
        mode: 0o600,
        flag: 'wx',
      })
      renameSyncWithRetry(temporaryPath, this.#settingsPath, this.#renameOptions)
    } finally {
      removeFileBestEffortSync(temporaryPath, this.#renameOptions)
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
    const unchanged = PATCHABLE_DESKTOP_SETTINGS_FIELDS.every(field =>
      field === 'shortcuts'
        ? sameShortcutOverrides(next.shortcuts, this.#settings.shortcuts)
        : next[field] === this.#settings[field],
    )
    if (unchanged) {
      return this.read()
    }
    // 必须先原子落盘再提交内存态，避免 Windows 写盘失败后内存已变更导致重试被误判为无改动。
    this.#persist(next)
    this.#settings = next
    this.#warning = undefined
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
    const alreadyListed = this.#settings.backgroundLayers.includes(layer)
    const existedBefore = existsSync(path)
    if (alreadyListed && existedBefore && Buffer.from(png).equals(readFileSync(path))) {
      return this.read()
    }
    const temporaryPath = `${path}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporaryPath, png, { mode: 0o600, flag: 'wx' })
      renameSyncWithRetry(temporaryPath, path, this.#renameOptions)
    } finally {
      removeFileBestEffortSync(temporaryPath, this.#renameOptions)
    }
    this.#backgroundCache.delete(layer)
    const next: StoredDesktopSettings = {
      ...this.#settings,
      shortcuts: { ...this.#settings.shortcuts },
      backgroundLayers: alreadyListed
        ? [...this.#settings.backgroundLayers]
        : [...this.#settings.backgroundLayers, layer],
    }
    try {
      this.#persist(next)
    } catch (error) {
      // 仅清理本次新创建的背景图，保留先前已存在的背景文件并维持内存状态不变以便重试。
      if (!alreadyListed && !existedBefore) removeFileBestEffortSync(path, this.#renameOptions)
      throw error
    }
    this.#settings = next
    this.#warning = undefined
    this.#revision += 1
    return this.read()
  }

  clearBackground(value: unknown): DesktopSettingsSnapshot {
    const layer = parseDesktopBackgroundLayer(value)
    if (!this.#settings.backgroundLayers.includes(layer)) return this.read()
    const next: StoredDesktopSettings = {
      ...this.#settings,
      shortcuts: { ...this.#settings.shortcuts },
      backgroundLayers: this.#settings.backgroundLayers.filter(item => item !== layer),
    }
    // 先移除设置索引并落盘再删图片，避免图片已删而 JSON 写盘失败导致启动报背景缺失。
    this.#persist(next)
    this.#settings = next
    this.#warning = undefined
    this.#backgroundCache.delete(layer)
    this.#revision += 1
    removeFileBestEffortSync(this.#backgroundPath(layer), this.#renameOptions)
    return this.read()
  }
}
