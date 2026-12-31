/**
 * DSH 数据导入的安全文件读取、YAML/工作区解析、附件路径提取与敏感字段剥离工具。
 * 运行在 Electron 主进程导入流程中；所有函数均不跟随符号链接且不持有持久句柄。
 */

import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { parseDocument } from 'yaml'
import { isRecord } from '../../shared/validation.ts'
import {
  MAX_LOG_BYTES,
  type CredentialEntryMap,
  type WorkspaceDocument,
  type WorkspaceRecord,
} from './contracts.ts'

const INLINE_SECRET_KEY_PATTERN =
  /^(api[-_]?key|access[-_]?token|refresh[-_]?token|password|secret|token)$/iu
const ATTACHMENT_ID_PATTERN = /^sha256:([a-f0-9]{64})$/u
const ALLOWED_CREDENTIAL_ROOT_KEYS = new Set(['version', 'refs', 'records'])
const ALLOWED_CREDENTIAL_RECORD_KINDS = new Set(['api-key', 'grant'])
const MAX_YAML_ALIASES = 100

/** 计算字节序列或 UTF-8 字符串的 SHA-256 十六进制摘要。 */
export function sha256Hex(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 统一跨平台路径比较键：Windows 路径不区分大小写，POSIX 保持原样。 */
export function normalizeImportPath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/** 判断值是否为所有元素均为字符串的数组。 */
export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

/** 顺序执行一组异步任务，避免并发解压大日志或交叉修改暂存目录。 */
export function runSequential<T>(
  items: readonly T[],
  visitor: (item: T) => Promise<void>,
): Promise<void> {
  return items.reduce<Promise<void>>(
    (chain, item) => chain.then(() => visitor(item)),
    Promise.resolve(),
  )
}

/**
 * 判断 `candidate` 是否位于 `root` 目录之内（含相等）。
 * Windows 下 `relative()` 使用反斜杠，须先统一为正斜杠再检查 `..` 前缀。
 */
export function isInsideRoot(root: string, candidate: string): boolean {
  const part = relative(root, candidate).replaceAll('\\', '/')
  return part === '' || (!part.startsWith('../') && part !== '..' && !isAbsolute(part))
}

/**
 * 在不跟随任何符号链接的前提下读取 `root` 内的单个普通文件，并校验大小上限。
 * @throws 路径越界、路径中出现符号链接或文件超过上限时抛出中文错误。
 */
export async function readSafeFile(
  root: string,
  relativePath: string,
  limit = MAX_LOG_BYTES,
): Promise<Buffer> {
  const absolute = join(root, relativePath)
  if (!isInsideRoot(root, absolute)) {
    throw new Error('导入路径超出所选目录。')
  }
  const segments = relative(root, absolute)
    .split(/[\\/]/u)
    .filter(part => part.length > 0)
  let current = root
  await runSequential(segments, async segment => {
    current = join(current, segment)
    if ((await lstat(current)).isSymbolicLink()) {
      throw new Error('导入不跟随符号链接。')
    }
  })
  const info = await lstat(absolute)
  if (!info.isFile() || info.size > limit) {
    throw new Error('导入文件不是普通文件或超过 256 MiB 限制。')
  }
  return readFile(absolute)
}

/** 读取可选文件；文件不存在（`ENOENT`）时返回 `undefined`，其他安全或 I/O 错误照常抛出。 */
export async function readOptionalFile(
  root: string,
  relativePath: string,
): Promise<Buffer | undefined> {
  try {
    return await readSafeFile(root, relativePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** 读取目录内的条目名称列表；目录不存在时返回空数组。 */
export async function listDirectoryNames(directory: string): Promise<string[]> {
  try {
    return await readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** 判断路径是否存在（使用 `lstat`，不跟随符号链接）。 */
export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * 严格递归复制 MyDSH 现有数据或配置目录到暂存区，拒绝任何符号链接与特殊文件类型。
 * @throws 来源不是实际目录、包含符号链接、出现非常规文件或收到取消信号时抛出中文错误。
 */
export async function copyStrictDirectory(
  source: string,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  const info = await lstat(source)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('MyDSH 数据目录必须是实际目录。')
  }
  await mkdir(destination, { recursive: true, mode: 0o700 })
  const dirEntries = await readdir(source, { withFileTypes: true })
  await runSequential(dirEntries, async entry => {
    signal?.throwIfAborted()
    if (entry.isSymbolicLink()) {
      throw new Error('MyDSH 数据目录含有符号链接，已停止导入。')
    }
    const sourceChild = join(source, entry.name)
    const destChild = join(destination, entry.name)
    if (entry.isDirectory()) {
      await copyStrictDirectory(sourceChild, destChild, signal)
      return
    }
    if (entry.isFile()) {
      await copyFile(sourceChild, destChild)
      return
    }
    throw new Error('MyDSH 数据目录含有不支持的文件类型。')
  })
}

/**
 * 安全解析 YAML 对象文档；错误提示固定使用中文且不附带解析器 `cause`，避免泄露凭据原文。
 * @throws YAML 语法错误、别名数量超限或根节点不是普通对象时抛出中文错误。
 */
export function parseYamlRecord(bytes: Buffer): Record<string, unknown> {
  const document = parseDocument(bytes.toString('utf8'), {
    uniqueKeys: true,
    prettyErrors: false,
  })
  if (document.errors.length > 0) {
    throw new Error('YAML 文档格式无效。')
  }
  let value: unknown
  try {
    value = document.toJS({ maxAliasCount: MAX_YAML_ALIASES }) ?? {}
  } catch {
    throw new Error('YAML 文档无法安全解析。')
  }
  if (!isRecord(value)) {
    throw new Error('YAML 文档必须使用对象结构。')
  }
  return value
}

function isValidWorkspaceEnvelope(value: unknown): value is {
  unit: { name: 'workspace'; version: 2 }
  global: {
    initialized: boolean
    workspaceIds: string[]
    archivedSessionIds?: string[]
    pendingMutation?: unknown
  }
  tables: { workspaces: Record<string, unknown> }
} {
  if (
    !isRecord(value) ||
    !isRecord(value.unit) ||
    !isRecord(value.global) ||
    !isRecord(value.tables)
  ) {
    return false
  }
  if (value.unit.name !== 'workspace' || value.unit.version !== 2) return false
  if (typeof value.global.initialized !== 'boolean') return false
  if (!isStringArray(value.global.workspaceIds)) return false
  if (
    value.global.archivedSessionIds !== undefined &&
    !isStringArray(value.global.archivedSessionIds)
  ) {
    return false
  }
  if (value.global.pendingMutation !== undefined) return false
  return isRecord(value.tables.workspaces)
}

function parseWorkspaceRecordEntry(item: unknown, owners: Set<string>): WorkspaceRecord {
  if (
    !isRecord(item) ||
    typeof item.path !== 'string' ||
    !isAbsolute(item.path) ||
    typeof item.title !== 'string' ||
    !isStringArray(item.sessionIds) ||
    typeof item.createdAt !== 'string' ||
    typeof item.updatedAt !== 'string'
  ) {
    throw new Error('项目记录不完整。')
  }
  for (const sessionId of item.sessionIds) {
    if (owners.has(sessionId)) {
      throw new Error('来源中的一个会话归属于多个项目。')
    }
    owners.add(sessionId)
  }
  return {
    path: item.path,
    title: item.title,
    sessionIds: item.sessionIds,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }
}

/**
 * 校验并解析 DSH v2 `storages/workspace.json` 文档，确保无未完成变更且会话归属唯一。
 * @throws 文档版本不受支持、记录缺失、会话多归属或索引顺序与记录表不一致时抛出中文错误。
 */
export function parseWorkspaceDocument(bytes: Buffer): WorkspaceDocument {
  const value: unknown = JSON.parse(bytes.toString('utf8'))
  if (!isValidWorkspaceEnvelope(value)) {
    throw new Error('项目存储格式不受支持，或来源尚有未完成的项目写入。')
  }
  const records: Record<string, WorkspaceRecord> = Object.create(null) as Record<
    string,
    WorkspaceRecord
  >
  const owners = new Set<string>()
  for (const [id, entry] of Object.entries(value.tables.workspaces)) {
    records[id] = parseWorkspaceRecordEntry(entry, owners)
  }
  const workspaceIds = value.global.workspaceIds
  const hasConsistentIds =
    new Set(workspaceIds).size === workspaceIds.length &&
    workspaceIds.every(id => records[id] !== undefined) &&
    Object.keys(records).every(id => workspaceIds.includes(id))
  if (!hasConsistentIds) {
    throw new Error('项目顺序与项目记录不一致。')
  }
  return {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: value.global.initialized,
      workspaceIds,
      archivedSessionIds: value.global.archivedSessionIds ?? [],
    },
    tables: { workspaces: records },
  }
}

/**
 * 将来源项目注册表合并进目标项目注册表，按规范化路径复用既有项目并去重会话归属与归档集合。
 */
export function mergeWorkspaceDocuments(
  target: WorkspaceDocument | undefined,
  source: WorkspaceDocument | undefined,
  importedSessionIds: ReadonlySet<string>,
): { document?: WorkspaceDocument; mapping: Record<string, string> } {
  if (source === undefined) {
    if (target !== undefined) {
      target.global.initialized = false
      return { document: target, mapping: {} }
    }
    return { mapping: {} }
  }
  const output: WorkspaceDocument = target ?? {
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [], archivedSessionIds: [] },
    tables: { workspaces: Object.create(null) as Record<string, WorkspaceRecord> },
  }
  const mapping: Record<string, string> = Object.create(null) as Record<string, string>
  if (!source.global.initialized) output.global.initialized = false
  const owned = new Set(Object.values(output.tables.workspaces).flatMap(item => item.sessionIds))

  for (const sourceId of source.global.workspaceIds) {
    const incoming = source.tables.workspaces[sourceId]!
    const existing = Object.entries(output.tables.workspaces).find(
      ([, item]) => normalizeImportPath(item.path) === normalizeImportPath(incoming.path),
    )
    const fallbackId = output.tables.workspaces[sourceId] ? randomUUID() : sourceId
    const destinationId = existing?.[0] ?? fallbackId
    mapping[sourceId] = destinationId

    const appended = incoming.sessionIds.filter(
      sessionId => importedSessionIds.has(sessionId) && !owned.has(sessionId),
    )
    for (const sessionId of appended) owned.add(sessionId)
    if (existing !== undefined) {
      existing[1].sessionIds.push(...appended)
    } else {
      output.tables.workspaces[destinationId] = { ...incoming, sessionIds: appended }
      output.global.workspaceIds.push(destinationId)
    }
  }

  output.global.archivedSessionIds = [
    ...new Set([
      ...output.global.archivedSessionIds,
      ...source.global.archivedSessionIds.filter(id => importedSessionIds.has(id)),
    ]),
  ]
  return { document: output, mapping }
}

function isSafeAttachmentFileName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name !== '.' &&
    name !== '..' &&
    !/[/\\]/u.test(name) &&
    !name.includes('\0')
  )
}

/**
 * 递归遍历会话事件载荷，提取所有符合 `sha256:<64hex>` 规则的媒体与文件附件相对路径。
 */
export function collectAttachmentPaths(value: unknown, paths: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectAttachmentPaths(item, paths)
    return
  }
  if (!isRecord(value)) return
  if (typeof value.attachmentId === 'string') {
    const match = ATTACHMENT_ID_PATTERN.exec(value.attachmentId)
    const digest = match?.[1]
    if (digest !== undefined) {
      const shard = digest.slice(0, 2)
      if (typeof value.mediaType === 'string') {
        paths.add(`attachments/v1/objects/${shard}/${digest}`)
      } else if (isSafeAttachmentFileName(value.name)) {
        paths.add(`attachments/v1/files/${shard}/${digest}/${value.name}`)
        paths.add(`attachments/v1/file-objects/${shard}/${digest}`)
      }
    }
  }
  for (const child of Object.values(value)) collectAttachmentPaths(child, paths)
}

