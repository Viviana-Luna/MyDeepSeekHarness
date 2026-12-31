/**
 * ACP 引擎配置与本地会话索引持久化：管理内置 Antigravity 预设与用户自定义 ACP CLI 配置。
 * 运行在后台 Runtime；引擎配置存放于受保护的 `~/.mydsh/config/acp-profiles.json`（POSIX 0600），
 * 本地会话索引与目录缓存位于 `~/.mydsh/data/acp/`，不包含任何外部凭据。
 */
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { renameWithRetry } from './file-rename.ts'
import { normalizeComparableAcpPath } from './update-normalizer.ts'

/** 根据运行时宿主上下文解析 ACP 私有数据目录与受保护引擎配置文件路径。 */
export function resolveAcpStoragePaths(ctx: {
  readonly dshHomePath?: (...parts: string[]) => string
  readonly mydshConfigPath?: (...parts: string[]) => string
}): {
  readonly dataRoot: string
  readonly profilesFile: string
  readonly legacyProfilesFile: string
} {
  const dataRoot =
    typeof ctx.dshHomePath === 'function'
      ? ctx.dshHomePath('acp')
      : join(homedir(), '.mydsh/data/acp')
  let profilesFile = join(homedir(), '.mydsh/config/acp-profiles.json')
  if (typeof ctx.mydshConfigPath === 'function') {
    profilesFile = ctx.mydshConfigPath('acp-profiles.json')
  } else if (typeof ctx.dshHomePath === 'function') {
    profilesFile = join(dirname(ctx.dshHomePath()), 'config', 'acp-profiles.json')
  }
  return { dataRoot, profilesFile, legacyProfilesFile: join(dataRoot, 'profiles.json') }
}
import type {
  AcpEngineProfile,
  AcpHistorySessionItem,
  AcpProfileCatalog,
  AcpToolDomain,
  SaveAcpProfileRequest,
} from '../types.d.ts'
import {
  matchesProjectHistory,
  mergeCatalogWithPrevious,
  parseStoredCatalog,
  parseStoredHistory,
} from './catalog-storage.ts'

export { catalogFromProbeResult, catalogFromSessionSummary } from './catalog-storage.ts'

/** 内置 Antigravity 引擎预设的稳定标识。 */
export const BUILTIN_ANTIGRAVITY_ID = 'builtin-antigravity'

const VALID_DOMAINS: ReadonlySet<AcpToolDomain> = new Set([
  'database',
  'ssh',
  'browser',
  'computer',
  'sessions',
  'subagents',
  'github',
  'media',
])

const FORBIDDEN_ARG_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--dangerously_skip_permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--dangerously_bypass_approvals_and_sandbox',
  '--yolo',
  '-y',
])

function isForbiddenAcpArg(rawArg: string): boolean {
  const normalized = rawArg.trim().toLowerCase()
  const flag = normalized.split('=', 1)[0] ?? normalized
  if (FORBIDDEN_ARG_FLAGS.has(flag)) return true
  if (normalized === 'bypasspermissions' || normalized === '--permission-mode=bypasspermissions') {
    return true
  }
  return false
}

const MAX_CUSTOM_PROFILES = 32
const MAX_HISTORY_ENTRIES = 200
const MAX_DELETED_ENTRIES = 500
// 兼容内置标识、UUID 与手改配置文件时的安全短标识（仅允许小写字母、数字、连字符与下划线，阻断路径穿越与分隔符冲突）。
const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u

/** 校验并返回规范化后的外围工具域列表（去重且保序）。 */
export function normalizeAcpDomains(raw: readonly unknown[]): AcpToolDomain[] {
  const seen = new Set<AcpToolDomain>()
  const result: AcpToolDomain[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_DOMAINS.has(item as AcpToolDomain)) {
      throw new Error(`不支持的 ACP 外围工具域：${String(item)}`)
    }
    const domain = item as AcpToolDomain
    if (!seen.has(domain)) {
      seen.add(domain)
      result.push(domain)
    }
  }
  return result
}

function hasDisallowedControlChars(value: string): boolean {
  return value.includes('\r') || value.includes('\n') || value.includes('\0')
}

