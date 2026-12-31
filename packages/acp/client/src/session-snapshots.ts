/**
 * ACP 会话本地时间轴快照缓存：按 `(profileId, remoteSessionId)` 持久化归一化后的紧凑时间轴与摘要，
 * 配合支持 `session/resume` 的外部引擎实现历史会话毫秒级秒开；写入原子替换并按 LRU 淘汰过期文件。
 * 运行在后台 Runtime；读写 `~/.mydsh/data/acp/snapshots/`，所有哈希文件名均无法发生路径穿越。
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { renameWithRetry } from './file-rename.ts'
import type {
  AcpAvailableCommand,
  AcpEngineProfile,
  AcpOptionItem,
  AcpSessionSummary,
  AcpSessionUsage,
  AcpTimelineItem,
  AcpToolDomain,
} from '../types.d.ts'
import { parseAvailableCommands } from './update-normalizer.ts'

const SNAPSHOT_VERSION = 1
const MAX_SNAPSHOT_FILES = 40
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024
const PRUNE_EVERY_N_WRITES = 4
// 允许 2 秒时钟与秒级时间戳截断误差，避免刚在本机落盘的会话被误判过期。
const FRESHNESS_SKEW_MS = 2_000

/** 持久化在本地磁盘上的单条 ACP 会话时间轴快照。 */
export interface CachedAcpSessionSnapshot {
  readonly version: 1
  readonly profileId: string
  readonly remoteSessionId: string
  readonly updatedAt: number
  readonly savedAt: number
  readonly title: string
  readonly currentModelId: string | null
  readonly availableModels: AcpOptionItem[]
  readonly currentThoughtLevelId: string | null
  readonly availableThoughtLevels: AcpOptionItem[]
  readonly currentModeId: string | null
  readonly availableModes: AcpOptionItem[]
  readonly availableCommands?: AcpAvailableCommand[]
  readonly usage: AcpSessionUsage | null
  readonly timeline: AcpTimelineItem[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function snapshotFileName(profileId: string, remoteSessionId: string): string {
  const digest = createHash('sha256')
    .update(`${profileId}\0${remoteSessionId}`)
    .digest('hex')
    .slice(0, 32)
  return `${digest}.json`
}

function parseCachedSnapshot(
  raw: unknown,
  profileId: string,
  remoteSessionId: string,
): CachedAcpSessionSnapshot | null {
  if (!isRecord(raw) || raw.version !== SNAPSHOT_VERSION) return null
  if (raw.profileId !== profileId || raw.remoteSessionId !== remoteSessionId) return null
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) return null
  if (!Array.isArray(raw.timeline)) return null
  return {
    version: SNAPSHOT_VERSION,
    profileId,
    remoteSessionId,
    updatedAt: raw.updatedAt,
    savedAt: typeof raw.savedAt === 'number' && Number.isFinite(raw.savedAt) ? raw.savedAt : 0,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : '新 ACP 会话',
    currentModelId: typeof raw.currentModelId === 'string' ? raw.currentModelId : null,
    availableModels: Array.isArray(raw.availableModels)
      ? (raw.availableModels as AcpOptionItem[])
      : [],
    currentThoughtLevelId:
      typeof raw.currentThoughtLevelId === 'string' ? raw.currentThoughtLevelId : null,
    availableThoughtLevels: Array.isArray(raw.availableThoughtLevels)
      ? (raw.availableThoughtLevels as AcpOptionItem[])
      : [],
    currentModeId: typeof raw.currentModeId === 'string' ? raw.currentModeId : null,
    availableModes: Array.isArray(raw.availableModes)
      ? (raw.availableModes as AcpOptionItem[])
      : [],
    ...(Array.isArray(raw.availableCommands)
      ? { availableCommands: parseAvailableCommands(raw.availableCommands) }
      : {}),
    usage: isRecord(raw.usage) ? (raw.usage as unknown as AcpSessionUsage) : null,
    timeline: raw.timeline as AcpTimelineItem[],
  }
}

/** 合并模型列表时保留旧列表已探测出的单模型推理强度与剩余额度。 */
export function mergeModelEfforts(
  previous: readonly AcpOptionItem[],
  incoming: readonly AcpOptionItem[],
): AcpOptionItem[] {
  if (previous.length === 0) return [...incoming]
  const prevById = new Map(previous.map(item => [item.id, item]))
  return incoming.map(model => {
    const prev = prevById.get(model.id)
    if (!prev) return model
    const efforts = model.efforts !== undefined ? model.efforts : prev.efforts
    const quota = model.quota !== undefined ? model.quota : prev.quota
    return {
      ...model,
      ...(efforts !== undefined ? { efforts } : {}),
      ...(quota !== undefined ? { quota } : {}),
    }
  })
}

/** 判断本地快照是否不落后于远端历史列表报告的最新活跃时间，决定能否直接走 `session/resume`。 */
export function isCachedSnapshotFresh(
  cached: CachedAcpSessionSnapshot | null | undefined,
  requestedUpdatedAt: number | null | undefined,
): boolean {
  if (!cached || cached.timeline.length === 0) return false
  if (
    typeof requestedUpdatedAt === 'number' &&
    Number.isFinite(requestedUpdatedAt) &&
    requestedUpdatedAt > cached.updatedAt + FRESHNESS_SKEW_MS
  ) {
    return false
  }
  return true
}

/** 构造新建或恢复会话的初始摘要，存在本地快照时优先预填模型、模式与用量读数。 */
export function buildInitialSessionSummary(input: {
  readonly id: string
  readonly profile: AcpEngineProfile
  readonly projectId: string
  readonly workspaceId: string | null
  readonly cwd: string
  readonly enabledDomains: readonly AcpToolDomain[]
  readonly resumeRemoteSessionId?: string | null
  readonly initialTitle?: string | null
  readonly initialUpdatedAt?: number | null
  readonly initialModelId?: string | null
  readonly initialThoughtLevelId?: string | null
  readonly cachedSnapshot?: CachedAcpSessionSnapshot | null
}): AcpSessionSummary {
  const cached = input.cachedSnapshot ?? null
  const initialModelId =
    input.initialModelId !== undefined && input.initialModelId !== null
      ? input.initialModelId
      : (cached?.currentModelId ?? null)
  const initialThoughtLevelId =
    input.initialThoughtLevelId !== undefined
      ? input.initialThoughtLevelId
      : (cached?.currentThoughtLevelId ?? null)
  const updatedAt =
    typeof input.initialUpdatedAt === 'number' &&
    Number.isFinite(input.initialUpdatedAt) &&
    input.initialUpdatedAt > 0
      ? input.initialUpdatedAt
      : (cached?.updatedAt ?? Date.now())
  return {
    id: input.id,
    remoteSessionId: input.resumeRemoteSessionId ?? null,
    profileId: input.profile.id,
    profileName: input.profile.name,
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    cwd: input.cwd,
    title: input.initialTitle?.trim() || cached?.title || '新 ACP 会话',
    status: 'starting',
    enabledDomains: [...input.enabledDomains],
    currentModelId: initialModelId,
    availableModels: cached ? structuredClone(cached.availableModels) : [],
    currentThoughtLevelId: initialThoughtLevelId,
    availableThoughtLevels: cached ? structuredClone(cached.availableThoughtLevels) : [],
    currentModeId: cached?.currentModeId ?? null,
    availableModes: cached ? structuredClone(cached.availableModes) : [],
    ...(cached?.availableCommands !== undefined
      ? { availableCommands: structuredClone(cached.availableCommands) }
      : {}),
    turbo: false,
    usage: cached?.usage ? structuredClone(cached.usage) : null,
    error: null,
    updatedAt,
  }
}

/** 从活动会话摘要与时间轴构造可落盘的快照对象；空时间轴或未分配远端 ID 时返回 `null`。 */
export function buildCachedSessionSnapshot(
  summary: AcpSessionSummary,
  timeline: readonly AcpTimelineItem[],
): CachedAcpSessionSnapshot | null {
  if (!summary.remoteSessionId || timeline.length === 0) return null
  return {
    version: SNAPSHOT_VERSION,
    profileId: summary.profileId,
    remoteSessionId: summary.remoteSessionId,
    updatedAt: summary.updatedAt,
    savedAt: Date.now(),
    title: summary.title,
    currentModelId: summary.currentModelId,
    availableModels: summary.availableModels,
    currentThoughtLevelId: summary.currentThoughtLevelId ?? null,
    availableThoughtLevels: summary.availableThoughtLevels ?? [],
    currentModeId: summary.currentModeId,
    availableModes: summary.availableModes,
    ...(summary.availableCommands !== undefined
      ? { availableCommands: summary.availableCommands }
      : {}),
    usage: summary.usage ?? null,
    timeline: [...timeline],
  }
}

function serializeBoundedSnapshot(snapshot: CachedAcpSessionSnapshot): string {
  let encoded = JSON.stringify(snapshot)
  if (Buffer.byteLength(encoded, 'utf8') <= MAX_SNAPSHOT_BYTES) return encoded
  // 极端超大历史超出单文件上限时保留尾部最新轮次，确保落盘与读取始终有界。
  let sliceStart = Math.floor(snapshot.timeline.length / 4)
  while (sliceStart < snapshot.timeline.length) {
    encoded = JSON.stringify({ ...snapshot, timeline: snapshot.timeline.slice(sliceStart) })
    if (Buffer.byteLength(encoded, 'utf8') <= MAX_SNAPSHOT_BYTES) return encoded
    sliceStart = Math.min(
      snapshot.timeline.length,
      sliceStart + Math.max(1, Math.floor((snapshot.timeline.length - sliceStart) / 2)),
    )
  }
  return JSON.stringify({ ...snapshot, timeline: snapshot.timeline.slice(-1) })
}

/** 管理 `~/.mydsh/data/acp/snapshots/` 下的会话时间轴快照文件读写与 LRU 淘汰。 */
export class AcpSnapshotStore {
  private readonly dir: string
  private writeCount = 0

