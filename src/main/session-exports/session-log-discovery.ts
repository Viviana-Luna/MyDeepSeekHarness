/**
 * 主进程会话日志只读发现器：扫描 MyDSH 数据目录下的 sessions 布局，依据日志头行定位目标会话及全部子会话。
 * 头行读取拥有短生命周期的文件流与 Zstandard 解压流，完成、异常或取消时统一销毁并等待关闭；
 * 不修改、不截断原日志，也不访问 HTTP 或外部 DSH。
 */

import { constants, type Dirent } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { finished, pipeline } from 'node:stream/promises'
import { createZstdDecompress } from 'node:zlib'
import {
  SESSION_LOG_GENERATION,
  sessionDirectorySegment,
  sessionProjectDirectoryKey,
} from '../../shared/session-paths.ts'
import { isRecord } from '../../shared/validation.ts'

const MAX_HEADER_LINE_BYTES = 1024 * 1024
const NEWLINE_BYTE = 0x0a

/** 可导出的单份会话日志条目；归档路径保持 `sessions/<项目>/<会话>/<文件>` 布局。 */
export interface SessionLogEntry {
  readonly sessionId: string
  readonly archivePath: string
  readonly sourcePath: string
}

interface IndexedSession extends SessionLogEntry {
  readonly parentSession?: string
}

interface LogGenerationFile {
  readonly name: string
  readonly version: number
  readonly compressed: boolean
}

interface ParsedSessionHeader {
  readonly sessionId: string
  readonly cwd?: string
  readonly parentSession?: string
}

type SessionDirectoryIssue = 'no-log' | 'corrupt'

interface SessionScanCatalog {
  readonly sessionsById: Map<string, IndexedSession[]>
  readonly issuesByDirectory: Map<string, SessionDirectoryIssue>
}

interface SessionDirectoryCoords {
  readonly dataRoot: string
  readonly projectDir: string
  readonly sessionDir: string
}

/**
 * 复核固定四层目录链路与目标日志文件本身，拒绝符号链接及非普通文件。
 * 原生保存对话框可能长时间停留，调用方须在复制每份日志前再次调用，不能仅依赖扫描阶段结果。
 * @throws 任意层级不是真实目录或目标不是普通文件时抛出中文错误。
 */
export async function assertSessionLogSource(sourcePath: string): Promise<void> {
  const sessionDir = dirname(sourcePath)
  const projectDir = dirname(sessionDir)
  const sessionsDir = dirname(projectDir)
  const dataRootDir = dirname(sessionsDir)
  /* oxlint-disable no-await-in-loop -- 按固定层级顺序逐级 lstat 核验，尽早拦截符号链接。 */
  for (const directory of [dataRootDir, sessionsDir, projectDir, sessionDir]) {
    if (!(await lstat(directory)).isDirectory()) {
      throw new Error('会话日志目录无效或包含符号链接')
    }
  }
  /* oxlint-enable no-await-in-loop */
  if (!(await lstat(sourcePath)).isFile()) {
    throw new Error('会话日志不是普通文件')
  }
}

async function readFirstHeaderLine(
  sourcePath: string,
  compressed: boolean,
  signal?: AbortSignal,
): Promise<string> {
  await assertSessionLogSource(sourcePath)
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  const handle = await open(sourcePath, openFlags)
  const fileStream = handle.createReadStream({ signal })
  const zstdStream = compressed ? createZstdDecompress() : undefined
  const readable = zstdStream ?? fileStream
  const completion = zstdStream
    ? pipeline(fileStream, zstdStream)
    : finished(fileStream, { cleanup: true })
  // 读取完首行后会主动销毁流，提前吞掉预期的提前中断拒绝以避免未处理 Promise 异常。
  void completion.catch(() => undefined)

  const parts: Buffer[] = []
  let byteCount = 0
  try {
    for await (const rawChunk of readable as AsyncIterable<Buffer>) {
      signal?.throwIfAborted()
      const lineBreak = rawChunk.indexOf(NEWLINE_BYTE)
      const slice = lineBreak < 0 ? rawChunk : rawChunk.subarray(0, lineBreak)
      byteCount += slice.length
      if (byteCount > MAX_HEADER_LINE_BYTES) throw new Error('会话头行超过大小上限')
      parts.push(slice)
      if (lineBreak >= 0) {
        return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))
      }
    }
    throw new Error('会话日志没有完整头行')
  } finally {
    fileStream.destroy()
    readable.destroy()
    await completion.catch(() => undefined)
  }
}

