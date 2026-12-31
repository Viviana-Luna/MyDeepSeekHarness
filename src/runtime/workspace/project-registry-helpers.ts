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
  const trimmedName = typeof entry.name === 'string' ? entry.name.trim() : ''
  if (
    typeof entry.id !== 'string' ||
    !entry.id.trim() ||
    !trimmedName ||
    trimmedName.length > MAX_PROJECT_NAME_LENGTH ||
    !Array.isArray(entry.paths)
  ) {
    return null
  }
  const seen = new Set<string>()
  const paths: string[] = []
  for (const candidate of entry.paths) {
    if (typeof candidate !== 'string') continue
    const trimmed = candidate.trim()
    if (!trimmed || trimmed.length > 4_096 || trimmed.includes('\0') || !isAbsolute(trimmed)) {
      continue
    }
    const key = comparePathKey(trimmed)
    if (seen.has(key)) continue
    seen.add(key)
    paths.push(trimmed)
    if (paths.length >= MAX_PROJECT_PATHS) break
  }
  if (entry.paths.length > 0 && paths.length === 0) return null
  const now = new Date().toISOString()
  const hasExplicitSessionIds = Array.isArray(entry.sessionIds)
  return {
    project: {
      id: entry.id.trim(),
      name: trimmedName,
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

/**
 * 按指定项目 ID 顺序重排受管项目列表；忽略不存在或重复的 ID，
 * 并把未在参数中列出的既有项目（如并发新建项）按原相对顺序追加在末尾。
 */
export function applyManagedProjectOrder(
  projects: readonly DesktopManagedProject[],
  orderedIds: readonly string[],
): { readonly projects: DesktopManagedProject[]; readonly changed: boolean } {
  const byId = new Map(projects.map(project => [project.id, project]))
  const seen = new Set<string>()
  const next: DesktopManagedProject[] = []
  for (const id of orderedIds) {
    const matched = byId.get(id)
    if (matched === undefined || seen.has(id)) continue
    seen.add(id)
    next.push(matched)
  }
  for (const project of projects) {
    if (!seen.has(project.id)) next.push(project)
  }
  const changed =
    next.length !== projects.length || next.some((item, index) => item.id !== projects[index]?.id)
  return { projects: next, changed }
}

/** 按锚点项目 ID 将单个受管项目移到指定位置（`beforeProjectId === null` 时移至末尾）。 */
export function moveManagedProjectBefore(
  projects: readonly DesktopManagedProject[],
  projectId: string,
  beforeProjectId: string | null,
): { readonly projects: DesktopManagedProject[]; readonly changed: boolean } {
  const moving = projects.find(project => project.id === projectId)
  if (moving === undefined) throw new Error('目标项目不存在')
  if (beforeProjectId !== null && !projects.some(item => item.id === beforeProjectId)) {
    throw new Error('排序锚点项目不存在')
  }
  if (beforeProjectId === projectId) return { projects: [...projects], changed: false }
  const remaining = projects.filter(project => project.id !== projectId)
  const insertAt =
    beforeProjectId === null
      ? remaining.length
      : remaining.findIndex(project => project.id === beforeProjectId)
  const next = [...remaining.slice(0, insertAt), moving, ...remaining.slice(insertAt)]
  const changed = next.some((item, index) => item.id !== projects[index]?.id)
  return { projects: next, changed }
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

function projectMatchesCanonicalKey(project: DesktopManagedProject, targetKey: string): boolean {
  return project.paths.some(
    path => comparePathKey(path) === targetKey || resolveCanonicalKeySync(path) === targetKey,
  )
}

function collectDistinctSiblings(
  projects: readonly DesktopManagedProject[],
  targetKey: string,
): string[] {
  const seen = new Set<string>([targetKey])
  const siblings: string[] = []
  for (const project of projects) {
    for (const path of project.paths) {
      const rawKey = comparePathKey(path)
      const canonicalKey = resolveCanonicalKeySync(path)
      if (seen.has(rawKey) || seen.has(canonicalKey)) continue
      seen.add(rawKey)
      seen.add(canonicalKey)
      siblings.push(path)
    }
  }
  return siblings
}

/** 会话运行时解析出的所属逻辑工作区挂载目录视图（支持 0 路径隔离态与多路径动态挂载）。 */
export interface WorkspaceMountContext {
  readonly projectId: string
  readonly projectName: string
  readonly primaryPath: string | null
  readonly mountedPaths: readonly string[]
  readonly unmounted: boolean
}

/**
 * 按会话归属优先、目录路径兜底解析工作区挂载上下文：
 * - 若会话明确归属某个 0 路径受管工作区，返回 `unmounted: true`（无本地路径写入权限）；
 * - 若归属多路径受管工作区，返回当前全部挂载目录（首项为主路径）；
 * - 若不属于任何受管工作区（如内置 Work 空间），返回 `null` 沿用默认策略。
 */
export function resolveWorkspaceMountContextFromProjects(
  projects: readonly DesktopManagedProject[],
  cwd: string,
  sessionId?: string,
): WorkspaceMountContext | null {
  if (projects.length === 0) return null
  if (sessionId !== undefined && sessionId !== '') {
    const exactOwner = projects.find(project => project.sessionIds.includes(sessionId))
    if (exactOwner !== undefined) {
      return {
        projectId: exactOwner.id,
        projectName: exactOwner.name,
        primaryPath: exactOwner.paths[0] ?? null,
        mountedPaths: [...exactOwner.paths],
        unmounted: exactOwner.paths.length === 0,
      }
    }
  }
  if (!cwd) return null
  const targetKey = resolveCanonicalKeySync(cwd)
  const matched = projects.filter(project => projectMatchesCanonicalKey(project, targetKey))
  // 多个项目共享同一目录且无法按 sessionId 唯一归属时 fail-closed，避免跨项目泄漏兄弟目录写权限。
  if (matched.length !== 1) return null
  const primary = matched[0]!
  return {
    projectId: primary.id,
    projectName: primary.name,
    primaryPath: cwd,
    mountedPaths: [cwd, ...collectDistinctSiblings([primary], targetKey)],
    unmounted: false,
  }
}

/** 按目录与可选会话标识从项目快照解析同项目兄弟路径，共享目录时优先按会话归属隔离。 */
export function resolveSiblingPathsFromProjects(
  projects: readonly DesktopManagedProject[],
  cwd: string,
  sessionId?: string,
): readonly string[] {
  if (!cwd || projects.length === 0) return []
  const targetKey = resolveCanonicalKeySync(cwd)
  if (sessionId !== undefined && sessionId !== '') {
    const exactOwner = projects.find(project => project.sessionIds.includes(sessionId))
    if (exactOwner !== undefined) {
      if (exactOwner.paths.length === 0) return []
      return collectDistinctSiblings([exactOwner], targetKey)
    }
  }
  const matched = projects.filter(project => projectMatchesCanonicalKey(project, targetKey))
  // 多个项目共享同一目录且缺少有效会话归属时拒绝合并放行其他项目的兄弟目录。
  if (matched.length !== 1) return []
  return collectDistinctSiblings(matched, targetKey)
}

/** 将会话归属到指定项目并从其他项目的 `sessionIds` 解绑，返回更新后的项目快照。 */
export function bindSessionToProject(input: {
  readonly projects: readonly DesktopManagedProject[]
  readonly targetProjectId: string
  readonly sessionId: string
  readonly sourceSessionId?: string | undefined
}): DesktopManagedProject[] {
  const { projects, targetProjectId, sessionId, sourceSessionId } = input
  if (!projects.some(project => project.id === targetProjectId)) {
    return projects.map(cloneManagedProject)
  }
  const now = new Date().toISOString()
  const next: DesktopManagedProject[] = []
  for (const project of projects) {
    if (project.id === targetProjectId) {
      next.push({
        ...project,
        sessionIds: insertProjectSessionId(project.sessionIds, sessionId, sourceSessionId),
        updatedAt: now,
      })
      continue
    }
    if (!project.sessionIds.includes(sessionId)) {
      next.push(project)
      continue
    }
    next.push({
      ...project,
      sessionIds: project.sessionIds.filter(id => id !== sessionId),
      updatedAt: now,
    })
  }
  return next
}
