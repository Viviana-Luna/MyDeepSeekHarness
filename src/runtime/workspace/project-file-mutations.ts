/**
 * 项目内受控文件树增改操作：在严格项目根目录边界内执行新建文件、新建目录与重命名。
 * 拒绝路径穿越、绝对/盘符路径、`.git` 目录修改、Windows 非法保留名与符号链接逃逸；
 * 新建文件采用原子 `wx` 写入避免覆盖已有文件，支持一次输入嵌套路径自动创建父目录。
 */
import { realpath as fsRealpath } from 'node:fs'
import { lstat, mkdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { renameWithRetry } from '../filesystem/file-operations.ts'

const realpath = promisify(fsRealpath.native)
const MAX_PATH_LENGTH = 4_096
const MAX_NEW_FILE_BYTES = 2 * 1024 * 1024
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu
const ILLEGAL_SEGMENT_CHARS = /[<>:"|?*]/u

/** 新建文件或目录的结果。 */
export interface ProjectPathCreatedResult {
  readonly relativePath: string
  readonly created: true
}

/** 重命名文件或目录的结果。 */
export interface ProjectPathRenamedResult {
  readonly relativePath: string
  readonly targetRelativePath: string
  readonly renamed: true
}

/** 移入系统回收站的结果。 */
export interface ProjectPathTrashedResult {
  readonly relativePath: string
  readonly trashed: true
}

function isContainedPath(realRoot: string, candidate: string): boolean {
  const comparableRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot
  const comparableTarget = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const prefix = comparableRoot.endsWith(sep) ? comparableRoot : `${comparableRoot}${sep}`
  return comparableTarget === comparableRoot || comparableTarget.startsWith(prefix)
}

/** 校验并归一化项目内增删改目标相对路径，返回规范正斜杠路径与段列表。 */
export function parseMutationRelativePath(
  value: unknown,
  label: string,
): { readonly relativePath: string; readonly segments: readonly string[] } {
  if (typeof value !== 'string') throw new Error(`${label}必须是有效路径`)
  const trimmed = value.trim()
  if (
    trimmed === '' ||
    trimmed.length > MAX_PATH_LENGTH ||
    trimmed.includes('\0') ||
    /^[A-Za-z]:/u.test(trimmed) ||
    isAbsolute(trimmed)
  ) {
    throw new Error(`${label}无效`)
  }
  const normalized = trimmed.replaceAll('\\', '/').replace(/\/+$/u, '')
  const segments = normalized.split('/')
  if (segments.length === 0 || segments.some(segment => segment === '')) {
    throw new Error(`${label}包含空白路径段`)
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new Error(`${label}不能越过项目目录边界`)
    }
    if (segment.toLowerCase() === '.git') {
      throw new Error('不支持直接创建、重命名或删除 .git 目录内容')
    }
    if (ILLEGAL_SEGMENT_CHARS.test(segment) || WINDOWS_RESERVED_NAME.test(segment)) {
      throw new Error(`${label}包含不受支持的字符或系统保留名：${segment}`)
    }
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      throw new Error(`${label}不能以点号或空格结尾：${segment}`)
    }
  }
  return { relativePath: segments.join('/'), segments }
}

async function assertAncestorsInsideProject(
  realRoot: string,
  segments: readonly string[],
): Promise<void> {
  let cursor = realRoot
  for (const segment of segments.slice(0, -1)) {
    cursor = resolve(cursor, segment)
    const meta = await lstat(cursor).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (meta === null) break
    if (meta.isSymbolicLink() || !meta.isDirectory()) {
      throw new Error('目标路径的父级不是项目内的普通目录')
    }
    const realCursor = await realpath(cursor)
    if (!isContainedPath(realRoot, realCursor)) {
      throw new Error('目标路径超出了已授权项目目录')
    }
  }
}

async function assertExistingTargetInsideProject(
  realRoot: string,
  segments: readonly string[],
  label: string,
): Promise<string> {
  await assertAncestorsInsideProject(realRoot, segments)
  const candidate = resolve(realRoot, ...segments)
  const meta = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error(`${label}不存在`)
    throw error
  })
  if (meta.isSymbolicLink()) {
    throw new Error(`为避免越过项目边界，暂不支持操作符号链接：${segments.join('/')}`)
  }
  const realTarget = await realpath(candidate)
  if (!isContainedPath(realRoot, realTarget) || realTarget === realRoot) {
    throw new Error(`${label}超出了已授权项目目录`)
  }
  return realTarget
}

