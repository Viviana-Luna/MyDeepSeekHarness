/**
 * SSH SFTP 远端文件读写引擎：运行在后台 Runtime，提供目录分页、文本读取、Unified Diff 预演与原子写入。
 * 复用连接池提供的 SFTP 通道，不自建网络连接；所有目标路径均经远端 `realpath` 解析后再校验目录白名单。
 */
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type { FileEntry, SFTPWrapper, Stats } from 'ssh2'
import {
  CONNECTION_TOOL_BYTES,
  connectionPage,
  connectionPageKey,
} from '@mydsh/connection-access/output'
import { assertRemotePathAllowed, normalizeRemotePosixPath } from './agent-policy.ts'

const MAX_READ_BYTES = 2 * 1024 * 1024
const MAX_WRITE_BYTES = 1 * 1024 * 1024
const MAX_READ_CONTENT_BYTES = 34 * 1024
const BINARY_PROBE_BYTES = 8_192
const MAX_DIFF_PREVIEW_LINES = 120
const DIFF_CONTEXT_LINES = 3
const SFTP_NO_SUCH_FILE_CODE = 2
const PROTECTED_SYSTEM_FILES = new Set(['/etc/shadow', '/etc/gshadow', '/etc/sudoers'])

/** 限制 SFTP 工具返回 JSON 体积的默认字节预算常量。 */
export const SFTP_TOOL_BUDGET = CONNECTION_TOOL_BYTES

/** SFTP 远端目录列表单项摘要。 */
export type RemoteDirEntry = {
  readonly name: string
  readonly path: string
  readonly kind: 'file' | 'directory' | 'symlink' | 'other'
  readonly size: number
  readonly mode: string
  readonly modified_at: string
}

/** SFTP 按行读取远端文本文件的结构化返回。 */
export interface RemoteReadResult {
  readonly path: string
  readonly total_lines: number
  readonly start_line: number
  readonly end_line: number
  readonly truncated: boolean
  readonly byte_size: number
  readonly content: string
}

/** 写前预演快照：记录目标真实路径、原文件元信息、Unified Diff 与风险提示，尚未落盘。 */
export interface PreparedRemoteWrite {
  readonly resolvedPath: string
  readonly existed: boolean
  readonly originalMode: number | null
  readonly originalMtime: number | null
  readonly nextContent: string
  readonly nextBytes: number
  readonly diff: string
  readonly addedLines: number
  readonly removedLines: number
  readonly risks: readonly string[]
}

interface ExistingRemoteText {
  readonly existed: boolean
  readonly mode: number | null
  readonly mtime: number | null
  readonly content: string
}

function sftpRealpath(sftp: SFTPWrapper, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.realpath(target, (error, absPath) => (error ? reject(error) : resolve(absPath)))
  })
}

function sftpStat(sftp: SFTPWrapper, target: string): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.stat(target, (error, stats) => (error ? reject(error) : resolve(stats)))
  })
}

function sftpReaddir(sftp: SFTPWrapper, target: string): Promise<FileEntry[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(target, (error, entries) => (error ? reject(error) : resolve(entries)))
  })
}

function sftpReadFile(sftp: SFTPWrapper, target: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    sftp.readFile(target, (error, data) => (error ? reject(error) : resolve(data)))
  })
}

function sftpWriteFile(sftp: SFTPWrapper, target: string, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.writeFile(target, data, error => (error ? reject(error) : resolve()))
  })
}

function sftpChmod(sftp: SFTPWrapper, target: string, mode: number): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.chmod(target, mode, error => (error ? reject(error) : resolve()))
  })
}

function sftpUnlink(sftp: SFTPWrapper, target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.unlink(target, error => (error ? reject(error) : resolve()))
  })
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return code === SFTP_NO_SUCH_FILE_CODE || code === 'ENOENT'
}

function classifyModeKind(mode: number): RemoteDirEntry['kind'] {
  const fileType = mode & 0o170000
  if (fileType === 0o040000) return 'directory'
  if (fileType === 0o100000) return 'file'
  if (fileType === 0o120000) return 'symlink'
  return 'other'
}

