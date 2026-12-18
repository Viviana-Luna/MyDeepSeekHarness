/**
 * 多路径受管项目注册表的纯路径规范化、名称去重裁剪与 JSON 文档解析辅助模块：运行在内置 Runtime。
 */
import { randomBytes } from 'node:crypto'
import { realpath as fsRealpath, realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  MAX_PROJECT_NAME_LENGTH,
  MAX_PROJECT_PATHS,
  normalizeManagedProjectName,
  type DesktopManagedProject,
} from '../../shared/projects.ts'
import { isRecord } from '../../shared/validation.ts'

const realpath = promisify(fsRealpath.native)

/** 将路径归一为跨平台比较键（macOS 与 Windows 大小写不敏感）。 */
export function comparePathKey(target: string): string {
  const normalized = resolve(target).replace(/[\\/]+$/u, '') || resolve(target)
  return process.platform === 'win32' || process.platform === 'darwin'
    ? normalized.toLowerCase()
    : normalized
}

/** 若目录存在则返回其真实路径比较键，否则退回原始路径比较键。 */
export async function resolveCanonicalKeyIfPresent(rawPath: string): Promise<string> {
  try {
    return comparePathKey(await realpath(rawPath))
  } catch {
    return comparePathKey(rawPath)
  }
}

/** 同步将路径规范为真实路径比较键；目录不存在或无法访问时回退原始路径键。 */
export function resolveCanonicalKeySync(rawPath: string): string {
  try {
    return comparePathKey(realpathSync.native(rawPath))
  } catch {
    return comparePathKey(rawPath)
  }
}

/** 校验绝对路径存在且为文件夹，并返回规范真实路径。 */
export async function canonicalizeExistingDirectory(rawPath: string): Promise<string> {
  if (!isAbsolute(rawPath)) throw new Error(`项目路径必须是绝对路径：${rawPath}`)
  let canonical: string
  try {
    canonical = await realpath(rawPath)
  } catch {
    throw new Error(`项目路径不存在或无法访问：${rawPath}`)
  }
  const info = await stat(canonical)
  if (!info.isDirectory()) throw new Error(`项目路径不是文件夹：${rawPath}`)
  return canonical
}

/** 从目录路径提取默认项目展示名。 */
export function defaultProjectNameFromPath(path: string): string {
  return basename(path) || path
}

function parseSessionIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const candidate of raw) {
    if (typeof candidate !== 'string') continue
    const trimmed = candidate.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function parseStoredProject(
  entry: unknown,
): { readonly project: DesktopManagedProject; readonly legacySessionMigration: boolean } | null {
  if (!isRecord(entry)) return null
  if (
    typeof entry.id !== 'string' ||
    !entry.id.trim() ||
    typeof entry.name !== 'string' ||
    !entry.name.trim() ||
    !Array.isArray(entry.paths)
  ) {
    return null
  }
  const seen = new Set<string>()
  const paths: string[] = []
  for (const candidate of entry.paths) {
    if (typeof candidate !== 'string' || !candidate.trim() || !isAbsolute(candidate.trim()))
      continue
    const trimmed = candidate.trim()
    const key = comparePathKey(trimmed)
    if (seen.has(key)) continue
    seen.add(key)
    paths.push(trimmed)
    if (paths.length >= MAX_PROJECT_PATHS) break
  }
  if (paths.length === 0) return null
  const now = new Date().toISOString()
  const hasExplicitSessionIds = Array.isArray(entry.sessionIds)
  return {
    project: {
      id: entry.id.trim(),
      name: entry.name.trim(),
      paths,
      sessionIds: hasExplicitSessionIds ? parseSessionIdList(entry.sessionIds) : [],
      createdAt: typeof entry.createdAt === 'string' && entry.createdAt ? entry.createdAt : now,
      updatedAt: typeof entry.updatedAt === 'string' && entry.updatedAt ? entry.updatedAt : now,
    },
    legacySessionMigration: !hasExplicitSessionIds,
  }
}

/** 解析 `projects.json` 原文并附带文档损坏与旧版会话归属迁移标记。 */
export function parseStoredProjectsDocumentDetailed(raw: string): {
  readonly projects: DesktopManagedProject[]
  readonly corrupt: boolean
  readonly legacySessionMigrationIds: string[]
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { projects: [], corrupt: true, legacySessionMigrationIds: [] }
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.projects)) {
    return { projects: [], corrupt: true, legacySessionMigrationIds: [] }
  }
  const seenIds = new Set<string>()
  const result: DesktopManagedProject[] = []
  const legacySessionMigrationIds: string[] = []
  for (const item of parsed.projects) {
    const valid = parseStoredProject(item)
    if (valid === null || seenIds.has(valid.project.id)) continue
    seenIds.add(valid.project.id)
    result.push(valid.project)
    if (valid.legacySessionMigration) legacySessionMigrationIds.push(valid.project.id)
  }
  return { projects: result, corrupt: false, legacySessionMigrationIds }
}

