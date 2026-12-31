/**
 * 跨进程共享的 Windows 原子替换与临时文件清理重试工具。
 * 供主进程与后台 Runtime 复用，不持有文件句柄、定时器或全局订阅，无需显式释放。
 */

import { renameSync, rmSync } from 'node:fs'
import { rename } from 'node:fs/promises'

const TRANSIENT_WINDOWS_CODES = new Set(['EACCES', 'EBUSY', 'EPERM'])
const ASYNC_RENAME_RETRY_LIMIT = 8
// 同步路径运行在主进程事件循环上，7 次尝试（累计最长 700ms）足以度过杀软短时扫盘且避免界面无响应。
const SYNC_RENAME_RETRY_LIMIT = 6
const SYNC_REMOVE_RETRY_LIMIT = 5
const SYNC_REMOVE_DELAY_MS = 20
const BASE_BACKOFF_MS = 20
const MAX_BACKOFF_MS = 200
const WAIT_SIGNAL_BUFFER =
  typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : undefined

/** 异步原子替换的可注入运行选项。 */
export interface RenameWithRetryOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly rename?: typeof rename | undefined
  readonly wait?: ((ms: number) => Promise<void>) | undefined
}

/** 同步原子替换的可注入运行选项。 */
export interface RenameSyncWithRetryOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly renameSync?: typeof renameSync | undefined
  readonly sleep?: ((ms: number) => void) | undefined
  readonly maxRetries?: number | undefined
}

/** 同步尽力删除单个临时文件的可注入运行选项。 */
export interface RemoveFileSyncBestEffortOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly removeSync?: ((path: string) => void) | undefined
  readonly sleep?: ((ms: number) => void) | undefined
  readonly maxRetries?: number | undefined
  readonly retryDelayMs?: number | undefined
}

function errorCodeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? ''
}

function isRetryableWindowsLock(error: unknown, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && TRANSIENT_WINDOWS_CODES.has(errorCodeOf(error))
}

function computeExponentialBackoffMs(attempt: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS)
}

function defaultAsyncWait(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

function defaultSyncWait(ms: number): void {
  if (ms <= 0) return
  if (WAIT_SIGNAL_BUFFER !== undefined) {
    try {
      Atomics.wait(WAIT_SIGNAL_BUFFER, 0, 0, ms)
      return
    } catch {
      // 主线程或受限运行上下文禁止 Atomics.wait 时回退为有界时钟等待。
    }
  }
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    // 保持短时同步退避窗口，不越界阻塞主线程。
  }
}

/**
 * 异步执行原子重命名；在 Windows 遇到杀毒扫描、索引器或预览进程造成的瞬态占用时按指数退避重试。
 * 非瞬态错误与非 Windows 平台立即抛出；全程保留原临时文件与原目标文件，不通过删除目标绕过占用。
 * @throws 达到重试上限、遇到非瞬态错误或在非 Windows 平台失败时抛出原始异常。
 */
export async function renameWithRetry(
  source: string,
  destination: string,
  options: RenameWithRetryOptions = {},
): Promise<void> {
  const move = options.rename ?? rename
  const wait = options.wait ?? defaultAsyncWait
  const platform = options.platform ?? process.platform

  const tryMove = async (attempt: number): Promise<void> => {
    try {
      await move(source, destination)
    } catch (error) {
      if (!isRetryableWindowsLock(error, platform) || attempt >= ASYNC_RENAME_RETRY_LIMIT) {
        throw error
      }
      // 保留同一对源与目标路径，避免删除原目标破坏原子替换语义。
      await wait(computeExponentialBackoffMs(attempt))
      await tryMove(attempt + 1)
    }
  }

  await tryMove(0)
}

/**
 * 同步执行原子重命名；在 Windows 遇到瞬态文件占用时执行短上限指数退避重试。
 * 非瞬态错误与非 Windows 平台立即抛出；用于维持主进程同步持久化边界的原子语义。
 * @throws 达到重试上限、遇到非瞬态错误或在非 Windows 平台失败时抛出原始异常。
 */
export function renameSyncWithRetry(
  source: string,
  destination: string,
  options: RenameSyncWithRetryOptions = {},
): void {
  const move = options.renameSync ?? renameSync
  const sleep = options.sleep ?? defaultSyncWait
  const platform = options.platform ?? process.platform
  const maxRetries = options.maxRetries ?? SYNC_RENAME_RETRY_LIMIT

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      move(source, destination)
      return
    } catch (error) {
      if (!isRetryableWindowsLock(error, platform) || attempt >= maxRetries) {
        throw error
      }
    }
    // 同步退避保留原临时文件与原目标文件，不能通过先删目标绕过文件锁。
    sleep(computeExponentialBackoffMs(attempt))
  }
}

/**
 * 同步尽力删除单个临时或废弃文件；Windows 下遇到瞬态占用错误时做显式有界重试。
 * Node.js `rmSync` 在未开启 `recursive: true` 时会忽略内置 `maxRetries`，因此由本函数显式退避；
 * 任何失败均静默收口，避免覆盖调用方主路径上的真实异常。
 */
export function removeFileSyncBestEffort(
  path: string,
  options: RemoveFileSyncBestEffortOptions = {},
): void {
  const remove = options.removeSync ?? (target => rmSync(target, { force: true }))
  const sleep = options.sleep ?? defaultSyncWait
  const platform = options.platform ?? process.platform
  const maxRetries = options.maxRetries ?? SYNC_REMOVE_RETRY_LIMIT
  const retryDelayMs = options.retryDelayMs ?? SYNC_REMOVE_DELAY_MS

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      remove(path)
      return
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return
      if (!isRetryableWindowsLock(error, platform) || attempt >= maxRetries) return
    }
    sleep(retryDelayMs)
  }
}