function hasNullByte(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, BINARY_PROBE_BYTES)
  for (let index = 0; index < limit; index++) {
    if (buffer[index] === 0) return true
  }
  return false
}

async function resolveNearestAncestor(
  sftp: SFTPWrapper,
  cursor: string,
  missingSegments: readonly string[],
): Promise<string> {
  if (cursor === '/')
    return normalizeRemotePosixPath(posix.join('/', ...missingSegments), '远端路径')
  const parent = posix.dirname(cursor)
  const nextSegments = [posix.basename(cursor), ...missingSegments]
  try {
    const resolvedParent = normalizeRemotePosixPath(await sftpRealpath(sftp, parent), '远端父目录')
    return normalizeRemotePosixPath(posix.join(resolvedParent, ...nextSegments), '远端路径')
  } catch (error) {
    if (!isNotFoundError(error)) throw error
    return resolveNearestAncestor(sftp, parent, nextSegments)
  }
}

/**
 * 在远端展开符号链接并返回规范 POSIX 绝对路径；新建文件时逐级回溯首个已存在父目录以阻止软链逃逸。
 */
export async function resolveRemoteRealPath(
  sftp: SFTPWrapper,
  rawPath: string,
  options: { allowMissingLeaf?: boolean; allowDot?: boolean } = {},
): Promise<string> {
  if (options.allowDot && rawPath === '.') {
    return normalizeRemotePosixPath(await sftpRealpath(sftp, '.'), '远端主目录')
  }
  const normalized = normalizeRemotePosixPath(rawPath, '远端路径')
  try {
    return normalizeRemotePosixPath(await sftpRealpath(sftp, normalized), '远端路径')
  } catch (error) {
    if (!options.allowMissingLeaf || !isNotFoundError(error)) throw error
    return resolveNearestAncestor(sftp, normalized, [])
  }
}

/** 经 SFTP 列出远端目录项并按「目录优先 + 名称升序」分页返回。 */
export async function listRemoteDir(
  sftp: SFTPWrapper,
  input: {
    connectionId: string
    revision: number
    path?: string
    allowedPaths: readonly string[]
    cursor?: string | null
    limit?: number
  },
): Promise<{
  directory: string
  items: RemoteDirEntry[]
  next_cursor: string | null
  truncated: boolean
}> {
  const requested = input.path ?? input.allowedPaths[0] ?? '.'
  const resolvedDir = await resolveRemoteRealPath(sftp, requested, { allowDot: requested === '.' })
  assertRemotePathAllowed(resolvedDir, input.allowedPaths, '目标目录')
  const rawEntries = await sftpReaddir(sftp, resolvedDir)
  const items: RemoteDirEntry[] = rawEntries
    .filter(entry => entry.filename !== '.' && entry.filename !== '..')
    .map(entry => ({
      name: entry.filename,
      path: posix.join(resolvedDir, entry.filename),
      kind: classifyModeKind(entry.attrs.mode),
      size: entry.attrs.size,
      mode: (entry.attrs.mode & 0o7777).toString(8).padStart(4, '0'),
      modified_at: new Date(entry.attrs.mtime * 1000).toISOString(),
    }))
    .toSorted((left, right) => {
      if (left.kind === 'directory' && right.kind !== 'directory') return -1
      if (left.kind !== 'directory' && right.kind === 'directory') return 1
      return left.name.localeCompare(right.name)
    })
  const key = connectionPageKey([input.connectionId, input.revision, resolvedDir])
  const page = connectionPage(
    items,
    {
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    },
    { key, defaultLimit: 50, maxLimit: 200 },
  )
  return { directory: resolvedDir, ...page }
}

