/**
 * 会话日志导出编排器：运行在 Electron 主进程，将 MyDSH 私有数据目录中的目标会话与全部子会话打包为 ZIP。
 * 先定位并校验会话集合，再触发原生保存对话框；导出采用同目录 `.part` 临时文件流式写入与原子重命名，
 * 失败、超时或取消时先释放写入流句柄再删除半成品，不向 renderer 暴露目标绝对路径。
 */

import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { realpath, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { renameWithRetry } from '../../runtime/filesystem/file-operations.ts'
import {
  assertSessionLogSource,
  collectSessionLogsForExport,
  type SessionLogEntry,
} from './session-log-discovery.ts'
import { SessionLogZipWriter } from './zip-writer.ts'

const MAX_SESSION_ID_LENGTH = 512
const EXPORT_TIMEOUT_MS = 15 * 60 * 1_000
const EXPORT_MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024
const SUGGESTED_ARCHIVE_NAME = 'MyDSH-会话日志.zip'
/** 已面向用户语义化的错误前缀：失败清理后原样抛出，不再套壳覆盖原因。 */
const PASSTHROUGH_ERROR_PREFIXES = ['要导出的会话', '会话日志导出超过'] as const

/** 会话日志导出结果：取消保存或已完成落盘（仅返回文件名，不泄露完整本机路径）。 */
export type DesktopSessionLogExportResult =
  { status: 'cancelled' } | { status: 'saved'; fileName: string }

/** 主进程调用会话日志导出所需的私有数据根目录、会话标识、保存选择器及取消信号。 */
export interface SaveSessionLogOptions {
  /** MyDSH 数据根目录（通常为 `~/.mydsh/data`）；导出仅只读其下的 `sessions` 目录。 */
  dataRoot: string
  sessionId: unknown
  chooseDestination(suggestedName: string): Promise<string | null>
  signal?: AbortSignal
}

function hasControlCodePoint(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function validateSessionId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_SESSION_ID_LENGTH ||
    hasControlCodePoint(value)
  ) {
    throw new Error('会话日志导出缺少有效的 Session ID')
  }
  return value
}

function combineExportSignal(callerSignal: AbortSignal | undefined): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(EXPORT_TIMEOUT_MS)
  return callerSignal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, callerSignal])
}

async function waitForDestinationChoice(
  chooseDestination: SaveSessionLogOptions['chooseDestination'],
  signal: AbortSignal,
): Promise<string | null> {
  signal.throwIfAborted()
  const abortGate = Promise.withResolvers<never>()
  const handleAbort = (): void => {
    abortGate.reject(signal.reason)
  }
  signal.addEventListener('abort', handleAbort, { once: true })
  try {
    // 原生保存面板可能忽略外部取消信号；通过竞态立刻结束等待，确保迟到返回值不会进入写盘阶段。
    const choicePromise = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return chooseDestination(SUGGESTED_ARCHIVE_NAME)
    })
    return await Promise.race([choicePromise, abortGate.promise])
  } finally {
    signal.removeEventListener('abort', handleAbort)
  }
}

async function assertSafeDestinationPath(dataRoot: string, destination: string): Promise<void> {
  let relativeToRoot: string
  try {
    // 解析双侧规范路径，拦截经符号链接或目录别名写回私有数据目录的情况。
    const [canonicalRoot, canonicalParent] = await Promise.all([
      realpath(dataRoot),
      realpath(dirname(destination)),
    ])
    relativeToRoot = relative(canonicalRoot, canonicalParent)
  } catch (error) {
    throw new Error('会话日志导出失败，请检查目标目录权限和可用空间', { cause: error })
  }
  const escapesRoot =
    isAbsolute(relativeToRoot) || relativeToRoot === '..' || relativeToRoot.startsWith(`..${sep}`)
  if (relativeToRoot === '' || !escapesRoot) {
    throw new Error('会话日志导出不能覆盖原始日志或数据目录中的文件')
  }
}

function mapWriteStageError(error: unknown, signal: AbortSignal): Error {
  if (signal.aborted) {
    return new Error('会话日志导出已取消或超时', { cause: error })
  }
  if (
    error instanceof Error &&
    PASSTHROUGH_ERROR_PREFIXES.some(prefix => error.message.startsWith(prefix))
  ) {
    return error
  }
  return new Error('会话日志导出失败，请检查目标目录权限和可用空间', { cause: error })
}

async function writeZipArchiveAtomically(
  entries: readonly SessionLogEntry[],
  destination: string,
  signal: AbortSignal,
): Promise<void> {
  const partialPath = join(dirname(destination), `.${basename(destination)}.${randomUUID()}.part`)
  const outputStream = createWriteStream(partialPath, { flags: 'wx', mode: 0o600, signal })
  const writer = new SessionLogZipWriter(outputStream, { maxBytes: EXPORT_MAX_ARCHIVE_BYTES })
  try {
    /* oxlint-disable no-await-in-loop -- 条目需按广度优先顺序串行写入并在每步前复核源文件安全性。 */
    for (const entry of entries) {
      signal.throwIfAborted()
      await assertSessionLogSource(entry.sourcePath)
      await writer.addEntry(entry.archivePath, entry.sourcePath, signal)
    }
    /* oxlint-enable no-await-in-loop */
    await writer.finish()
    signal.throwIfAborted()
    await renameWithRetry(partialPath, destination)
  } catch (error) {
    // 必须先等待写入流关闭句柄后再删除 `.part`，避免 Windows 句柄占用导致清理残留。
    await writer.dispose()
    await rm(partialPath, { force: true })
    throw mapWriteStageError(error, signal)
  } finally {
    await writer.dispose()
  }
}

/**
 * 从 MyDSH 数据目录导出目标会话及其全部子会话日志为单个 ZIP 文件。
 * 先完成会话定位与校验再打开保存对话框，避免用户选定路径后才发现不可导出；
 * 写盘采用临时 `.part` 文件原子替换，异常或取消时自动清理半成品。
 * @throws Session ID 无效、会话缺失或损坏、目标非法、超出 2 GB 上限或写入失败时抛出中文错误。
 */
export async function saveSessionLog(
  options: SaveSessionLogOptions,
): Promise<DesktopSessionLogExportResult> {
  const sessionId = validateSessionId(options.sessionId)
  const signal = combineExportSignal(options.signal)
  const entries = await collectSessionLogsForExport(options.dataRoot, sessionId, signal)

  const destination = await waitForDestinationChoice(options.chooseDestination, signal)
  signal.throwIfAborted()
  if (destination === null) return { status: 'cancelled' }
  if (!isAbsolute(destination)) throw new Error('会话日志导出目标路径无效')
  await assertSafeDestinationPath(options.dataRoot, destination)
  signal.throwIfAborted()

  await writeZipArchiveAtomically(entries, destination, signal)
  return { status: 'saved', fileName: basename(destination) }
}
