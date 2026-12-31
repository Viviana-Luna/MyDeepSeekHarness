/**
 * 应用运行档位与隔离目录解析器（运行在 Electron 主进程启动早期，不依赖 Electron 原生模块）：
 * 依据打包状态与验收标志区分正式版（`MyDSH` / `~/.mydsh`）、源码开发态（`MyDSH Dev` / `~/.mydsh-dev`）
 * 与隔离验收态，使本地开发调试可与已安装正式版并行运行而不共享单实例锁或并发写同一数据目录。
 * 本模块仅包含纯路径解析逻辑，不持有文件句柄或系统资源。
 */

import { basename, isAbsolute, join, resolve } from 'node:path'
import {
  PRODUCT_DEV_HOME_DIRECTORY,
  PRODUCT_DEV_NAME,
  PRODUCT_DEV_USER_DATA_DIRECTORY,
  PRODUCT_NAME,
  PRODUCT_USER_DATA_DIRECTORY,
} from '../../shared/product.ts'

/** 桌面应用启动时的运行环境档位。 */
export type AppRuntimeMode = 'packaged' | 'dev' | 'verify'

/** 解析应用运行档位所需的纯输入参数。 */
export interface ResolveAppRuntimeProfileOptions {
  readonly isPackaged: boolean
  readonly isVerifyMode: boolean
  readonly verifyHome: string | undefined
  readonly appDataPath: string
  readonly homeDirectory: string
  readonly env: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
}

/** 启动早期解析出的应用展示名、Chromium 用户目录与后台运行数据根目录。 */
export interface AppRuntimeProfile {
  readonly mode: AppRuntimeMode
  readonly isDevIsolated: boolean
  readonly displayName: string
  readonly userDataDirectory: string
  readonly isolateSessionData: boolean
  readonly runtimeHome: string
  readonly shouldMigrateLegacySettings: boolean
}

function normalizeOptionalEnvPath(rawValue: string | undefined): string | undefined {
  if (rawValue === undefined) return undefined
  const trimmed = rawValue.trim()
  return trimmed === '' ? undefined : trimmed
}

function validateAbsoluteHomePath(candidate: string): string {
  if (!isAbsolute(candidate)) {
    throw new Error('MYDSH_HOME 必须是绝对路径。')
  }
  return resolve(candidate)
}

function normalizePathForCompare(targetPath: string, platform: NodeJS.Platform): string {
  const normalized = resolve(targetPath)
  return platform === 'win32' || platform === 'darwin' ? normalized.toLowerCase() : normalized
}

/**
 * 判断环境变量中的 `MYDSH_HOME` 是否仅从运行中的正式版 MyDSH 内置终端或子进程被动继承。
 * 仅当同时检测到指向正式版 `userData` 的 `MYDSH_USER_DATA_DIR` 且 `MYDSH_HOME` 指向默认 `~/.mydsh`
 * 时返回 `true`，避免覆盖开发者手工指定的自定义 `MYDSH_HOME`。
 */
export function isInheritedPackagedMydshHome(options: {
  readonly env: NodeJS.ProcessEnv
  readonly homeDirectory: string
  readonly platform?: NodeJS.Platform
}): boolean {
  const { env, homeDirectory, platform = process.platform } = options
  const rawHome = normalizeOptionalEnvPath(env.MYDSH_HOME)
  const rawUserData = normalizeOptionalEnvPath(env.MYDSH_USER_DATA_DIR)
  if (rawHome === undefined || rawUserData === undefined) return false
  const userDataBase = basename(resolve(rawUserData)).toLowerCase()
  if (userDataBase !== PRODUCT_USER_DATA_DIRECTORY.toLowerCase()) return false
  return (
    normalizePathForCompare(rawHome, platform) ===
    normalizePathForCompare(join(homeDirectory, '.mydsh'), platform)
  )
}

/**
 * 解析当前启动实例应使用的运行档位、展示名、Electron `userData` 及后台 `MYDSH_HOME`。
 * 未打包的常规开发态默认隔离至 `MyDSH Dev` 与 `~/.mydsh-dev`，避免与已安装正式版争抢单实例锁或并发损坏数据。
 * @throws 当显式配置的 `MYDSH_HOME` 不是绝对路径或验收模式缺少隔离根目录时抛出中文错误。
 */
export function resolveAppRuntimeProfile(
  options: ResolveAppRuntimeProfileOptions,
): AppRuntimeProfile {
  const platform = options.platform ?? process.platform
  const explicitHome = normalizeOptionalEnvPath(options.env.MYDSH_HOME)

  if (options.isVerifyMode) {
    if (options.verifyHome === undefined) {
      throw new Error('验收模式缺少隔离根目录。')
    }
    return {
      mode: 'verify',
      isDevIsolated: false,
      displayName: PRODUCT_NAME,
      userDataDirectory: join(options.verifyHome, 'electron-user-data'),
      isolateSessionData: true,
      runtimeHome:
        explicitHome === undefined
          ? join(options.verifyHome, 'mydsh')
          : validateAbsoluteHomePath(explicitHome),
      shouldMigrateLegacySettings: false,
    }
  }

  if (!options.isPackaged) {
    const inheritedPackagedHome =
      explicitHome !== undefined &&
      isInheritedPackagedMydshHome({
        env: options.env,
        homeDirectory: options.homeDirectory,
        platform,
      })
    const runtimeHome =
      explicitHome !== undefined && !inheritedPackagedHome
        ? validateAbsoluteHomePath(explicitHome)
        : join(options.homeDirectory, PRODUCT_DEV_HOME_DIRECTORY)
    return {
      mode: 'dev',
      isDevIsolated: true,
      displayName: PRODUCT_DEV_NAME,
      userDataDirectory: join(options.appDataPath, PRODUCT_DEV_USER_DATA_DIRECTORY),
      isolateSessionData: true,
      runtimeHome,
      shouldMigrateLegacySettings: false,
    }
  }

  return {
    mode: 'packaged',
    isDevIsolated: false,
    displayName: PRODUCT_NAME,
    userDataDirectory: join(options.appDataPath, PRODUCT_USER_DATA_DIRECTORY),
    isolateSessionData: false,
    runtimeHome:
      explicitHome === undefined
        ? join(options.homeDirectory, '.mydsh')
        : validateAbsoluteHomePath(explicitHome),
    shouldMigrateLegacySettings: true,
  }
}
