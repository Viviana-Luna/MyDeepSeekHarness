/**
 * 项目目录浏览、文件读取与乐观锁原子写入模块：运行在后台 Runtime 进程。
 * 负责列出隐藏 `.git` 的目录条目并标注 Git 忽略状态、按 2 MiB 文本上限与图片魔数校验读取文件，
 * 以及基于 `sha256` revision 校验和临时文件原子替换安全保存文本；临时写入文件在 `finally` 中清理。
 */
import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { chmod, lstat, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { languageFromPath } from '../../shared/file-language.ts'
import {
  desktopImageMediaTypeFromFileName,
  detectDesktopImageMediaType,
  type DesktopImageAttachmentMediaType,
} from '../../shared/image-attachments.ts'
import type { UnknownRecord } from '../../shared/validation.ts'
import { renameWithRetry } from '../filesystem/file-operations.ts'
import { resolveGitIgnoredPaths } from './git-ignore-resolver.ts'
import {
  computeContentRevision,
  resolveBoundedProjectPath,
  validateSha256Revision,
  type ProjectRecord,
} from './project-access.ts'

const MAX_DIRECTORY_ENTRIES = 1_000
const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024
const BINARY_SNIFF_BYTES = 8_192

/** 项目文件树中的单个目录项元数据。 */
export interface ProjectDirectoryEntry {
  name: string
  relativePath: string
  kind: 'directory' | 'file' | 'symlink'
  size?: number
  gitIgnored?: boolean
}

interface ProjectFileBase {
  relativePath: string
  byteLength: number
}

/** 内置文本编辑器与查看器读取到的 UTF-8 文本文件快照。 */
export interface ProjectTextFile extends ProjectFileBase {
  kind: 'text'
  content: string
  revision: string
  lineCount: number
  language: string
}

/** 内置图片查看器读取到的经过魔数核验的图片文件数据。 */
export interface ProjectImageFile extends ProjectFileBase {
  kind: 'image'
  mediaType: DesktopImageAttachmentMediaType
  base64: string
}

/** 项目文件读取结果联合类型（文本或图片）。 */
export type ProjectFile = ProjectTextFile | ProjectImageFile

/** 乐观并发保存结果：成功返回新文件快照，外部已变更时返回冲突信息阻止静默覆盖。 */
export type ProjectFileWriteResult =
  | {
      status: 'saved'
      file: ProjectTextFile
    }
  | {
      status: 'conflict'
      relativePath: string
      currentRevision: string
      currentByteLength: number
    }

/** 标识文件因超限、二进制或编码异常无法作为 UTF-8 文本处理的领域错误。 */
export class ProjectFileContentError extends Error {
  constructor(
    message: string,
    readonly reason: 'too-large' | 'binary' | 'encoding',
  ) {
    super(message)
    this.name = 'ProjectFileContentError'
  }
}

function entryKindSortRank(kind: ProjectDirectoryEntry['kind']): number {
  if (kind === 'directory') return 0
  if (kind === 'file') return 1
  return 2
}

async function toDirectoryEntry(
  parentAbsolutePath: string,
  parentRelativePath: string,
  child: Dirent,
): Promise<ProjectDirectoryEntry | null> {
  const relativePath =
    parentRelativePath === '' ? child.name : `${parentRelativePath}/${child.name}`
  if (child.isSymbolicLink()) return { name: child.name, relativePath, kind: 'symlink' }
  if (child.isDirectory()) return { name: child.name, relativePath, kind: 'directory' }
  try {
    const meta = await lstat(resolve(parentAbsolutePath, child.name))
    if (!meta.isFile()) return null
    return { name: child.name, relativePath, kind: 'file', size: meta.size }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // 构建工具或外部编辑器并发清理临时文件时跳过刚消失的条目，避免整层列表失败。
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}

/** 列出指定项目子目录的可见条目（过滤 `.git`、标注 `.gitignore` 忽略状态并排序）。 */
export async function listProjectDirectory(
  project: ProjectRecord,
  relativePathInput: unknown,
): Promise<{
  relativePath: string
  entries: ProjectDirectoryEntry[]
  truncated: boolean
}> {
  const target = await resolveBoundedProjectPath(project, relativePathInput, true)
  const dirStat = await stat(target.absolutePath)
  if (!dirStat.isDirectory()) throw new Error('请求的项目路径不是目录')

  const rawChildren = await readdir(target.absolutePath, { withFileTypes: true })
  const visibleChildren = rawChildren.filter(child => child.name !== '.git')
  const mapped = await Promise.all(
    visibleChildren
      .slice(0, MAX_DIRECTORY_ENTRIES)
      .map(child => toDirectoryEntry(target.absolutePath, target.relativePath, child)),
  )
  const entries = mapped.filter((entry): entry is ProjectDirectoryEntry => entry !== null)
  const ignoredPaths = await resolveGitIgnoredPaths(project.realCwd, entries)
  for (const entry of entries) {
    if (ignoredPaths.has(entry.relativePath)) entry.gitIgnored = true
  }
  entries.sort(
    (left, right) =>
      entryKindSortRank(left.kind) - entryKindSortRank(right.kind) ||
      left.name.localeCompare(right.name),
  )
  return {
    relativePath: target.relativePath,
    entries,
    truncated: visibleChildren.length > MAX_DIRECTORY_ENTRIES,
  }
}

function decodeUtf8TextBuffer(
  buffer: Buffer,
  sizeErrorMessage: string,
  binaryErrorMessage: string,
): string {
  if (buffer.byteLength > MAX_TEXT_FILE_BYTES) {
    throw new ProjectFileContentError(sizeErrorMessage, 'too-large')
  }
  if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    throw new ProjectFileContentError(binaryErrorMessage, 'binary')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    throw new ProjectFileContentError('文件不是有效的 UTF-8 文本', 'encoding')
  }
}

/** 读取项目内的文本文件（限 2 MiB UTF-8）或经魔数校验的图片文件。 */
export async function readProjectFile(
  project: ProjectRecord,
  relativePathInput: unknown,
): Promise<ProjectFile> {
  const target = await resolveBoundedProjectPath(project, relativePathInput)
  const fileStat = await stat(target.absolutePath)
  if (!fileStat.isFile()) throw new Error('请求的项目路径不是文件')

  const expectedImageType = desktopImageMediaTypeFromFileName(target.relativePath)
  if (expectedImageType !== null) {
    const rawBytes = await readFile(target.absolutePath)
    const detectedType = detectDesktopImageMediaType(rawBytes)
    if (detectedType !== expectedImageType) {
      throw new ProjectFileContentError('图片内容与文件扩展名不匹配', 'binary')
    }
    return {
      kind: 'image',
      relativePath: target.relativePath,
      mediaType: detectedType,
      base64: rawBytes.toString('base64'),
      byteLength: rawBytes.byteLength,
    }
  }

  if (fileStat.size > MAX_TEXT_FILE_BYTES) {
    throw new ProjectFileContentError('文件超过内置查看器的 2 MiB 上限', 'too-large')
  }
  const rawBytes = await readFile(target.absolutePath)
  const content = decodeUtf8TextBuffer(
    rawBytes,
    '文件超过内置查看器的 2 MiB 上限',
    '内置查看器暂不显示二进制文件',
  )
  return {
    kind: 'text',
    relativePath: target.relativePath,
    content,
    revision: computeContentRevision(rawBytes),
    byteLength: rawBytes.byteLength,
    lineCount: content === '' ? 0 : content.split('\n').length,
    language: languageFromPath(target.relativePath),
  }
}

function validateWritableTextContent(value: unknown): Buffer {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new Error('文件内容必须是有效的 UTF-8 文本')
  }
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.byteLength > MAX_TEXT_FILE_BYTES) {
    throw new Error('文件内容超过内置编辑器的 2 MiB 上限')
  }
  return bytes
}