/** 在已授权项目内新建 UTF-8 文件（自动创建缺失父目录，拒绝覆盖已有条目）。 */
export async function createProjectFile(
  projectRealCwd: string,
  rawPath: unknown,
  rawContent: unknown,
): Promise<ProjectPathCreatedResult> {
  const { relativePath, segments } = parseMutationRelativePath(rawPath, '新建文件路径')
  const content = rawContent === undefined ? '' : rawContent
  if (typeof content !== 'string') throw new Error('初始文件内容必须是文本')
  const bytes = Buffer.from(content, 'utf8')
  if (bytes.byteLength > MAX_NEW_FILE_BYTES) {
    throw new Error('初始文件内容超过 2 MiB 上限')
  }
  const realRoot = await realpath(projectRealCwd)
  await assertAncestorsInsideProject(realRoot, segments)
  const targetPath = resolve(realRoot, ...segments)
  await mkdir(dirname(targetPath), { recursive: true })
  const realParent = await realpath(dirname(targetPath))
  if (!isContainedPath(realRoot, realParent)) {
    throw new Error('目标路径超出了已授权项目目录')
  }
  try {
    await writeFile(targetPath, bytes, { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`已存在同名文件或目录：${relativePath}`, { cause: error })
    }
    throw error
  }
  return { relativePath, created: true }
}

/** 在已授权项目内新建目录（自动创建缺失父目录，拒绝覆盖已有条目）。 */
export async function createProjectDirectory(
  projectRealCwd: string,
  rawPath: unknown,
): Promise<ProjectPathCreatedResult> {
  const { relativePath, segments } = parseMutationRelativePath(rawPath, '新建目录路径')
  const realRoot = await realpath(projectRealCwd)
  await assertAncestorsInsideProject(realRoot, segments)
  const targetPath = resolve(realRoot, ...segments)
  const existing = await lstat(targetPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (existing !== null) {
    throw new Error(`已存在同名文件或目录：${relativePath}`)
  }
  await mkdir(targetPath, { recursive: true })
  const realTarget = await realpath(targetPath)
  if (!isContainedPath(realRoot, realTarget)) {
    throw new Error('目标目录超出了已授权项目目录')
  }
  return { relativePath, created: true }
}

/** 在已授权项目内安全重命名或移动文件/目录，拒绝覆盖不同目标或移入自身子目录。 */
export async function renameProjectPath(
  projectRealCwd: string,
  rawSourcePath: unknown,
  rawTargetPath: unknown,
): Promise<ProjectPathRenamedResult> {
  const source = parseMutationRelativePath(rawSourcePath, '原路径')
  const target = parseMutationRelativePath(rawTargetPath, '目标路径')
  if (source.relativePath === target.relativePath) {
    throw new Error('新路径与原路径相同')
  }
  const sourceLower = source.relativePath.toLowerCase()
  const targetLower = target.relativePath.toLowerCase()
  if (targetLower.startsWith(`${sourceLower}/`)) {
    throw new Error('不能将目录移动到自身子目录内')
  }
  const realRoot = await realpath(projectRealCwd)
  const realSource = await assertExistingTargetInsideProject(
    realRoot,
    source.segments,
    '原文件或目录',
  )
  await assertAncestorsInsideProject(realRoot, target.segments)
  const destinationPath = resolve(realRoot, ...target.segments)
  const destinationMeta = await lstat(destinationPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (destinationMeta !== null) {
    // Windows / macOS 不区分大小写文件系统上允许仅改大小写的重命名；指向其他实体则拒绝覆盖。
    const realDestination = await realpath(destinationPath)
    if (realDestination.toLowerCase() !== realSource.toLowerCase()) {
      throw new Error(`目标路径已存在：${target.relativePath}`)
    }
  }
  await mkdir(dirname(destinationPath), { recursive: true })
  const realParent = await realpath(dirname(destinationPath))
  if (!isContainedPath(realRoot, realParent)) {
    throw new Error('目标路径超出了已授权项目目录')
  }
  await renameWithRetry(realSource, destinationPath)
  return {
    relativePath: source.relativePath,
    targetRelativePath: target.relativePath,
    renamed: true,
  }
}
