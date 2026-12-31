/**
 * DSH 导入的 `data`/`config` 联合原子提交与幂等事务恢复。
 * 运行在 Electron 主进程（须在 Runtime 停止并持有单实例锁期间调用）；不持有常驻句柄。
 * 中断发生在 `committed` 标记落盘前时完整回滚两个目录；恢复操作本身可安全重入。
 */

import { lstat, mkdir, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { isRecord } from '../../shared/validation.ts'
import { renameWithRetry } from '../filesystem/file-operations.ts'
import {
  copyStrictDirectory,
  listDirectoryNames,
  pathExists,
  readOptionalFile,
  runSequential,
} from './parsers.ts'

const STAGING_DIRECTORY_PATTERN = /^\.import-[A-Za-z0-9]+$/u
const TRANSACTION_JOURNAL_FILE = 'transaction.json'
const COMMIT_READY_MARKER = 'commit-ready'
const COMMITTED_MARKER = 'committed'

interface TransactionJournal {
  readonly version: 1
  readonly hadData: boolean
  readonly hadConfig: boolean
}

function parseTransactionJournal(bytes: Buffer): TransactionJournal {
  const parsed: unknown = JSON.parse(bytes.toString('utf8'))
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.hadData !== 'boolean' ||
    typeof parsed.hadConfig !== 'boolean'
  ) {
    throw new Error('导入恢复记录无效；已保留暂存目录，请勿手动删除。')
  }
  return {
    version: 1,
    hadData: parsed.hadData,
    hadConfig: parsed.hadConfig,
  }
}

async function verifyCommittedDirectories(home: string): Promise<void> {
  await runSequential(['data', 'config'] as const, async name => {
    const info = await lstat(join(home, name))
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('已提交导入的活动目录不完整；已保留旧副本。')
    }
  })
}

async function rollbackUncommittedDirectories(
  home: string,
  staging: string,
  journal: TransactionJournal,
): Promise<void> {
  // 按 config -> data 逆序恢复，与提交阶段 data -> config 的切换顺序对称。
  await runSequential(['config', 'data'] as const, async name => {
    const target = join(home, name)
    const previous = join(staging, `previous-${name}`)
    if (await pathExists(previous)) {
      await rm(target, { recursive: true, force: true })
      await renameWithRetry(previous, target)
      return
    }
    const existedBefore = name === 'data' ? journal.hadData : journal.hadConfig
    if (!existedBefore) {
      await rm(target, { recursive: true, force: true })
    }
  })
}

/**
 * 恢复单个 `.import-*` 暂存事务目录：已落盘 `committed` 时核验活动目录后删除旧副本，
 * 否则按事务日志完整回滚 `data` 与 `config` 并清理暂存目录。
 * @throws 恢复日志损坏、已提交目录异常或缺少日志却存在旧副本时抛出中文错误并保留暂存目录。
 */
export async function recoverStagingDirectory(home: string, staging: string): Promise<void> {
  const journalBytes = await readOptionalFile(staging, TRANSACTION_JOURNAL_FILE)
  if (journalBytes !== undefined) {
    const journal = parseTransactionJournal(journalBytes)
    if (await pathExists(join(staging, COMMITTED_MARKER))) {
      await verifyCommittedDirectories(home)
    } else {
      await rollbackUncommittedDirectories(home, staging, journal)
    }
  } else {
    const hasPreviousBackup =
      (await pathExists(join(staging, 'previous-data'))) ||
      (await pathExists(join(staging, 'previous-config')))
    if (hasPreviousBackup) {
      throw new Error('导入恢复记录缺失；已保留旧副本，请勿手动删除。')
    }
  }
  await rm(staging, { recursive: true, force: true })
}

/**
 * 扫描并恢复 `mydshHome` 中所有未收尾的 `.import-*` 事务目录。
 * 应在核心目录初始化、Runtime 启动以及任何配置写入之前调用。
 * @throws `mydshHome` 不是绝对路径或暂存事务恢复校验失败时抛出中文错误。
 */
export async function recoverAllImportTransactions(mydshHome: string): Promise<void> {
  if (!isAbsolute(mydshHome)) {
    throw new Error('MyDSH 目录必须是绝对路径。')
  }
  const names = await listDirectoryNames(mydshHome)
  await runSequential(names, async name => {
    if (!STAGING_DIRECTORY_PATTERN.test(name)) return
    const staging = join(mydshHome, name)
    if (!(await lstat(staging)).isDirectory()) return
    await recoverStagingDirectory(mydshHome, staging)
  })
}

/**
 * 将当前活动的 `data` 与 `config` 目录完整复制到暂存候选区，供后续隔离写入。
 */
export async function prepareStagingCopies(options: {
  readonly dataDir: string
  readonly configDir: string
  readonly candidateData: string
  readonly candidateConfig: string
  readonly signal?: AbortSignal | undefined
}): Promise<void> {
  const { dataDir, configDir, candidateData, candidateConfig, signal } = options
  if (await pathExists(dataDir)) {
    await copyStrictDirectory(dataDir, candidateData, signal)
  } else {
    await mkdir(candidateData, { mode: 0o700 })
  }
  if (await pathExists(configDir)) {
    await copyStrictDirectory(configDir, candidateConfig, signal)
  } else {
    await mkdir(candidateConfig, { mode: 0o700 })
  }
}

/**
 * 执行 `data` 与 `config` 的联合原子切换，并以 `commit-ready -> committed` 重命名作为联合提交点。
 * 进入本函数前调用方须完成所有取消检查；切换阶段不再响应取消，任意失败由外层 `finally` 回滚。
 */
export async function commitStagingDirectories(options: {
  readonly dataDir: string
  readonly configDir: string
  readonly staging: string
  readonly candidateData: string
  readonly candidateConfig: string
}): Promise<void> {
  const { dataDir, configDir, staging, candidateData, candidateConfig } = options
  const journal: TransactionJournal = {
    version: 1,
    hadData: await pathExists(dataDir),
    hadConfig: await pathExists(configDir),
  }
  await writeFile(join(staging, TRANSACTION_JOURNAL_FILE), `${JSON.stringify(journal)}\n`, {
    mode: 0o600,
    flag: 'wx',
  })
  await writeFile(join(staging, COMMIT_READY_MARKER), '', { mode: 0o600, flag: 'wx' })

  if (journal.hadData) {
    await renameWithRetry(dataDir, join(staging, 'previous-data'))
  }
  await renameWithRetry(candidateData, dataDir)
  if (journal.hadConfig) {
    await renameWithRetry(configDir, join(staging, 'previous-config'))
  }
  await renameWithRetry(candidateConfig, configDir)
  await renameWithRetry(join(staging, COMMIT_READY_MARKER), join(staging, COMMITTED_MARKER))
}