async function replaceFileAtomically(options: {
  requestedPath: string
  targetAbsolutePath: string
  targetRelativePath: string
  nextBytes: Buffer
  expectedCurrentRevision: string
  posixMode: number | undefined
}): Promise<ProjectFileWriteResult | null> {
  const {
    requestedPath,
    targetAbsolutePath,
    targetRelativePath,
    nextBytes,
    expectedCurrentRevision,
    posixMode,
  } = options
  const tempPath = resolve(
    dirname(targetAbsolutePath),
    `.${basename(targetAbsolutePath)}.mydsh-${randomUUID()}.tmp`,
  )
  try {
    await writeFile(tempPath, nextBytes, {
      flag: 'wx',
      ...(posixMode === undefined ? {} : { mode: posixMode }),
    })
    if (posixMode !== undefined) await chmod(tempPath, posixMode)
    const latestStat = await lstat(requestedPath)
    if (!latestStat.isFile() || latestStat.isSymbolicLink()) {
      throw new Error('保存前文件类型已经变化，已停止写入')
    }
    const latestBytes = await readFile(targetAbsolutePath)
    const latestRevision = computeContentRevision(latestBytes)
    if (latestRevision !== expectedCurrentRevision) {
      return {
        status: 'conflict',
        relativePath: targetRelativePath,
        currentRevision: latestRevision,
        currentByteLength: latestBytes.byteLength,
      }
    }
    await renameWithRetry(tempPath, targetAbsolutePath)
    return null
  } finally {
    await rm(tempPath, { force: true }).catch(() => undefined)
  }
}