  /** @param dataRoot ACP 私有数据根目录（快照存放在其 `snapshots/` 子目录）。 */
  constructor(dataRoot: string) {
    this.dir = join(dataRoot, 'snapshots')
  }

  private filePath(profileId: string, remoteSessionId: string): string {
    return join(this.dir, snapshotFileName(profileId, remoteSessionId))
  }

  /** 读取指定远端会话的本地快照；缺失、损坏或超限时安静回退为 `null`。 */
  async load(profileId: string, remoteSessionId: string): Promise<CachedAcpSessionSnapshot | null> {
    const target = this.filePath(profileId, remoteSessionId)
    try {
      const info = await stat(target)
      if (!info.isFile() || info.size > MAX_SNAPSHOT_BYTES * 2) return null
      const text = await readFile(target, 'utf8')
      return parseCachedSnapshot(JSON.parse(text), profileId, remoteSessionId)
    } catch {
      return null
    }
  }

  /** 原子写入会话时间轴快照，并定期按最近修改时间淘汰超出上限的旧缓存文件。 */
  async save(snapshot: CachedAcpSessionSnapshot): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    const target = this.filePath(snapshot.profileId, snapshot.remoteSessionId)
    const tempPath = `${target}.${randomUUID().slice(0, 8)}.tmp`
    const payload = serializeBoundedSnapshot(snapshot)
    try {
      await writeFile(tempPath, payload, 'utf8')
      await renameWithRetry(tempPath, target)
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined)
      throw error
    }
    this.writeCount += 1
    if (this.writeCount % PRUNE_EVERY_N_WRITES === 0) {
      void this.prune().catch(() => undefined)
    }
  }

  /** 删除指定远端会话对应的本地快照文件。 */
  async remove(profileId: string, remoteSessionId: string): Promise<void> {
    await rm(this.filePath(profileId, remoteSessionId), { force: true }).catch(() => undefined)
  }

  private async prune(): Promise<void> {
    const names = (await readdir(this.dir)).filter(name => name.endsWith('.json'))
    if (names.length <= MAX_SNAPSHOT_FILES) return
    const entries = await Promise.all(
      names.map(async name => {
        const fullPath = join(this.dir, name)
        const info = await stat(fullPath).catch(() => null)
        return info ? { fullPath, mtimeMs: info.mtimeMs } : null
      }),
    )
    const valid = entries
      .filter((item): item is { fullPath: string; mtimeMs: number } => item !== null)
      .toSorted((left, right) => right.mtimeMs - left.mtimeMs)
    const stale = valid.slice(MAX_SNAPSHOT_FILES)
    await Promise.allSettled(stale.map(item => rm(item.fullPath, { force: true })))
  }
}

