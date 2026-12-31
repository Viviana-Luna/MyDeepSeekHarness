/**
 * Electron 主进程自有桌面外观设置存储与 IPC 契约导出模块。
 *
 * 持久化 JSON 仅保存经过校验的标量配置与背景层清单；自定义背景图以固定层文件名原子写入
 * `backgrounds/<layer>.png`，只向 renderer 返回 data URL，绝不暴露本机文件系统路径。
 * 本模块仅管理同步文件持久化与内存缓存，不持有后台子进程或窗口句柄。
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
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
import { migrateLegacyDesktopSettingsFiles } from './desktop-settings-migration.ts'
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

/** 桌面外观设置与背景管理 IPC 通道名清单。 */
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

/** 主进程向 renderer 公开的只读桌面设置快照（不含历史兼容字段与本地路径）。 */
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
const BACKGROUND_DIR_NAME = 'backgrounds'
const MAX_NORMALIZED_BACKGROUND_BYTES = 48 * 1024 * 1024

interface CachedBackgroundEntry {
  readonly signature: string
  readonly dataUrl: string
}

function removeFileBestEffort(
  targetPath: string,
  renameOptions?: RenameSyncWithRetryOptions,
): void {
  removeFileSyncBestEffort(targetPath, {
    platform: renameOptions?.platform,
    sleep: renameOptions?.sleep,
  })
}

