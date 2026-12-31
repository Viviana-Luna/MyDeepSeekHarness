/**
 * 项目文件工作区前端契约与 IPC 响应校验模块：运行在 renderer。
 * 定义目录列表、文本/图片文件、文件索引、全文搜索、代码大纲及只读运行配置的数据结构，
 * 并将来自主进程/后台服务的未知载荷在边界收窄为受信任类型；无运行时状态或外部资源。
 */
import type { DesktopFileWorkspaceState } from '../../../../shared/file-workspace-state.ts'
import {
  DESKTOP_IMAGE_ATTACHMENT_MEDIA_TYPES,
  type DesktopImageAttachmentMediaType,
} from '../../../../shared/image-attachments.ts'
import { isRecord } from '../../../../shared/validation.ts'

/** 单个项目目录条目（目录、普通文件或符号链接）。 */
export interface DirectoryEntry {
  name: string
  relativePath: string
  kind: 'directory' | 'file' | 'symlink'
  size?: number
  gitIgnored?: boolean
}

/** 单个目录的列举结果及是否因条目过多而截断。 */
export interface DirectoryListing {
  relativePath: string
  entries: DirectoryEntry[]
  truncated: boolean
}

/** 文件工作区顶栏中打开的单个文件标签。 */
export interface FileWorkspaceTab {
  relativePath: string
  pinned: boolean
}

interface ProjectFileBase {
  relativePath: string
  byteLength: number
}

/** 可在代码编辑器或 Markdown 预览中打开的文本文件快照。 */
export interface ProjectTextFile extends ProjectFileBase {
  kind: 'text'
  content: string
  revision: string
  lineCount: number
  language: string
}

/** 以 base64 负载展示的项目图片文件快照。 */
export interface ProjectImageFile extends ProjectFileBase {
  kind: 'image'
  mediaType: DesktopImageAttachmentMediaType
  base64: string
}

/** 项目文件查看器支持打开的文件联合类型。 */
export type ProjectFile = ProjectTextFile | ProjectImageFile

/** 写回文本文件的结果：保存成功或检测到磁盘版本冲突。 */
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

/** 项目文件索引所处的生命周期阶段。 */
export type FileIndexPhase = 'idle' | 'building' | 'ready' | 'partial' | 'error'

/** 项目文件索引的当前状态摘要。 */
export interface FileIndexStatus {
  phase: FileIndexPhase
  fileCount: number
  message?: string
}

/** 快速打开文件索引查询的单条命中结果。 */
export interface FileIndexMatch {
  relativePath: string
  name: string
  directory: string
}

/** 快速打开文件索引的分页查询结果。 */
export interface FileIndexQueryResult {
  items: FileIndexMatch[]
  hasMore: boolean
}

/** 项目内容全文搜索的单条行内命中结果。 */
export interface ContentSearchMatch {
  relativePath: string
  line: number
  column: number
  preview: string
}

/** 项目内容全文搜索的结果集合。 */
export interface ContentSearchResult {
  items: readonly ContentSearchMatch[]
  hasMore: boolean
}

/** 文件结构大纲条目的语法语义类别。 */
export type OutlineItemKind = 'class' | 'interface' | 'function' | 'method' | 'type' | 'heading'

/** 编辑器大纲面板与符号跳转共用的单条大纲定义。 */
export interface OutlineItem {
  id: string
  label: string
  kind: OutlineItemKind
  line: number
  depth: number
}

/** 从项目配置投影出的单条只读运行配置。 */
export interface RunConfiguration {
  id: string
  name: string
  script: string
  command: string
}

/** 从 `package.json` 生成的只读运行配置投影视图。 */
export interface RunConfigurationProjection {
  available: boolean
  source: 'package.json'
  packageName: string | null
  configurations: RunConfiguration[]
  message?: string
}

const SHA256_REVISION_PATTERN = /^sha256:[a-f0-9]{64}$/u
const DIRECTORY_ENTRY_KINDS: ReadonlySet<string> = new Set(['directory', 'file', 'symlink'])
const FILE_INDEX_PHASES: ReadonlySet<string> = new Set([
  'idle',
  'building',
  'ready',
  'partial',
  'error',
])
const MAX_QUICK_OPEN_ITEMS = 100

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isValidRevision(value: unknown): value is string {
  return typeof value === 'string' && SHA256_REVISION_PATTERN.test(value)
}