/** 解析 `projects.json` 原文并过滤畸形或重复项。 */
export function parseStoredProjectsDocument(raw: string): DesktopManagedProject[] {
  return parseStoredProjectsDocumentDetailed(raw).projects
}

/** 返回受管项目对象的浅拷贝，隔离调用方对路径与会话数组的外部修改。 */
export function cloneManagedProject(project: DesktopManagedProject): DesktopManagedProject {
  return { ...project, paths: [...project.paths], sessionIds: [...project.sessionIds] }
}

/** 递归归集隶属于指定主会话集合的全部 subagent 子代理会话 ID。 */
export function collectOwnedSubagentIds(
  ownedSessionIds: ReadonlySet<string>,
  storedHeaders: readonly {
    readonly id: string
    readonly origin?: string | undefined
    readonly parentSession?: string | undefined
  }[],
): string[] {
  const expanded = new Set<string>(ownedSessionIds)
  const subagents: string[] = []
  let added = true
  while (added) {
    added = false
    for (const header of storedHeaders) {
      if (header.origin !== 'subagent' || expanded.has(header.id)) continue
      if (header.parentSession !== undefined && expanded.has(header.parentSession)) {
        expanded.add(header.id)
        subagents.push(header.id)
        added = true
      }
    }
  }
  return subagents
}

/** 将新创建或分叉的会话插入项目会话顺序列表（分叉会话紧贴父会话，新会话置顶）。 */
export function insertProjectSessionId(
  sessionIds: readonly string[],
  sessionId: string,
  sourceSessionId?: string,
): string[] {
  if (sessionIds.includes(sessionId)) return [...sessionIds]
  if (sourceSessionId !== undefined) {
    const index = sessionIds.indexOf(sourceSessionId)
    if (index >= 0) {
      return [...sessionIds.slice(0, index), sessionId, ...sessionIds.slice(index)]
    }
  }
  return [sessionId, ...sessionIds]
}

/** 按指定锚点调整项目内部会话列表顺序，`beforeSessionId === null` 时移至末尾。 */
export function reorderProjectSessionIds(
  sessionIds: readonly string[],
  sessionId: string,
  beforeSessionId: string | null,
): string[] {
  if (!sessionIds.includes(sessionId)) throw new Error('目标会话不属于该项目')
  if (beforeSessionId !== null && !sessionIds.includes(beforeSessionId)) {
    throw new Error('排序锚点会话不属于该项目')
  }
  if (beforeSessionId === sessionId) return [...sessionIds]
  const remaining = sessionIds.filter(id => id !== sessionId)
  const insertAt = beforeSessionId === null ? remaining.length : remaining.indexOf(beforeSessionId)
  return [...remaining.slice(0, insertAt), sessionId, ...remaining.slice(insertAt)]
}

function clampProjectName(raw: string, suffix: string = ''): string {
  const normalized = normalizeManagedProjectName(raw) || '未命名项目'
  const budget = Math.max(1, MAX_PROJECT_NAME_LENGTH - suffix.length)
  const prefix = normalized.slice(0, budget).trimEnd() || normalized.slice(0, budget)
  return `${prefix}${suffix}`
}

/** 生成不与已有受管项目重名且长度不超上限的项目名。 */
export function allocateUniqueName(
  preferred: string,
  projects: readonly DesktopManagedProject[],
  excludeProjectId?: string,
): string {
  const taken = new Set(
    projects
      .filter(project => project.id !== excludeProjectId)
      .map(project => project.name.trim().toLowerCase()),
  )
  const base = clampProjectName(preferred)
  if (!taken.has(base.toLowerCase())) return base
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = clampProjectName(preferred, ` (${String(suffix)})`)
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return clampProjectName(preferred, ` (${randomBytes(2).toString('hex')})`)
}

/** 为底层 DSH Workspace 分配唯一且不超长度上限的标题。 */
export function allocateWorkspaceTitle(
  projectName: string,
  path: string,
  isPrimary: boolean,
  workspaces: readonly { readonly title: string }[],
): string {
  const taken = new Set(workspaces.map(item => item.title.trim().toLowerCase()))
  const rawBase = isPrimary ? projectName : `${projectName} · ${defaultProjectNameFromPath(path)}`
  const base = clampProjectName(rawBase)
  if (!taken.has(base.toLowerCase())) return base
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = clampProjectName(rawBase, ` (${String(suffix)})`)
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return clampProjectName(rawBase, ` (${randomBytes(2).toString('hex')})`)
}

/** 检查指定名称是否已被其他受管项目占用（忽略大小写）。 */
export function isSameNameTaken(
  name: string,
  projects: readonly DesktopManagedProject[],
  excludeProjectId?: string,
): boolean {
  const lowered = name.toLowerCase()
  return projects.some(
    project => project.id !== excludeProjectId && project.name.trim().toLowerCase() === lowered,
  )
}
