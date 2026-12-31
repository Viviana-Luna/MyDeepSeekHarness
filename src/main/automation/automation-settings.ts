/**
 * 主进程自动化策略持久化仓库：运行在 Electron 主进程，负责原子读写 `~/.mydsh/config/automation.json`。
 * 仅持久化经边界校验的非敏感策略配置；配置文件损坏时自动降级为默认关闭态并保留原文件供排查，无常驻句柄。
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  renameSyncWithRetry,
  type RenameSyncWithRetryOptions,
} from '../../runtime/filesystem/file-operations.ts'
import {
  cloneAutomationSettings,
  createDefaultAutomationSettings,
  normalizeAutomationSettings,
  type AutomationSettings,
  type AutomationSettingsPatch,
} from '../../shared/automation.ts'

const TEMP_REMOVE_RETRY_OPTIONS = { force: true, maxRetries: 5, retryDelay: 20 } as const

/** 自动化设置持久化控制器接口。 */
export interface AutomationSettingsStore {
  read(): AutomationSettings
  update(patch: AutomationSettingsPatch): AutomationSettings
}

function hydrateSettingsFromDisk(filePath: string): AutomationSettings {
  if (!existsSync(filePath)) return createDefaultAutomationSettings()
  try {
    const raw: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    return normalizeAutomationSettings(raw)
  } catch (error) {
    const degraded = createDefaultAutomationSettings()
    degraded.warning =
      error instanceof Error
        ? `自动化配置文件损坏，已暂时回退为默认关闭状态：${error.message}`
        : '自动化配置文件损坏，已暂时回退为默认关闭状态。'
    return degraded
  }
}

function persistSettingsAtomically(
  filePath: string,
  snapshot: AutomationSettings,
  renameOptions: RenameSyncWithRetryOptions,
): void {
  const directory = dirname(filePath)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stagingPath = join(directory, `.automation-${randomUUID()}.tmp`)
  const serialized = `${JSON.stringify(snapshot, null, 2)}\n`
  try {
    writeFileSync(stagingPath, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSyncWithRetry(stagingPath, filePath, renameOptions)
    // POSIX 平台收紧目标文件权限至仅当前用户读写，防止本机其他账户篡改允许域名列表。
    if (process.platform !== 'win32') {
      chmodSync(filePath, 0o600)
    }
  } finally {
    try {
      rmSync(stagingPath, TEMP_REMOVE_RETRY_OPTIONS)
    } catch {
      // 清理临时文件失败时静默忽略，确保不掩盖主写入路径的原始错误。
    }
  }
}

class PersistentAutomationSettingsStore implements AutomationSettingsStore {
  private readonly filePath: string
  private readonly renameOptions: RenameSyncWithRetryOptions
  private current: AutomationSettings

  constructor(filePath: string, renameOptions: RenameSyncWithRetryOptions) {
    this.filePath = filePath
    this.renameOptions = renameOptions
    this.current = hydrateSettingsFromDisk(filePath)
  }

  read(): AutomationSettings {
    return cloneAutomationSettings(this.current)
  }

  update(patch: AutomationSettingsPatch): AutomationSettings {
    const merged = normalizeAutomationSettings(patch, this.current)
    persistSettingsAtomically(this.filePath, merged, this.renameOptions)
    this.current = merged
    return cloneAutomationSettings(this.current)
  }
}

/** 创建指向指定配置文件路径的自动化设置持久化仓库。 */
export function createAutomationSettingsStore(
  filePath: string,
  renameOptions: RenameSyncWithRetryOptions = {},
): AutomationSettingsStore {
  return new PersistentAutomationSettingsStore(filePath, renameOptions)
}