/**
 * 基于 `expectedRevision` / `overwriteRevision` 乐观并发校验原子保存已存在的普通 UTF-8 文件。
 * 若外部已修改文件且未显式确认覆盖该新版本，返回 `conflict` 而不改动磁盘内容。
 */
export async function writeProjectFile(
  project: ProjectRecord,
  payload: UnknownRecord,
): Promise<ProjectFileWriteResult> {
  const target = await resolveBoundedProjectPath(project, payload.relativePath)
  const requestedPath = resolve(project.realCwd, target.relativePath)
  const requestedStat = await lstat(requestedPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error('目标文件已从磁盘删除，无法直接保存')
    throw error
  })
  if (!requestedStat.isFile() || requestedStat.isSymbolicLink()) {
    throw new Error('只能保存项目内已经存在的普通文本文件')
  }
  if (desktopImageMediaTypeFromFileName(target.relativePath) !== null) {
    throw new Error('图片查看器不支持写入文件')
  }

  const expectedRevision = validateSha256Revision(payload.expectedRevision, '文件读取 revision')
  const overwriteRevision =
    payload.overwriteRevision === undefined
      ? null
      : validateSha256Revision(payload.overwriteRevision, '冲突确认 revision')
  const nextBytes = validateWritableTextContent(payload.content)

  const currentBytes = await readFile(target.absolutePath)
  decodeUtf8TextBuffer(
    currentBytes,
    '文件超过内置编辑器的 2 MiB 上限',
    '内置编辑器不能写入二进制文件',
  )
  const currentRevision = computeContentRevision(currentBytes)
  if (currentRevision !== expectedRevision && overwriteRevision !== currentRevision) {
    return {
      status: 'conflict',
      relativePath: target.relativePath,
      currentRevision,
      currentByteLength: currentBytes.byteLength,
    }
  }

  // Windows 无 POSIX 权限位，chmod 会误改只读属性，因此仅在 POSIX 平台继承原文件模式位。
  const posixMode = process.platform === 'win32' ? undefined : requestedStat.mode & 0o7777
  const raceConflict = await replaceFileAtomically({
    requestedPath,
    targetAbsolutePath: target.absolutePath,
    targetRelativePath: target.relativePath,
    nextBytes,
    expectedCurrentRevision: currentRevision,
    posixMode,
  })
  if (raceConflict !== null) return raceConflict

  const saved = await readProjectFile(project, target.relativePath)
  if (saved.kind !== 'text') throw new Error('保存后的文件类型无效')
  return { status: 'saved', file: saved }
}