/**
 * 深度剥离设置对象中的内联敏感字段（API Key、Token、密码等），保证不会复制到配置文件。
 */
export function stripInlineSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripInlineSecrets)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !INLINE_SECRET_KEY_PATTERN.test(key))
      .map(([key, item]) => [key, stripInlineSecrets(item)]),
  )
}

/**
 * 解析来源 `.credentials.yaml` 文档为规范化前缀条目（`ref:<name>` 与 `record:<name>`）。
 * @throws 文档版本或条目格式不受支持时抛出固定中文错误（不回显凭据原文）。
 */
export function parseCredentialEntries(bytes: Buffer): CredentialEntryMap {
  const data = parseYamlRecord(bytes)
  if (Object.keys(data).length === 0) return new Map()
  const hasUnknownKey = Object.keys(data).some(key => !ALLOWED_CREDENTIAL_ROOT_KEYS.has(key))
  if (data.version !== 1 || hasUnknownKey) {
    throw new Error('凭据文档版本不受支持。')
  }
  const result: CredentialEntryMap = new Map()
  for (const section of ['refs', 'records'] as const) {
    const bucket = data[section]
    if (bucket === undefined) continue
    if (!isRecord(bucket)) throw new Error('凭据文档结构无效。')
    for (const [name, value] of Object.entries(bucket)) {
      const isValidRef = section === 'refs' && typeof value === 'string' && value.length > 0
      const isValidRecord =
        section === 'records' &&
        isRecord(value) &&
        ALLOWED_CREDENTIAL_RECORD_KINDS.has(String(value.kind))
      if (!name || (!isValidRef && !isValidRecord)) {
        throw new Error('凭据记录格式不受支持。')
      }
      const prefix = section === 'refs' ? 'ref' : 'record'
      result.set(`${prefix}:${name}`, value as string | Record<string, unknown>)
    }
  }
  return result
}