function parseSessionHeaderLine(line: string, expectedVersion: number): ParsedSessionHeader {
  const parsed: unknown = JSON.parse(line)
  if (!isRecord(parsed)) throw new Error('会话头行字段无效')
  const { type, version, id, cwd, parentSession } = parsed
  if (type !== 'session' || version !== expectedVersion || typeof id !== 'string') {
    throw new Error('会话头行字段无效')
  }
  if (cwd !== undefined && typeof cwd !== 'string') {
    throw new Error('会话头行字段无效')
  }
  if (parentSession !== undefined && (typeof parentSession !== 'string' || parentSession === '')) {
    throw new Error('会话头行字段无效')
  }
  return {
    sessionId: id,
    ...(cwd === undefined ? {} : { cwd }),
    ...(parentSession === undefined ? {} : { parentSession }),
  }
}

function pickLatestLogGeneration(entries: readonly Dirent[]): LogGenerationFile | undefined {
  const candidates: LogGenerationFile[] = []
  for (const entry of entries) {
    const match = SESSION_LOG_GENERATION.exec(entry.name)
    if (match === null) continue
    if (!entry.isFile()) throw new Error('会话日志不是普通文件')
    const version = Number(match[1] ?? 0)
    if (!Number.isSafeInteger(version)) throw new Error('会话日志版本无效')
    candidates.push({ name: entry.name, version, compressed: match[2] !== undefined })
  }
  candidates.sort((left, right) => right.version - left.version)
  const latest = candidates[0]
  if (latest === undefined) return undefined
  if (candidates.some(item => item.compressed !== latest.compressed)) {
    throw new Error('会话日志混用了 JSONL 和 Zstandard 编码')
  }
  return latest
}

async function verifyPhysicalMatchesHeaderPath(
  dataRoot: string,
  sourcePath: string,
  archivePath: string,
): Promise<void> {
  const canonicalPath = join(dataRoot, archivePath)
  if (sourcePath === canonicalPath) return
  // 与持久化层保持一致：仅接受大小写不敏感文件系统上的同一文件别名，依然拒绝符号链接。
  await assertSessionLogSource(canonicalPath)
  const [actualReal, expectedReal] = await Promise.all([
    realpath(sourcePath),
    realpath(canonicalPath),
  ])
  if (actualReal !== expectedReal) throw new Error('会话头行与物理目录不一致')
}

async function indexSingleSessionDirectory(
  coords: SessionDirectoryCoords,
  catalog: SessionScanCatalog,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  const directory = join(coords.dataRoot, 'sessions', coords.projectDir, coords.sessionDir)
  let record: IndexedSession
  try {
    const selected = pickLatestLogGeneration(await readdir(directory, { withFileTypes: true }))
    if (selected === undefined) {
      catalog.issuesByDirectory.set(coords.sessionDir, 'no-log')
      return
    }
    const sourcePath = join(directory, selected.name)
    const headerLine = await readFirstHeaderLine(sourcePath, selected.compressed, signal)
    const header = parseSessionHeaderLine(headerLine, selected.version)
    // 归档路径采用头行推导的规范拼写，确保在区分大小写的文件系统上仍能按头行还原定位。
    const archivePath = `sessions/${sessionProjectDirectoryKey(header.cwd)}/${sessionDirectorySegment(header.sessionId)}/${selected.name}`
    await verifyPhysicalMatchesHeaderPath(coords.dataRoot, sourcePath, archivePath)
    record = {
      sessionId: header.sessionId,
      sourcePath,
      archivePath,
      ...(header.parentSession === undefined ? {} : { parentSession: header.parentSession }),
    }
  } catch {
    signal?.throwIfAborted()
    catalog.issuesByDirectory.set(coords.sessionDir, 'corrupt')
    return
  }
  const existing = catalog.sessionsById.get(record.sessionId)
  if (existing !== undefined) existing.push(record)
  else catalog.sessionsById.set(record.sessionId, [record])
}