/** 校验单条引擎配置字段与参数安全性。 */
export function validateProfileRequest(request: SaveAcpProfileRequest): void {
  if (typeof request.name !== 'string' || !request.name.trim() || request.name.length > 80) {
    throw new Error('ACP 引擎名称必须为 1 到 80 个字符')
  }
  if (
    typeof request.command !== 'string' ||
    !request.command.trim() ||
    request.command.length > 512 ||
    hasDisallowedControlChars(request.command)
  ) {
    throw new Error('ACP 可执行命令无效或包含非法字符')
  }
  if (!Array.isArray(request.args) || request.args.length > 32) {
    throw new Error('ACP 启动参数列表最多允许 32 项')
  }
  for (const arg of request.args) {
    if (typeof arg !== 'string' || arg.length > 512 || hasDisallowedControlChars(arg)) {
      throw new Error('ACP 启动参数包含非法字符或超出长度上限')
    }
    if (isForbiddenAcpArg(arg)) {
      throw new Error(`出于安全边界约束，禁止在 ACP 配置中写入跳过权限参数：${arg}`)
    }
  }
  if (typeof request.sandbox !== 'boolean' || typeof request.disabled !== 'boolean') {
    throw new Error('ACP 引擎布尔配置项无效')
  }
  normalizeAcpDomains(request.defaultDomains)
}

/** 校验引擎标识格式是否有效。 */
export function assertProfileId(id: string): void {
  if (!PROFILE_ID_PATTERN.test(id)) {
    throw new Error('ACP 引擎配置标识无效')
  }
}

/** 构造默认的内置 Antigravity 引擎预设（仅存逻辑命令名，跨机器动态探测）。 */
export function createBuiltinAntigravityProfile(): AcpEngineProfile {
  return {
    id: BUILTIN_ANTIGRAVITY_ID,
    revision: 1,
    name: 'Antigravity',
    builtin: 'antigravity',
    command: 'agy',
    args: ['acp'],
    sandbox: false,
    defaultDomains: ['database', 'ssh'],
    disabled: false,
  }
}

/** 根据引擎配置拼装最终传递给子进程的启动参数数组。 */
export function buildLaunchArgs(profile: AcpEngineProfile): string[] {
  const args = [...profile.args]
  if (profile.builtin === 'antigravity' && profile.sandbox && !args.includes('--sandbox')) {
    args.push('--sandbox')
  }
  return args
}

/** 判断两条 ACP 引擎配置的可执行命令、启动参数或沙箱选项是否发生变化。 */
export function hasLaunchConfigChanged(
  before: AcpEngineProfile | undefined,
  after: AcpEngineProfile,
): boolean {
  if (!before) return true
  return (
    before.command !== after.command ||
    before.sandbox !== after.sandbox ||
    before.args.join('\0') !== after.args.join('\0')
  )
}

