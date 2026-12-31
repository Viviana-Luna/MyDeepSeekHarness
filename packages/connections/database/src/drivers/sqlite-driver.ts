/**
 * SQLite 驱动调度层：在独立隔离子进程中运行 `sqlite-worker.js`，施加 8 MiB 输出上限与 20 秒超时，
 * 并在收到 `AbortSignal` 时立即以 `SIGKILL` 强制结束阻塞查询，不阻塞主事件循环也不留文件锁。
 * 运行在后台 Runtime；每次调用拥有一个短生命周期子进程并在退出/中止时清理定时器与监听器。
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { DatabaseBatchMutationResult, DatabaseProfile, DatabaseResult } from '../../types.d.ts'
import { DATABASE_LIMITS, type DatabaseBatchMutationExecutionItem } from './shared.ts'
import { validateSqliteFilePath } from './sqlite-path.ts'

interface SqliteWorkerEnvelope<T> {
  readonly ok: boolean
  readonly value?: T
  readonly message?: string
}

const MAX_STDERR_BYTES = 8192
const WORKER_ENTRY_URL = new URL(
  import.meta.url.endsWith('.ts') ? '../../lib/drivers/sqlite-worker.js' : './sqlite-worker.js',
  import.meta.url,
)
const WORKER_ENTRY_PATH = fileURLToPath(WORKER_ENTRY_URL)

function buildWorkerEnv(): NodeJS.ProcessEnv {
  // 在 Electron 或显式指定的 Node 宿主下开启 ELECTRON_RUN_AS_NODE，避免子进程启动桌面窗口。
  const needsNodeMode = Boolean(process.env.MYDSH_NODE_EXECUTABLE || process.versions.electron)
  return {
    ...process.env,
    ...(needsNodeMode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  }
}

function decodeWorkerResponse<T>(stdoutText: string, stderrText: string, code: number | null): T {
  const trimmed = stdoutText.trim()
  if (!trimmed) {
    const detail = stderrText.trim()
    throw new Error(
      detail
        ? `SQLite 执行失败（退出码 ${code ?? '未知'}）：${detail}`
        : `SQLite 子进程意外退出（退出码 ${code ?? '未知'}）`,
    )
  }
  const envelope = JSON.parse(trimmed) as SqliteWorkerEnvelope<T>
  if (envelope.ok && envelope.value !== undefined) return envelope.value
  throw new Error(envelope.message ?? 'SQLite 执行失败')
}

function terminateChildQuietly(child: ReturnType<typeof spawn>): void {
  if (child.killed) return
  try {
    child.kill('SIGKILL')
  } catch {
    // 子进程已退出时忽略终止异常。
  }
}

function invokeSqliteWorker<T>(payload: Record<string, unknown>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const executable = process.env.MYDSH_NODE_EXECUTABLE ?? process.execPath
  return new Promise<T>((resolve, reject) => {
    const child = spawn(executable, [WORKER_ENTRY_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildWorkerEnv(),
    })
    let settled = false
    const stdoutParts: Buffer[] = []
    const stderrParts: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0

    const teardown = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }

    const abortWith = (error: unknown, killProcess: boolean) => {
      if (settled) return
      settled = true
      teardown()
      if (killProcess) terminateChildQuietly(child)
      reject(error instanceof Error ? error : new Error(String(error)))
    }

    const onAbort = () => abortWith(signal.reason ?? new Error('数据库操作已取消'), true)
    const timer = setTimeout(
      () => abortWith(new Error('数据库操作超过 20 秒，已终止本地 SQLite 查询'), true),
      DATABASE_LIMITS.timeoutMs,
    )

    signal.addEventListener('abort', onAbort, { once: true })
    child.stdin.on('error', () => {})
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return
      stdoutBytes += chunk.byteLength
      if (stdoutBytes > DATABASE_LIMITS.wireBytes) {
        abortWith(new Error('数据库返回数据超过 8 MiB，已停止读取'), true)
        return
      }
      stdoutParts.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (settled || stderrBytes >= MAX_STDERR_BYTES) return
      const slice = chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes)
      stderrParts.push(slice)
      stderrBytes += slice.byteLength
    })
    child.once('error', error => abortWith(error, true))
    child.once('close', code => {
      if (settled) return
      settled = true
      teardown()
      try {
        const stdoutText = Buffer.concat(stdoutParts).toString('utf8')
        const stderrText = Buffer.concat(stderrParts).toString('utf8')
        resolve(decodeWorkerResponse<T>(stdoutText, stderrText, code))
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

/** 在只读隔离子进程中执行单条 SQLite 查询并返回有界表格结果。 */
export async function readSqliteDatabase(input: {
  profile: DatabaseProfile
  sql: string
  values: unknown[]
  limit: number
  signal: AbortSignal
}): Promise<DatabaseResult> {
  const filePath = await validateSqliteFilePath(input.profile.filePath, { writable: false })
  return invokeSqliteWorker<DatabaseResult>(
    {
      mode: 'read',
      filePath,
      sql: input.sql,
      values: input.values,
      limit: input.limit,
      cellBytes: DATABASE_LIMITS.cellBytes,
      resultBytes: DATABASE_LIMITS.resultBytes,
    },
    input.signal,
  )
}

/** 在单一只读 SQLite 子进程连接中顺序执行多条查询并共享结果字节上限。 */
export async function readSqliteDatabaseBatch(input: {
  profile: DatabaseProfile
  queries: readonly string[]
  limitPerQuery: number
  signal: AbortSignal
}): Promise<DatabaseResult[]> {
  const filePath = await validateSqliteFilePath(input.profile.filePath, { writable: false })
  return invokeSqliteWorker<DatabaseResult[]>(
    {
      mode: 'readBatch',
      filePath,
      queries: [...input.queries],
      limitPerQuery: input.limitPerQuery,
      cellBytes: DATABASE_LIMITS.cellBytes,
      resultBytes: DATABASE_LIMITS.resultBytes,
    },
    input.signal,
  )
}

/** 在写锁事务内执行批量 SQLite DML/DDL 语句，失败时自动整体回滚。 */
export async function executeSqliteDatabaseBatch(input: {
  profile: DatabaseProfile
  statements: readonly DatabaseBatchMutationExecutionItem[]
  signal: AbortSignal
}): Promise<DatabaseBatchMutationResult> {
  const filePath = await validateSqliteFilePath(input.profile.filePath, { writable: true })
  return invokeSqliteWorker<DatabaseBatchMutationResult>(
    {
      mode: 'executeBatch',
      filePath,
      statements: input.statements.map(item => ({ ...item })),
    },
    input.signal,
  )
}