function sliceLinesWithinBudget(
  allLines: readonly string[],
  offsetLine: number,
  limitLines: number,
): { startLine: number; endLine: number; content: string; truncated: boolean } {
  const startIndex = Math.min(offsetLine - 1, allLines.length)
  const endCandidate = Math.min(startIndex + limitLines, allLines.length)
  const chosen: string[] = []
  let usedBytes = 0
  let cutByBudget = false
  for (let index = startIndex; index < endCandidate; index++) {
    const line = allLines[index]!
    const deltaBytes = Buffer.byteLength(line, 'utf8') + (chosen.length > 0 ? 1 : 0)
    if (chosen.length > 0 && usedBytes + deltaBytes > MAX_READ_CONTENT_BYTES) {
      cutByBudget = true
      break
    }
    if (chosen.length === 0 && deltaBytes > MAX_READ_CONTENT_BYTES) {
      chosen.push(line.slice(0, Math.floor(MAX_READ_CONTENT_BYTES / 2)))
      cutByBudget = true
      break
    }
    chosen.push(line)
    usedBytes += deltaBytes
  }
  const actualEnd = chosen.length === 0 ? startIndex : startIndex + chosen.length
  return {
    startLine: chosen.length === 0 ? offsetLine : startIndex + 1,
    endLine: actualEnd,
    content: chosen.join('\n'),
    truncated: cutByBudget || actualEnd < allLines.length,
  }
}

/**
 * 经 SFTP 按行范围读取远端文本文件，拦截敏感系统文件、目录、二进制内容与超 2 MiB 文件。
 */
export async function readRemoteFile(
  sftp: SFTPWrapper,
  input: {
    path: string
    allowedPaths: readonly string[]
    offsetLine?: number
    limitLines?: number
  },
): Promise<RemoteReadResult> {
  const offsetLine = input.offsetLine ?? 1
  const limitLines = input.limitLines ?? 200
  if (!Number.isInteger(offsetLine) || offsetLine < 1) {
    throw new Error('offset_line 必须是大于等于 1 的整数')
  }
  if (!Number.isInteger(limitLines) || limitLines < 1 || limitLines > 1_000) {
    throw new Error('limit_lines 必须是 1 至 1000 之间的整数')
  }
  const resolved = await resolveRemoteRealPath(sftp, input.path)
  if (PROTECTED_SYSTEM_FILES.has(resolved)) {
    throw new Error('PERMISSION_DENIED：禁止读取系统凭据敏感文件（shadow / sudoers）')
  }
  assertRemotePathAllowed(resolved, input.allowedPaths, '目标文件')
  const stats = await sftpStat(sftp, resolved)
  if (classifyModeKind(stats.mode) === 'directory') {
    throw new Error(`目标路径 ${resolved} 是目录，请改用 ssh_list_dir`)
  }
  if (stats.size > MAX_READ_BYTES) {
    throw new Error(
      `FILE_TOO_LARGE：文件 ${resolved} 大小为 ${stats.size} 字节（超过 2 MiB 上限），请使用 ssh_exec 配合 tail/head/grep 读取`,
    )
  }
  const raw = await sftpReadFile(sftp, resolved)
  if (hasNullByte(raw)) {
    throw new Error(`BINARY_FILE：文件 ${resolved} 为二进制内容，无法按文本读取`)
  }
  const text = raw.toString('utf8')
  const allLines = text.length === 0 ? [] : text.split(/\r?\n/u)
  const sliced = sliceLinesWithinBudget(allLines, offsetLine, limitLines)
  return {
    path: resolved,
    total_lines: allLines.length,
    start_line: sliced.startLine,
    end_line: sliced.endLine,
    truncated: sliced.truncated,
    byte_size: raw.length,
    content: sliced.content,
  }
}

/** 计算变更前后文本的简洁 Unified Diff 文本及增删行计数，用于确认卡预览。 */
export function buildUnifiedDiff(
  filePath: string,
  before: string,
  after: string,
): { diff: string; addedLines: number; removedLines: number } {
  const beforeLines = before.length === 0 ? [] : before.split('\n')
  const afterLines = after.length === 0 ? [] : after.split('\n')
  let prefix = 0
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const removed = beforeLines.slice(prefix, beforeLines.length - suffix)
  const added = afterLines.slice(prefix, afterLines.length - suffix)
  const contextStart = Math.max(0, prefix - DIFF_CONTEXT_LINES)
  const contextEndBefore = Math.min(
    beforeLines.length,
    beforeLines.length - suffix + DIFF_CONTEXT_LINES,
  )
  const contextEndAfter = Math.min(
    afterLines.length,
    afterLines.length - suffix + DIFF_CONTEXT_LINES,
  )
  const header = [
    `--- a${filePath}`,
    `+++ b${filePath}`,
    `@@ -${contextStart + 1},${contextEndBefore - contextStart} +${contextStart + 1},${contextEndAfter - contextStart} @@`,
  ]
  const body = [
    ...beforeLines.slice(contextStart, prefix).map(line => ` ${line}`),
    ...removed.map(line => `-${line}`),
    ...added.map(line => `+${line}`),
    ...beforeLines.slice(beforeLines.length - suffix, contextEndBefore).map(line => ` ${line}`),
  ]
  const preview =
    body.length > MAX_DIFF_PREVIEW_LINES
      ? [
          ...body.slice(0, MAX_DIFF_PREVIEW_LINES),
          `... (其余 ${body.length - MAX_DIFF_PREVIEW_LINES} 行已省略)`,
        ]
      : body
  return {
    diff: [...header, ...preview].join('\n'),
    addedLines: added.length,
    removedLines: removed.length,
  }
}