/** 合并高频时间轴更新后的本地快照落盘请求，避免流式输出期间反复序列化写盘。 */
export class AcpSnapshotDebouncer {
  private readonly pending = new Map<
    string,
    {
      readonly timer: ReturnType<typeof setTimeout>
      readonly capture: () => CachedAcpSessionSnapshot | null
    }
  >()

  constructor(
    private readonly store: AcpSnapshotStore,
    private readonly delayMs = 800,
  ) {}

  /** 登记或重置指定会话的防抖快照写入任务。 */
  schedule(
    profileId: string,
    remoteSessionId: string,
    capture: () => CachedAcpSessionSnapshot | null,
  ): void {
    const key = `${profileId}:${remoteSessionId}`
    const prev = this.pending.get(key)
    if (prev) clearTimeout(prev.timer)
    const timer = setTimeout(() => {
      this.pending.delete(key)
      const snapshot = capture()
      if (snapshot) void this.store.save(snapshot).catch(() => undefined)
    }, this.delayMs)
    timer.unref?.()
    this.pending.set(key, { timer, capture })
  }

  /** 删除会话前取消尚未落盘的防抖快照写入。 */
  cancel(profileId: string, remoteSessionId: string): void {
    const key = `${profileId}:${remoteSessionId}`
    const item = this.pending.get(key)
    if (!item) return
    clearTimeout(item.timer)
    this.pending.delete(key)
  }

  /** 立即冲刷全部或指定键的待写快照（用于关闭标签与进程退出前）。 */
  async flush(filterKey?: string): Promise<void> {
    const tasks: Promise<void>[] = []
    for (const [key, item] of this.pending) {
      if (filterKey !== undefined && key !== filterKey) continue
      clearTimeout(item.timer)
      this.pending.delete(key)
      const snapshot = item.capture()
      if (snapshot) tasks.push(this.store.save(snapshot))
    }
    await Promise.allSettled(tasks)
  }
}