async function scanAllSessionDirectories(
  dataRoot: string,
  signal?: AbortSignal,
): Promise<SessionScanCatalog> {
  signal?.throwIfAborted()
  const catalog: SessionScanCatalog = { sessionsById: new Map(), issuesByDirectory: new Map() }
  const sessionsRoot = join(dataRoot, 'sessions')
  let projectEntries: Dirent[]
  try {
    if (!(await lstat(sessionsRoot)).isDirectory()) {
      throw new Error('会话根目录无效或包含符号链接')
    }
    projectEntries = await readdir(sessionsRoot, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return catalog
    throw new Error('无法读取会话日志目录，请检查目录权限', { cause: error })
  }

  const sortedProjects = projectEntries.toSorted((a, b) => a.name.localeCompare(b.name))
  /* oxlint-disable no-await-in-loop -- 串行扫描以控制并发句柄数并在每步之间响应取消信号。 */
  for (const project of sortedProjects) {
    signal?.throwIfAborted()
    if (!project.isDirectory()) continue
    const sessionEntries = await readdir(join(sessionsRoot, project.name), { withFileTypes: true })
    const sortedSessions = sessionEntries.toSorted((a, b) => a.name.localeCompare(b.name))
    for (const session of sortedSessions) {
      if (!session.isDirectory()) continue
      await indexSingleSessionDirectory(
        { dataRoot, projectDir: project.name, sessionDir: session.name },
        catalog,
        signal,
      )
    }
  }
  /* oxlint-enable no-await-in-loop */
  return catalog
}

function resolveUniqueSession(catalog: SessionScanCatalog, sessionId: string): IndexedSession {
  const matches = catalog.sessionsById.get(sessionId)
  if (matches !== undefined) {
    if (matches.length === 1) return matches[0]!
    throw new Error('要导出的会话存在重复 ID，无法确定日志来源')
  }
  const issue = catalog.issuesByDirectory.get(sessionDirectorySegment(sessionId))
  if (issue === 'corrupt') throw new Error('要导出的会话日志已损坏，无法导出')
  if (issue === 'no-log') throw new Error('要导出的会话还没有可导出的日志')
  throw new Error('要导出的会话已不存在')
}

function buildParentChildrenIndex(
  sessionsById: ReadonlyMap<string, readonly IndexedSession[]>,
): Map<string, string[]> {
  const childrenByParent = new Map<string, string[]>()
  for (const duplicates of sessionsById.values()) {
    // 遍历同一 ID 的全部副本：重复副本可能指向不同父会话，关联到任一父会话时都必须拒绝导出。
    for (const session of duplicates) {
      if (session.parentSession === undefined) continue
      const list = childrenByParent.get(session.parentSession) ?? []
      list.push(session.sessionId)
      childrenByParent.set(session.parentSession, list)
    }
  }
  return childrenByParent
}

/**
 * 收集目标会话及其通过 `parentSession` 关联的全部后代会话，返回广度优先且同层按 ID 排序的日志清单。
 * 仅校验头行，不改动源文件；无关目录的损坏日志不会阻断本次扫描，目标或子会话存在重复 ID 时拒绝导出。
 * @throws 目标会话不存在、无日志、头行损坏、存在重复 ID 或调用方中止时抛出。
 */
export async function collectSessionLogsForExport(
  dataRoot: string,
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionLogEntry[]> {
  const catalog = await scanAllSessionDirectories(dataRoot, signal)
  const rootSession = resolveUniqueSession(catalog, sessionId)
  const childrenByParent = buildParentChildrenIndex(catalog.sessionsById)

  const queue: IndexedSession[] = [rootSession]
  const visited = new Set<string>([rootSession.sessionId])
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    signal?.throwIfAborted()
    const current = queue[cursor]!
    const childIds = (childrenByParent.get(current.sessionId) ?? []).toSorted()
    for (const childId of childIds) {
      if (visited.has(childId)) continue
      visited.add(childId)
      queue.push(resolveUniqueSession(catalog, childId))
    }
  }

  return queue.map(item => ({
    sessionId: item.sessionId,
    sourcePath: item.sourcePath,
    archivePath: item.archivePath,
  }))
}
