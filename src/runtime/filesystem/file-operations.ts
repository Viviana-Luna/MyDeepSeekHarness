/**
 * 跨进程共享的 Windows 原子替换重试工具：供主进程与后台 Runtime 复用，不持有持久句柄或定时资源。
 */
/* oxlint-disable no-await-in-loop -- 每次重试必须等待前一次替换失败，不得并发覆盖文件。 */
import { renameSync, rmSync } from 'node:fs'
import { rename } from 'node:fs/promises'

const WINDOWS_TRANSIENT_RENAME_CODES = new Set(['EACCES', 'EBUSY', 'EPERM'])
const ASYNC_RENAME_MAX_RETRIES = 8
// 同步路径运行在主进程调用栈上，7 次尝试（累计最多 700ms）足以覆盖杀软短时扫盘且避免触发窗口无响应。
const SYNC_RENAME_MAX_RETRIES = 6
const SYNC_REMOVE_MAX_RETRIES = 5
const SYNC_REMOVE_RETRY_DELAY_MS = 20
const SYNC_SLEEP_ARRAY =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : undefined

function isTransientWindowsRenameError(error: unknown, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32') return false
  const code = (error as NodeJS.ErrnoException | null)?.code ?? ''
  return WINDOWS_TRANSIENT_RENAME_CODES.has(code)
}

function backoffDelayMs(attempt: number): number {
  return Math.min(20 * 2 ** attempt, 200)
}

function defaultSyncSleep(ms: number): void {
  if (ms <= 0) return
  if (SYNC_SLEEP_ARRAY !== undefined) {
    try {
      Atomics.wait(SYNC_SLEEP_ARRAY, 0, 0, ms)
      return
    } catch {
      // 某些受限上下文禁止 Atomics.wait 时回退为有界时钟等待。
    }
  }
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    // 等待短时退避窗口结束。
  }
}

/** 异步原子替换的可注入选项。 */
export interface RenameWithRetryOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly rename?: typeof rename | undefined
  readonly wait?: ((ms: number) => Promise<void>) | undefined
}

/** 同步原子替换的可注入选项。 */
export interface RenameSyncWithRetryOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly renameSync?: typeof renameSync | undefined
  readonly sleep?: ((ms: number) => void) | undefined
  readonly maxRetries?: number | undefined
}

/**
 * 异步执行原子重命名；Windows 下遇到杀毒扫描、索引器或文件预览引发的瞬态占用错误时做有界指数退避重试。
 * 非瞬态错误与非 Windows 平台立即抛出；全程保留原临时文件与原目标文件，不通过删除目标绕过占用。
 * @throws 达到重试上限、遇到非瞬态错误或在非 Windows 平台失败时抛出原始异常。
 */
export async function renameWithRetry(
  source: string,
  destination: string,
  options: RenameWithRetryOptions = {},
): Promise<void> {
  const move = options.rename ?? rename
  const wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const platform = options.platform ?? process.platform
  for (let attempt = 0; ; attempt += 1) {
    try {
      await move(source, destination)
      return
    } catch (error) {
      if (!isTransientWindowsRenameError(error, platform) || attempt >= ASYNC_RENAME_MAX_RETRIES) {
        throw error
      }
    }
    // 重试需保留同一个临时文件，不能通过删除原目标绕过占用或权限错误。
    await wait(backoffDelayMs(attempt))
  }
}

/**
 * 同步执行原子重命名；Windows 下遇到杀毒扫描或索引器引发的瞬态占用错误时做短上限指数退避重试。
 * 非瞬态错误与非 Windows 平台立即抛出；用于保持既有同步契约的主进程持久化边界。
 * @throws 达到重试上限、遇到非瞬态错误或在非 Windows 平台失败时抛出原始异常。
 */
export function renameSyncWithRetry(
  source: string,
  destination: string,
  options: RenameSyncWithRetryOptions = {},
): void {
  const move = options.renameSync ?? renameSync
  const sleep = options.sleep ?? defaultSyncSleep
  const platform = options.platform ?? process.platform
  const maxRetries = options.maxRetries ?? SYNC_RENAME_MAX_RETRIES
  for (let attempt = 0; ; attempt += 1) {
    try {
      move(source, destination)
      return
    } catch (error) {
      if (!isTransientWindowsRenameError(error, platform) || attempt >= maxRetries) {
        throw error
      }
    }
    // 同步退避保留原临时文件与目标文件，避免通过删除目标破坏原子替换语义。
    sleep(backoffDelayMs(attempt))
  }
}

/** 同步删除单个临时或废弃文件的可注入选项。 */
export interface RemoveFileSyncBestEffortOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly removeSync?: ((path: string) => void) | undefined
  readonly sleep?: ((ms: number) => void) | undefined
  readonly maxRetries?: number | undefined
  readonly retryDelayMs?: number | undefined
}

/**
 * 同步尽力删除单个文件；Windows 下遇到瞬态占用错误时使用显式有界循环重试（Node.js `rmSync`
 * 在未开启 `recursive: true` 时会忽略内置 `maxRetries` 选项），且绝不抛出异常以免覆盖主路径错误。
 */
export function removeFileSyncBestEffort(
  path: string,
  options: RemoveFileSyncBestEffortOptions = {},
): void {
  const remove = options.removeSync ?? (target => rmSync(target, { force: true }))
  const sleep = options.sleep ?? defaultSyncSleep
  const platform = options.platform ?? process.platform
  const maxRetries = options.maxRetries ?? SYNC_REMOVE_MAX_RETRIES
  const retryDelayMs = options.retryDelayMs ?? SYNC_REMOVE_RETRY_DELAY_MS
  for (let attempt = 0; ; attempt += 1) {
    try {
      remove(path)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code ?? ''
      if (code === 'ENOENT') return
      if (!isTransientWindowsRenameError(error, platform) || attempt >= maxRetries) {
        return
      }
    }
    sleep(retryDelayMs)
  }
}
