/**
 * 旧版桌面设置迁移辅助：在正式产品名首次启动时仅迁移外观白名单文件（设置 JSON 与已保存背景图）。
 * 运行在 Electron 主进程；采用临时文件原子落盘与 0600/0700 权限，不复制缓存、会话或运行核心数据。
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  removeFileSyncBestEffort,
  renameSyncWithRetry,
  type RenameSyncWithRetryOptions,
} from '../../runtime/filesystem/file-operations.ts'

function copyAtomicallyWithMode(
  source: string,
  target: string,
  temporaryPaths: string[],
  renameOptions?: RenameSyncWithRetryOptions,
): void {
  const temporary = `${target}.migrate-${randomUUID()}.tmp`
  temporaryPaths.push(temporary)
  copyFileSync(source, temporary)
  chmodSync(temporary, 0o600)
  renameSyncWithRetry(temporary, target, renameOptions)
}

/**
 * 在正式产品名首次启动时只迁移桌面外观白名单文件，不复制缓存、会话或运行核心数据。
 * 目标目录已有设置文件时保持现状；设置文件最后原子落盘，避免提前引用尚未复制完的背景图。
 */
export function migrateLegacyDesktopSettingsFiles(
  targetRoot: string,
  legacyRoots: readonly string[],
  options: {
    readonly settingsFileName: string
    readonly backgroundDirectoryName: string
    readonly backgroundLayers: readonly string[]
    readonly renameOptions?: RenameSyncWithRetryOptions | undefined
  },
): string | undefined {
  const targetSettings = join(targetRoot, options.settingsFileName)
  if (existsSync(targetSettings)) return undefined
  for (const legacyRoot of legacyRoots) {
    const sourceSettings = join(legacyRoot, options.settingsFileName)
    if (!existsSync(sourceSettings)) continue
    const targetBackgroundDirectory = join(targetRoot, options.backgroundDirectoryName)
    const temporaryPaths: string[] = []
    try {
      mkdirSync(targetRoot, { recursive: true, mode: 0o700 })
      mkdirSync(targetBackgroundDirectory, { recursive: true, mode: 0o700 })
      for (const layer of options.backgroundLayers) {
        const source = join(legacyRoot, options.backgroundDirectoryName, `${layer}.png`)
        if (!existsSync(source)) continue
        copyAtomicallyWithMode(
          source,
          join(targetBackgroundDirectory, `${layer}.png`),
          temporaryPaths,
          options.renameOptions,
        )
      }
      copyAtomicallyWithMode(sourceSettings, targetSettings, temporaryPaths, options.renameOptions)
      return legacyRoot
    } finally {
      for (const temporary of temporaryPaths) {
        removeFileSyncBestEffort(temporary, {
          platform: options.renameOptions?.platform,
          sleep: options.renameOptions?.sleep,
        })
      }
    }
  }
  return undefined
}