function parseDirectoryEntry(entry: unknown): DirectoryEntry | null {
  if (!isRecord(entry)) return null
  if (typeof entry.name !== 'string' || typeof entry.relativePath !== 'string') return null
  const kind = String(entry.kind)
  if (!DIRECTORY_ENTRY_KINDS.has(kind)) return null
  const parsedSize = entry.size === null ? Number.NaN : Number(entry.size)
  return {
    name: entry.name,
    relativePath: entry.relativePath,
    kind: kind as DirectoryEntry['kind'],
    ...(Number.isFinite(parsedSize) ? { size: parsedSize } : {}),
    ...(entry.gitIgnored === true ? { gitIgnored: true } : {}),
  }
}

function parseContentSearchItem(item: unknown): ContentSearchMatch {
  if (
    !isRecord(item) ||
    typeof item.relativePath !== 'string' ||
    !Number.isSafeInteger(item.line) ||
    Number(item.line) <= 0 ||
    !Number.isSafeInteger(item.column) ||
    Number(item.column) <= 0 ||
    typeof item.preview !== 'string'
  ) {
    throw new Error('项目服务返回了无效的内容搜索匹配')
  }
  return {
    relativePath: item.relativePath,
    line: Number(item.line),
    column: Number(item.column),
    preview: item.preview,
  }
}

function unavailableRunConfig(message: string): RunConfigurationProjection {
  return {
    available: false,
    source: 'package.json',
    packageName: null,
    configurations: [],
    message,
  }
}

/**
 * 校验持久化的文件工作区状态快照；`null` 表示尚无已保存状态。
 * @throws 字段类型或结构不符合 `DesktopFileWorkspaceState` 契约时抛出。
 */
export function parseFileWorkspaceState(value: unknown): DesktopFileWorkspaceState | null {
  if (value === null) return null
  const invalid =
    !isRecord(value) ||
    typeof value.projectId !== 'string' ||
    !isStringArray(value.pinnedFiles) ||
    (value.previewFile !== undefined && typeof value.previewFile !== 'string') ||
    (value.activeFile !== undefined && typeof value.activeFile !== 'string') ||
    (value.activeLine !== undefined && !Number.isSafeInteger(value.activeLine)) ||
    !isStringArray(value.expandedDirectories) ||
    !isStringArray(value.recentFiles) ||
    !Number.isFinite(value.treeScrollLeft) ||
    !Number.isFinite(value.treeScrollTop)
  if (invalid) throw new Error('文件工作区返回了无效状态')
  return value as unknown as DesktopFileWorkspaceState
}

/**
 * 校验并过滤项目服务返回的目录列举结果，保留有效的 `gitIgnored` 与文件大小字段。
 * @throws 顶层结构或 `entries` 不是数组时抛出。
 */
export function parseDirectoryListing(value: unknown): DirectoryListing {
  if (!isRecord(value) || !Array.isArray(value.entries)) {
    throw new Error('项目服务返回了无效的目录列表')
  }
  const entries: DirectoryEntry[] = []
  for (const rawEntry of value.entries) {
    const parsed = parseDirectoryEntry(rawEntry)
    if (parsed !== null) entries.push(parsed)
  }
  return {
    relativePath: typeof value.relativePath === 'string' ? value.relativePath : '',
    entries,
    truncated: value.truncated === true,
  }
}

/**
 * 校验项目服务返回的文件快照（文本或图片）。
 * @throws 文件类型、媒体类型或文本 SHA-256 修订号不合法时抛出。
 */
export function parseProjectFile(value: unknown): ProjectFile {
  if (!isRecord(value) || typeof value.relativePath !== 'string') {
    throw new Error('项目服务返回了无效的文件内容')
  }
  if (value.kind === 'image') {
    const mediaType = value.mediaType
    if (
      typeof value.base64 !== 'string' ||
      typeof mediaType !== 'string' ||
      !DESKTOP_IMAGE_ATTACHMENT_MEDIA_TYPES.includes(mediaType as DesktopImageAttachmentMediaType)
    ) {
      throw new Error('项目服务返回了无效的图片内容')
    }
    return {
      kind: 'image',
      relativePath: value.relativePath,
      mediaType: mediaType as DesktopImageAttachmentMediaType,
      base64: value.base64,
      byteLength: Number(value.byteLength) || 0,
    }
  }
  if (
    value.kind !== 'text' ||
    typeof value.content !== 'string' ||
    !isValidRevision(value.revision)
  ) {
    throw new Error('项目服务返回了无效的文本内容')
  }
  return {
    kind: 'text',
    relativePath: value.relativePath,
    content: value.content,
    revision: value.revision,
    byteLength: Number(value.byteLength) || 0,
    lineCount: Number(value.lineCount) || 0,
    language: typeof value.language === 'string' ? value.language : 'text',
  }
}