function collectWriteRisks(
  resolvedPath: string,
  existed: boolean,
  mode: 'replace' | 'overwrite',
): string[] {
  const risks: string[] = []
  if (resolvedPath.endsWith('/.ssh/authorized_keys') || resolvedPath.includes('/.ssh/')) {
    risks.push('修改 SSH 密钥或认证目录文件，将强制单次确认')
  }
  if (resolvedPath.startsWith('/etc/') || resolvedPath.startsWith('/usr/lib/systemd/')) {
    risks.push('修改系统级配置文件，将强制单次确认')
  }
  if (existed && mode === 'overwrite') risks.push('将整文件覆写已有远端文件')
  return risks
}

async function readExistingRemoteText(
  sftp: SFTPWrapper,
  resolvedPath: string,
): Promise<ExistingRemoteText> {
  try {
    const stats = await sftpStat(sftp, resolvedPath)
    if (classifyModeKind(stats.mode) === 'directory') {
      throw new Error(`目标路径 ${resolvedPath} 是目录，无法作为文件写入`)
    }
    if (stats.size > MAX_WRITE_BYTES) {
      throw new Error(`目标文件超过 1 MiB 写入上限（当前 ${stats.size} 字节）`)
    }
    const raw = await sftpReadFile(sftp, resolvedPath)
    if (hasNullByte(raw)) throw new Error('BINARY_FILE：不能修改二进制文件')
    return {
      existed: true,
      mode: stats.mode & 0o7777,
      mtime: stats.mtime,
      content: raw.toString('utf8'),
    }
  } catch (error) {
    if (!isNotFoundError(error)) throw error
    return { existed: false, mode: null, mtime: null, content: '' }
  }
}

function computeNextWriteContent(
  resolvedPath: string,
  existing: ExistingRemoteText,
  input: { mode: 'replace' | 'overwrite'; oldText?: string; newText?: string; content?: string },
): string {
  if (input.mode === 'overwrite') {
    if (typeof input.content !== 'string') throw new Error('overwrite 模式必须提供 content 字符串')
    return input.content
  }
  if (!existing.existed) throw new Error(`文件不存在，无法执行局部替换：${resolvedPath}`)
  if (!input.oldText) throw new Error('replace 模式必须提供非空的 old_text')
  const firstMatch = existing.content.indexOf(input.oldText)
  if (firstMatch < 0) {
    throw new Error('在目标文件中未找到指定的 old_text，请重新读取文件核对')
  }
  if (existing.content.indexOf(input.oldText, firstMatch + input.oldText.length) >= 0) {
    throw new Error('old_text 在文件中出现多次，请补充更多上下文使其唯一匹配')
  }
  return (
    existing.content.slice(0, firstMatch) +
    (input.newText ?? '') +
    existing.content.slice(firstMatch + input.oldText.length)
  )
}

/**
 * 预检远端文件写入权限与内容合法性并生成 Unified Diff，不修改远端文件系统。
 */