async function atomicWriteJson(filePath: string, data: unknown, mode?: number): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`
  try {
    const content = `${JSON.stringify(data, null, 2)}\n`
    await writeFile(tempPath, content, mode === undefined ? 'utf8' : { encoding: 'utf8', mode })
    if (mode !== undefined && process.platform !== 'win32') {
      await chmod(tempPath, mode)
    }
    await renameWithRetry(tempPath, filePath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseStoredProfile(raw: unknown): AcpEngineProfile | null {
  if (!isRecord(raw)) return null
  const revision = raw.revision === undefined ? 1 : raw.revision
  if (
    typeof raw.id !== 'string' ||
    !PROFILE_ID_PATTERN.test(raw.id) ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  ) {
    return null
  }
  try {
    const builtin = raw.id === BUILTIN_ANTIGRAVITY_ID ? 'antigravity' : null
    const candidate: SaveAcpProfileRequest = {
      id: raw.id,
      revision,
      name: String(raw.name ?? ''),
      command: String(raw.command ?? ''),
      args: Array.isArray(raw.args) ? raw.args.map(String) : [],
      sandbox: Boolean(raw.sandbox),
      defaultDomains: Array.isArray(raw.defaultDomains)
        ? (raw.defaultDomains as AcpToolDomain[])
        : [],
      disabled: Boolean(raw.disabled),
    }
    validateProfileRequest(candidate)
    return {
      id: raw.id,
      revision,
      name: candidate.name.trim(),
      builtin,
      command: candidate.command.trim(),
      args: candidate.args,
      sandbox: candidate.sandbox,
      defaultDomains: normalizeAcpDomains(candidate.defaultDomains),
      disabled: candidate.disabled,
    }
  } catch {
    return null
  }
}

const PLACEHOLDER_TITLES = new Set(['新 ACP 会话', '未命名 ACP 会话'])

/** 构造 `AcpStorage` 时的受保护引擎配置文件路径与历史位置迁移选项。 */
export interface AcpStorageOptions {
  readonly profilesFile?: string
  readonly legacyProfilesFile?: string
}

/** 负责读写 ACP 引擎配置列表、目录缓存、已删过滤表与本地历史会话索引的存储门面。 */
export class AcpStorage {
  private readonly profilesFile: string
  private readonly legacyProfilesFile: string | undefined
  private readonly historyFile: string
  private readonly deletedFile: string
  private readonly catalogsFile: string
  private readonly fileQueues = new Map<string, Promise<void>>()
  private readonly jsonCache = new Map<
    string,
    { readonly stamp: string; readonly value: unknown }
  >()
  private legacyMigrationPromise: Promise<void> | undefined

  /** @param baseDir ACP 私有数据根目录（例如 `~/.mydsh/data/acp`）。 */
  constructor(baseDir: string, options?: AcpStorageOptions) {
    this.profilesFile = options?.profilesFile ?? join(baseDir, 'profiles.json')
    const legacy = options?.legacyProfilesFile
    this.legacyProfilesFile = legacy && legacy !== this.profilesFile ? legacy : undefined
    this.historyFile = join(baseDir, 'sessions.json')
    this.deletedFile = join(baseDir, 'deleted-sessions.json')
    this.catalogsFile = join(baseDir, 'catalogs.json')
  }

  /** 将旧版 `~/.mydsh/data/acp/profiles.json` 单次平滑迁入受保护配置目录，迁移后清理旧文件。 */
  private migrateLegacyProfilesIfNeeded(): Promise<void> {
    if (!this.legacyProfilesFile) return Promise.resolve()
    if (this.legacyMigrationPromise) return this.legacyMigrationPromise
    const legacyPath = this.legacyProfilesFile
    this.legacyMigrationPromise = (async () => {
      const targetExists = await stat(this.profilesFile).then(
        info => info.isFile(),
        () => false,
      )
      if (targetExists) return
      let parsed: unknown
      try {
        parsed = JSON.parse(await readFile(legacyPath, 'utf8')) as unknown
      } catch {
        return
      }
      if (!isRecord(parsed)) return
      await this.writeCachedJson(this.profilesFile, parsed)
      await rm(legacyPath, { force: true }).catch(() => undefined)
    })()
    return this.legacyMigrationPromise
  }

  /** 对同一目标文件的读改写操作做串行排队，避免并发回写覆盖彼此的更新。 */
  private runSerialized<T>(filePath: string, task: () => Promise<T>): Promise<T> {
    const previous = this.fileQueues.get(filePath) ?? Promise.resolve()
    const next = previous.then(task, task)
    const settled = next.then(
      () => undefined,
      () => undefined,
    )
    this.fileQueues.set(filePath, settled)
    void settled.finally(() => {
      if (this.fileQueues.get(filePath) === settled) this.fileQueues.delete(filePath)
    })
    return next
  }

  /** 按文件 mtime 与字节数校验内存缓存，未修改时免去重复读盘与 JSON 解析，手改文件仍即时生效。 */
  private async readCachedJson(filePath: string): Promise<unknown> {
    try {
      const info = await stat(filePath)
      const stamp = `${info.mtimeMs}:${info.size}`
      const cached = this.jsonCache.get(filePath)
      if (cached && cached.stamp === stamp) return cached.value
      const parsed = JSON.parse(await readFile(filePath, 'utf8')) as unknown
      this.jsonCache.set(filePath, { stamp, value: parsed })
      return parsed
    } catch {
      this.jsonCache.delete(filePath)
      return null
    }
  }

  private async writeCachedJson(filePath: string, data: unknown): Promise<void> {
    this.jsonCache.delete(filePath)
    // 引擎配置文件包含外部可执行路径，统一收紧为仅当前用户可读写（POSIX 0600）。
    await atomicWriteJson(filePath, data, filePath === this.profilesFile ? 0o600 : undefined)
    try {
      const info = await stat(filePath)
      this.jsonCache.set(filePath, { stamp: `${info.mtimeMs}:${info.size}`, value: data })
    } catch {
      this.jsonCache.delete(filePath)
    }
  }

  private async readProfilesDocument(): Promise<{ enabled: boolean; rawItems: unknown[] }> {
    await this.migrateLegacyProfilesIfNeeded()
    const parsed = (await this.readCachedJson(this.profilesFile)) as {
      enabled?: unknown
      profiles?: unknown
    } | null
    if (!parsed || typeof parsed !== 'object') return { enabled: true, rawItems: [] }
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      rawItems: Array.isArray(parsed.profiles) ? parsed.profiles : [],
    }
  }

  /** 单次读取启用开关与去重后的完整引擎配置列表，避免重复读盘。 */
  async loadProfilesSnapshot(): Promise<{
    readonly enabled: boolean
    readonly profiles: AcpEngineProfile[]
  }> {
    const { enabled, rawItems } = await this.readProfilesDocument()
    const parsedList = rawItems
      .map(parseStoredProfile)
      .filter((item): item is AcpEngineProfile => item !== null)
    const builtin =
      parsedList.find(item => item.id === BUILTIN_ANTIGRAVITY_ID) ??
      createBuiltinAntigravityProfile()
    const seen = new Set<string>([BUILTIN_ANTIGRAVITY_ID])
    const custom: AcpEngineProfile[] = []
    for (const item of parsedList) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      custom.push(item)
    }
    return { enabled, profiles: [builtin, ...custom] }
  }

  /** 读取内置 ACP 功能是否启用（首次或旧配置文件缺省时默认为启用）。 */
  async loadEnabled(): Promise<boolean> {
    const doc = await this.readProfilesDocument()
    return doc.enabled
  }

  /** 保存内置 ACP 功能的启用开关状态并原子落盘。 */
  saveEnabled(enabled: boolean): Promise<boolean> {
    return this.runSerialized(this.profilesFile, async () => {
      const { profiles } = await this.loadProfilesSnapshot()
      await this.writeCachedJson(this.profilesFile, { version: 1, enabled, profiles })
      return enabled
    })
  }

  /** 读取全部引擎配置，始终保证内置 Antigravity 预设存在、排在首位且按标识去重。 */
  async loadProfiles(): Promise<AcpEngineProfile[]> {
    return (await this.loadProfilesSnapshot()).profiles
  }

  /** 新增或更新单条 ACP 引擎配置并原子落盘。 */
  saveProfile(request: SaveAcpProfileRequest): Promise<AcpEngineProfile> {
    return this.runSerialized(this.profilesFile, async () => {
      validateProfileRequest(request)
      const { enabled, profiles } = await this.loadProfilesSnapshot()
      const normalizedDomains = normalizeAcpDomains(request.defaultDomains)
      if (request.id === null) {
        const customCount = profiles.filter(item => item.builtin === null).length
        if (customCount >= MAX_CUSTOM_PROFILES) {
          throw new Error(`自定义 ACP 引擎数量已达 ${MAX_CUSTOM_PROFILES} 个上限`)
        }
        const created: AcpEngineProfile = {
          id: randomUUID(),
          revision: 1,
          name: request.name.trim(),
          builtin: null,
          command: request.command.trim(),
          args: [...request.args],
          sandbox: request.sandbox,
          defaultDomains: normalizedDomains,
          disabled: request.disabled,
        }
        await this.writeCachedJson(this.profilesFile, {
          version: 1,
          enabled,
          profiles: [...profiles, created],
        })
        return created
      }
      assertProfileId(request.id)
      const existing = profiles.find(item => item.id === request.id)
      if (!existing) throw new Error('目标 ACP 引擎配置不存在')
      if (request.revision !== existing.revision) {
        throw new Error('ACP 引擎配置已被其他操作更新，请刷新后重试')
      }
      const updated: AcpEngineProfile = {
        id: existing.id,
        revision: existing.revision + 1,
        name: existing.builtin ? existing.name : request.name.trim(),
        builtin: existing.builtin,
        command: request.command.trim(),
        args: [...request.args],
        sandbox: request.sandbox,
        defaultDomains: normalizedDomains,
        disabled: request.disabled,
      }
      const next = profiles.map(item => (item.id === updated.id ? updated : item))
      await this.writeCachedJson(this.profilesFile, { version: 1, enabled, profiles: next })
      return updated
    })
  }

  /** 删除指定自定义 ACP 引擎配置（内置 Antigravity 预设不可删除）。 */
  removeProfile(id: string, revision: number): Promise<void> {
    return this.runSerialized(this.profilesFile, async () => {
      assertProfileId(id)
      if (id === BUILTIN_ANTIGRAVITY_ID) {
        throw new Error('内置 Antigravity 预设不可删除，可在编辑中选择停用')
      }
      const { enabled, profiles } = await this.loadProfilesSnapshot()
      const existing = profiles.find(item => item.id === id)
      if (!existing) throw new Error('目标 ACP 引擎配置不存在')
      if (existing.revision !== revision) {
        throw new Error('ACP 引擎配置版本已变化，请刷新后重试')
      }
      const next = profiles.filter(item => item.id !== id)
      await this.writeCachedJson(this.profilesFile, { version: 1, enabled, profiles: next })
    })
  }

  /** 读取本地保存的 ACP 历史会话索引，自动过滤未发消息的空占位记录。 */
  async loadHistory(): Promise<AcpHistorySessionItem[]> {
    const parsed = (await this.readCachedJson(this.historyFile)) as { sessions?: unknown } | null
    if (!parsed || !Array.isArray(parsed.sessions)) return []
    return parsed.sessions.map(parseStoredHistory).filter((item): item is AcpHistorySessionItem => {
      if (item === null) return false
      const trimmed = item.title.trim()
      return trimmed.length > 0 && !PLACEHOLDER_TITLES.has(trimmed)
    })
  }

  /** 记录或更新一条由 MyDSH 创建的本地 ACP 历史会话摘要，作为历史列表与会话恢复的唯一归属索引。 */
  recordHistory(entry: AcpHistorySessionItem): Promise<void> {
    const trimmedTitle = entry.title.trim()
    if (!trimmedTitle || PLACEHOLDER_TITLES.has(trimmedTitle)) return Promise.resolve()
    return this.runSerialized(this.historyFile, async () => {
      const existing = await this.loadHistory()
      const previous = existing.find(
        item =>
          item.profileId === entry.profileId && item.remoteSessionId === entry.remoteSessionId,
      )
      const preservedSourceCwd =
        entry.sourceCwd ??
        previous?.sourceCwd ??
        (previous &&
        normalizeComparableAcpPath(previous.cwd) !== normalizeComparableAcpPath(entry.cwd)
          ? previous.cwd
          : undefined)
      const preservedModelId = entry.modelId !== undefined ? entry.modelId : previous?.modelId
      const preservedThoughtLevelId =
        entry.thoughtLevelId !== undefined ? entry.thoughtLevelId : previous?.thoughtLevelId
      const filtered = existing.filter(
        item =>
          !(item.profileId === entry.profileId && item.remoteSessionId === entry.remoteSessionId),
      )
      const storedEntry: AcpHistorySessionItem = {
        ...entry,
        ...(preservedSourceCwd ? { sourceCwd: preservedSourceCwd } : {}),
        ...(preservedModelId !== undefined ? { modelId: preservedModelId } : {}),
        ...(preservedThoughtLevelId !== undefined
          ? { thoughtLevelId: preservedThoughtLevelId }
          : {}),
        title: trimmedTitle,
        source: 'local',
      }
      const next = [storedEntry, ...filtered]
        .toSorted((left, right) => right.updatedAt - left.updatedAt)
        .slice(0, MAX_HISTORY_ENTRIES)
      await this.writeCachedJson(this.historyFile, { version: 1, sessions: next })
    })
  }

  /** 按项目 ID（及可选的独占旧路径）列出归属该项目的本地 ACP 历史条目，用于删除前准备清理清单。 */
  async listHistoryForProject(
    projectId: string,
    legacyUnsharedCwds: readonly string[] = [],
  ): Promise<AcpHistorySessionItem[]> {
    const existing = await this.loadHistory()
    const legacyKeys = new Set(legacyUnsharedCwds.map(normalizeComparableAcpPath))
    return existing.filter(item => matchesProjectHistory(item, projectId, legacyKeys))
  }

  /** 从本地历史索引中移除指定 ACP 会话记录。 */
  removeHistory(profileId: string, remoteSessionId: string): Promise<void> {
    return this.runSerialized(this.historyFile, async () => {
      const existing = await this.loadHistory()
      const next = existing.filter(
        item => !(item.profileId === profileId && item.remoteSessionId === remoteSessionId),
      )
      if (next.length === existing.length) return
      await this.writeCachedJson(this.historyFile, { version: 1, sessions: next })
    })
  }

  /** 将归属指定项目的全部本地 ACP 历史记录迁移到目标工作空间（如删除项目时迁入 Work），同时保留原目录作回退。 */
  migrateHistoryProject(input: {
    readonly fromProjectId: string
    readonly toProjectId: string
    readonly toWorkspaceId: string | null
    readonly toCwd: string
    readonly legacyUnsharedCwds?: readonly string[]
  }): Promise<void> {
    return this.runSerialized(this.historyFile, async () => {
      const existing = await this.loadHistory()
      const legacyKeys = new Set((input.legacyUnsharedCwds ?? []).map(normalizeComparableAcpPath))
      const next: AcpHistorySessionItem[] = []
      let changed = false
      for (const item of existing) {
        if (!matchesProjectHistory(item, input.fromProjectId, legacyKeys)) {
          next.push(item)
          continue
        }
        changed = true
        next.push({
          ...item,
          sourceCwd: item.sourceCwd ?? item.cwd,
          projectId: input.toProjectId,
          workspaceId: input.toWorkspaceId,
          cwd: input.toCwd,
        })
      }
      if (!changed) return
      await this.writeCachedJson(this.historyFile, { version: 1, sessions: next })
    })
  }

  /** 移除归属指定项目的全部本地 ACP 历史记录并返回被移除条目列表。 */
  removeHistoryForProject(
    projectId: string,
    legacyUnsharedCwds: readonly string[] = [],
  ): Promise<AcpHistorySessionItem[]> {
    return this.runSerialized(this.historyFile, async () => {
      const existing = await this.loadHistory()
      const legacyKeys = new Set(legacyUnsharedCwds.map(normalizeComparableAcpPath))
      const removed = existing.filter(item => matchesProjectHistory(item, projectId, legacyKeys))
      if (removed.length === 0) return []
      const next = existing.filter(item => !matchesProjectHistory(item, projectId, legacyKeys))
      await this.writeCachedJson(this.historyFile, { version: 1, sessions: next })
      return removed
    })
  }

  /** 读取已被用户删除的 `profileId:remoteSessionId` 键集合，用于过滤远端不支持删除接口的残留历史。 */
  async loadDeletedKeys(): Promise<Set<string>> {
    const parsed = (await this.readCachedJson(this.deletedFile)) as { keys?: unknown } | null
    if (!parsed || !Array.isArray(parsed.keys)) return new Set()
    return new Set(parsed.keys.filter((item): item is string => typeof item === 'string'))
  }

  /** 记录一条已删除的远端会话标识，避免不支持远端删除的引擎刷新后重新出现。 */
  recordDeleted(profileId: string, remoteSessionId: string): Promise<void> {
    return this.runSerialized(this.deletedFile, async () => {
      const key = `${profileId}:${remoteSessionId}`
      const existing = [...(await this.loadDeletedKeys())].filter(item => item !== key)
      const next = [key, ...existing].slice(0, MAX_DELETED_ENTRIES)
      await this.writeCachedJson(this.deletedFile, { version: 1, keys: next })
    })
  }

  /** 读取各 ACP 引擎持久化的模型与权限模式目录缓存。 */
  async loadCatalogs(): Promise<AcpProfileCatalog[]> {
    const parsed = (await this.readCachedJson(this.catalogsFile)) as { catalogs?: unknown } | null
    if (!parsed || !Array.isArray(parsed.catalogs)) return []
    return parsed.catalogs
      .map(parseStoredCatalog)
      .filter((item): item is AcpProfileCatalog => item !== null)
  }

  /** 保存单个 ACP 引擎的模型、推理强度、权限模式与斜杠命令目录缓存，供草稿阶段直接使用。 */
  saveCatalog(catalog: AcpProfileCatalog): Promise<void> {
    if (
      catalog.availableModels.length === 0 &&
      catalog.availableModes.length === 0 &&
      catalog.availableCommands === undefined
    ) {
      return Promise.resolve()
    }
    return this.runSerialized(this.catalogsFile, async () => {
      const existing = await this.loadCatalogs()
      const previous = existing.find(item => item.profileId === catalog.profileId)
      const merged = mergeCatalogWithPrevious(previous, catalog)
      const filtered = existing.filter(item => item.profileId !== catalog.profileId)
      await this.writeCachedJson(this.catalogsFile, { version: 1, catalogs: [merged, ...filtered] })
    })
  }
}