/**
 * 校验文件写回结果，区分成功保存的新文本快照与磁盘修订冲突详情。
 * @throws 状态标记或冲突载荷不合法时抛出。
 */
export function parseProjectFileWriteResult(value: unknown): ProjectFileWriteResult {
  if (!isRecord(value)) throw new Error('项目服务返回了无效的文件保存结果')
  if (value.status === 'saved') {
    const file = parseProjectFile(value.file)
    if (file.kind !== 'text') throw new Error('项目服务返回了无效的文本保存结果')
    return { status: 'saved', file }
  }
  const isConflict =
    value.status === 'conflict' &&
    typeof value.relativePath === 'string' &&
    isValidRevision(value.currentRevision) &&
    Number.isSafeInteger(value.currentByteLength) &&
    Number(value.currentByteLength) >= 0
  if (!isConflict) throw new Error('项目服务返回了无效的文件保存结果')
  return {
    status: 'conflict',
    relativePath: value.relativePath as string,
    currentRevision: value.currentRevision as string,
    currentByteLength: Number(value.currentByteLength),
  }
}

/**
 * 校验项目文件索引的阶段、已索引数量及可选提示消息。
 * @throws 索引阶段不在受支持集合中时抛出。
 */
export function parseFileIndexStatus(value: unknown): FileIndexStatus {
  if (!isRecord(value) || typeof value.phase !== 'string' || !FILE_INDEX_PHASES.has(value.phase)) {
    throw new Error('项目服务返回了无效的文件索引状态')
  }
  const count = Number(value.fileCount)
  return {
    phase: value.phase as FileIndexPhase,
    fileCount: Number.isSafeInteger(count) && count >= 0 ? count : 0,
    ...(typeof value.message === 'string' ? { message: value.message } : {}),
  }
}

/**
 * 校验快速打开文件索引的查询结果，最多保留前 100 项有效匹配。
 * @throws 顶层结构或 `items` 非数组时抛出。
 */
export function parseFileIndexQueryResult(value: unknown): FileIndexQueryResult {
  if (!isRecord(value) || !Array.isArray(value.items)) {
    throw new Error('项目服务返回了无效的文件搜索结果')
  }
  const items: FileIndexMatch[] = []
  for (const raw of value.items.slice(0, MAX_QUICK_OPEN_ITEMS)) {
    if (
      isRecord(raw) &&
      typeof raw.relativePath === 'string' &&
      typeof raw.name === 'string' &&
      typeof raw.directory === 'string'
    ) {
      items.push({
        relativePath: raw.relativePath,
        name: raw.name,
        directory: raw.directory,
      })
    }
  }
  return { items, hasMore: value.hasMore === true }
}

/**
 * 校验项目全文内容搜索结果及每条行内匹配项。
 * @throws 顶层结构或任意匹配项行列号无效时抛出。
 */
export function parseContentSearchResult(value: unknown): ContentSearchResult {
  if (!isRecord(value) || !Array.isArray(value.items) || typeof value.hasMore !== 'boolean') {
    throw new Error('项目服务返回了无效的内容搜索结果')
  }
  return {
    items: value.items.map(parseContentSearchItem),
    hasMore: value.hasMore,
  }
}

/**
 * 从读取到的 `package.json` 文件内容投影只读 npm 运行配置。
 * 解析失败或未声明 `scripts` 时安全降级为不可用状态，不抛出异常。
 */
export function parsePackageRunConfigurations(file: ProjectFile): RunConfigurationProjection {
  if (file.kind !== 'text') return unavailableRunConfig('package.json 不是可读取的文本文件。')
  let manifest: unknown
  try {
    manifest = JSON.parse(file.content)
  } catch {
    return unavailableRunConfig('package.json 不是有效的 JSON，无法读取运行配置。')
  }
  if (!isRecord(manifest)) {
    return unavailableRunConfig('package.json 的顶层结构无效，无法读取运行配置。')
  }
  const scripts = isRecord(manifest.scripts) ? manifest.scripts : {}
  const configurations: RunConfiguration[] = []
  for (const [name, script] of Object.entries(scripts)) {
    if (typeof script !== 'string') continue
    configurations.push({
      id: `npm:${name}`,
      name,
      script,
      command: `npm run ${name}`,
    })
  }
  return {
    available: configurations.length > 0,
    source: 'package.json',
    packageName: typeof manifest.name === 'string' ? manifest.name : null,
    configurations,
    ...(configurations.length === 0 ? { message: 'package.json 没有定义 scripts。' } : {}),
  }
}