export async function prepareRemoteWrite(
  sftp: SFTPWrapper,
  input: {
    path: string
    allowedPaths: readonly string[]
    mode: 'replace' | 'overwrite'
    oldText?: string
    newText?: string
    content?: string
  },
): Promise<PreparedRemoteWrite> {
  const resolvedPath = await resolveRemoteRealPath(sftp, input.path, { allowMissingLeaf: true })
  if (PROTECTED_SYSTEM_FILES.has(resolvedPath)) {
    throw new Error('PERMISSION_DENIED：禁止直接写入系统凭据敏感文件（shadow / sudoers）')
  }
  assertRemotePathAllowed(resolvedPath, input.allowedPaths, '目标文件')
  const existing = await readExistingRemoteText(sftp, resolvedPath)
  const nextContent = computeNextWriteContent(resolvedPath, existing, input)
  const nextBytes = Buffer.byteLength(nextContent, 'utf8')
  if (nextBytes > MAX_WRITE_BYTES) {
    throw new Error(`写入内容超过 1 MiB 上限（当前 ${nextBytes} 字节）`)
  }
  const { diff, addedLines, removedLines } = buildUnifiedDiff(
    resolvedPath,
    existing.content,
    nextContent,
  )
  return {
    resolvedPath,
    existed: existing.existed,
    originalMode: existing.mode,
    originalMtime: existing.mtime,
    nextContent,
    nextBytes,
    diff,
    addedLines,
    removedLines,
    risks: collectWriteRisks(resolvedPath, existing.existed, input.mode),
  }
}

function renameAtomically(sftp: SFTPWrapper, sourcePath: string, destPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const extRename = (
      sftp as SFTPWrapper & {
        ext_openssh_rename?: (
          src: string,
          dest: string,
          cb: (err?: Error | null) => void,
        ) => boolean
      }
    ).ext_openssh_rename
    if (typeof extRename === 'function') {
      extRename.call(sftp, sourcePath, destPath, error => {
        if (!error) {
          resolve()
          return
        }
        sftp.rename(sourcePath, destPath, fallbackErr =>
          fallbackErr ? reject(fallbackErr) : resolve(),
        )
      })
      return
    }
    sftp.rename(sourcePath, destPath, error => (error ? reject(error) : resolve()))
  })
}

/**
 * 提交经用户批准的远端文件写入：复核 `mtime` 阻止并发覆写，优先以同目录临时文件原子重命名落盘。
 * @throws 远端文件在审批期间被其他进程修改时抛出 `FILE_CONFLICT`。
 */
export async function commitRemoteWrite(
  sftp: SFTPWrapper,
  prepared: PreparedRemoteWrite,
): Promise<{ path: string; bytes: number; created: boolean; atomic: boolean }> {
  if (prepared.existed) {
    const current = await sftpStat(sftp, prepared.resolvedPath)
    if (prepared.originalMtime !== null && current.mtime !== prepared.originalMtime) {
      throw new Error('FILE_CONFLICT：远端文件在审批期间已被修改，已中止写入，请重新读取后再试')
    }
  }
  const payload = Buffer.from(prepared.nextContent, 'utf8')
  const directory = posix.dirname(prepared.resolvedPath)
  const tempPath = posix.join(
    directory,
    `.${posix.basename(prepared.resolvedPath)}.mydsh-${randomUUID().slice(0, 8)}.tmp`,
  )
  let tempCreated = false
  try {
    await sftpWriteFile(sftp, tempPath, payload)
    tempCreated = true
    if (prepared.originalMode !== null) {
      await sftpChmod(sftp, tempPath, prepared.originalMode).catch(() => {})
    }
    try {
      await renameAtomically(sftp, tempPath, prepared.resolvedPath)
      tempCreated = false
      return {
        path: prepared.resolvedPath,
        bytes: payload.length,
        created: !prepared.existed,
        atomic: true,
      }
    } catch {
      // 标准 SFTP v3 不支持 rename 覆盖既有文件且服务端未开启 posix-rename 时，安全回退为直接覆写。
      await sftpWriteFile(sftp, prepared.resolvedPath, payload)
      if (prepared.originalMode !== null) {
        await sftpChmod(sftp, prepared.resolvedPath, prepared.originalMode).catch(() => {})
      }
      return {
        path: prepared.resolvedPath,
        bytes: payload.length,
        created: !prepared.existed,
        atomic: false,
      }
    }
  } finally {
    if (tempCreated) await sftpUnlink(sftp, tempPath).catch(() => {})
  }
}