function writeAtomicallySync(
  targetPath: string,
  payload: string | Uint8Array,
  renameOptions: RenameSyncWithRetryOptions,
): void {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 })
  const temporaryPath = `${targetPath}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporaryPath, payload, { mode: 0o600, flag: 'wx' })
    renameSyncWithRetry(temporaryPath, targetPath, renameOptions)
  } finally {
    removeFileBestEffort(temporaryPath, renameOptions)
  }
}

function hasEffectivePatchChanges(
  current: StoredDesktopSettings,
  candidate: StoredDesktopSettings,
): boolean {
  return PATCHABLE_DESKTOP_SETTINGS_FIELDS.some(field =>
    field === 'shortcuts'
      ? !sameShortcutOverrides(candidate.shortcuts, current.shortcuts)
      : candidate[field] !== current[field],
  )
}

class BackgroundDataUrlCache {
  private readonly entries = new Map<DesktopBackgroundLayer, CachedBackgroundEntry>()

  read(layer: DesktopBackgroundLayer, filePath: string): string | null {
    try {
      const stat = statSync(filePath)
      const signature = `${String(stat.mtimeMs)}:${String(stat.size)}`
      const cached = this.entries.get(layer)
      if (cached !== undefined && cached.signature === signature) return cached.dataUrl
      const dataUrl = `data:image/png;base64,${readFileSync(filePath).toString('base64')}`
      this.entries.set(layer, { signature, dataUrl })
      return dataUrl
    } catch {
      this.entries.delete(layer)
      return null
    }
  }

  invalidate(layer: DesktopBackgroundLayer): void {
    this.entries.delete(layer)
  }
}

/**
 * 在正式产品名首次启动时仅迁移历史桌面外观白名单文件，不复制缓存、会话或运行核心数据。
 * 若目标目录已有设置文件则保持现状；设置 JSON 最后原子落盘，避免提前引用未迁移完成的背景图。
 */
export function migrateLegacyDesktopSettings(
  targetRoot: string,
  legacyRoots: readonly string[],
  renameOptions?: RenameSyncWithRetryOptions,
): string | undefined {
  return migrateLegacyDesktopSettingsFiles(targetRoot, legacyRoots, {
    settingsFileName: SETTINGS_FILE_NAME,
    backgroundDirectoryName: BACKGROUND_DIR_NAME,
    backgroundLayers: DESKTOP_BACKGROUND_LAYERS,
    renameOptions,
  })
}

/**
 * 桌面外观设置存储：负责 `desktop-settings.json` 与 `backgrounds/<layer>.png` 的同步原子读写。
 * 若磁盘上的配置文件损坏，读取时回退至内存默认值并附带告警，不会覆盖原始文件。
 */
export class DesktopSettingsStore {
  private readonly settingsPath: string
  private readonly backgroundDir: string
  private readonly renameOptions: RenameSyncWithRetryOptions
  private readonly backgroundCache = new BackgroundDataUrlCache()
  private state = cloneStoredDesktopSettings(DEFAULT_STORED_DESKTOP_SETTINGS)
  private revision = 0
  private warning: string | undefined

  constructor(root: string, renameOptions: RenameSyncWithRetryOptions = {}) {
    this.settingsPath = join(root, SETTINGS_FILE_NAME)
    this.backgroundDir = join(root, BACKGROUND_DIR_NAME)
    this.renameOptions = renameOptions
    this.loadInitialState()
  }

  /** 读取当前只读桌面设置快照，包含按文件元信息缓存的各层背景 data URL。 */
  read(): DesktopSettingsSnapshot {
    const {
      backgroundLayers: _layers,
      themeMode: _themeMode,
      islandChromeTransparency: _chromeTransparency,
      islandContentTransparency: _contentTransparency,
      ...publicFields
    } = this.state

    const backgrounds = Object.fromEntries(
      DESKTOP_BACKGROUND_LAYERS.map(layer => [layer, this.resolveBackgroundDataUrl(layer)]),
    ) as Record<DesktopBackgroundLayer, string | null>

    const snapshot: DesktopSettingsSnapshot = {
      ...publicFields,
      shortcuts: { ...publicFields.shortcuts },
      version: DESKTOP_SETTINGS_VERSION,
      revision: this.revision,
      backgrounds,
    }
    return this.warning === undefined ? snapshot : { ...snapshot, warning: this.warning }
  }

  /** 校验并应用桌面设置增量补丁；仅在字段值实际变化时原子落盘并递增 revision。 */
  update(value: unknown): DesktopSettingsSnapshot {
    const patch = parseDesktopSettingsPatch(value)
    const next: StoredDesktopSettings = {
      ...this.state,
      ...patch,
      shortcuts:
        patch.shortcuts === undefined ? { ...this.state.shortcuts } : { ...patch.shortcuts },
      backgroundLayers: [...this.state.backgroundLayers],
    }
    if (!hasEffectivePatchChanges(this.state, next)) return this.read()

    // 必须先完成磁盘原子替换再提交内存态，避免写盘失败后内存已被污染导致后续同值重试被误判为无变更。
    this.persistSettings(next)
    this.commitState(next)
    return this.read()
  }

  /** 为指定背景层原子写入规范化 PNG 并登记到设置 JSON；JSON 落盘失败时回滚新创建的孤立图文件。 */
  setBackground(value: unknown, png: Uint8Array): DesktopSettingsSnapshot {
    const layer = parseDesktopBackgroundLayer(value)
    if (png.byteLength === 0 || png.byteLength > MAX_NORMALIZED_BACKGROUND_BYTES) {
      throw new DesktopSettingsValidationError('规范化背景图必须大于 0 字节且不超过 48 MB')
    }
    const targetPath = this.backgroundFilePath(layer)
    const wasListed = this.state.backgroundLayers.includes(layer)
    const existedBefore = existsSync(targetPath)
    if (wasListed && existedBefore && Buffer.from(png).equals(readFileSync(targetPath))) {
      return this.read()
    }

    writeAtomicallySync(targetPath, png, this.renameOptions)
    this.backgroundCache.invalidate(layer)

    const next: StoredDesktopSettings = {
      ...this.state,
      shortcuts: { ...this.state.shortcuts },
      backgroundLayers: wasListed
        ? [...this.state.backgroundLayers]
        : [...this.state.backgroundLayers, layer],
    }
    try {
      this.persistSettings(next)
    } catch (error) {
      // 仅清理本次新落盘的孤立背景图；若原层此前已有文件则予以保留，并保持内存态不变以便安全重试。
      if (!wasListed && !existedBefore) removeFileBestEffort(targetPath, this.renameOptions)
      throw error
    }
    this.commitState(next)
    return this.read()
  }

  /** 清除指定背景层：先更新设置 JSON 落盘并提交内存，再尽力删除磁盘图片，防止产生悬空引用。 */
  clearBackground(value: unknown): DesktopSettingsSnapshot {
    const layer = parseDesktopBackgroundLayer(value)
    if (!this.state.backgroundLayers.includes(layer)) return this.read()

    const next: StoredDesktopSettings = {
      ...this.state,
      shortcuts: { ...this.state.shortcuts },
      backgroundLayers: this.state.backgroundLayers.filter(item => item !== layer),
    }
    // 先移除配置索引并成功落盘再删除图片文件，避免图片已删而 JSON 写盘失败导致启动报背景缺失。
    this.persistSettings(next)
    this.commitState(next)
    this.backgroundCache.invalidate(layer)
    removeFileBestEffort(this.backgroundFilePath(layer), this.renameOptions)
    return this.read()
  }

  private loadInitialState(): void {
    if (!existsSync(this.settingsPath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.settingsPath, 'utf8'))
      this.state = parseStoredDesktopSettings(parsed)
    } catch {
      this.state = cloneStoredDesktopSettings(DEFAULT_STORED_DESKTOP_SETTINGS)
      this.warning = '桌面设置文件无法读取，当前已使用默认值；原文件没有被覆盖。'
    }
  }

  private backgroundFilePath(layer: DesktopBackgroundLayer): string {
    return join(this.backgroundDir, `${layer}.png`)
  }

  private persistSettings(settings: StoredDesktopSettings): void {
    writeAtomicallySync(
      this.settingsPath,
      `${JSON.stringify(settings, null, 2)}\n`,
      this.renameOptions,
    )
  }

  private commitState(next: StoredDesktopSettings): void {
    this.state = next
    this.warning = undefined
    this.revision += 1
  }

  private resolveBackgroundDataUrl(layer: DesktopBackgroundLayer): string | null {
    if (!this.state.backgroundLayers.includes(layer)) {
      this.backgroundCache.invalidate(layer)
      return null
    }
    const dataUrl = this.backgroundCache.read(layer, this.backgroundFilePath(layer))
    if (dataUrl === null) {
      this.warning = `“${layer}”背景文件缺失，已保留设置供用户重新选择。`
    }
    return dataUrl
  }
}
