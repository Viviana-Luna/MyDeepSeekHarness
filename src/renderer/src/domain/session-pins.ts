/**
 * 会话列表按项目置顶的本地持久化与排序纯函数模块：
 * - 维护原生会话置顶集合（`mydsh:pinned-session-ids`，兼容既有工作区存储与验收契约）；
 * - 维护按项目 ID 隔离的 ACP 会话置顶映射（`mydsh:pinned-acp-sessions`，跨活动/历史态稳定保存）；
 * - 提供置顶组按最近活跃时间（`updatedAt` 降序）稳定排序规则。
 * 运行在 renderer；无后台订阅，存储读写失败时安全降级。
 */

/** 原生会话置顶标识列表的本地存储键名。 */
export const PINNED_SESSION_IDS_STORAGE_KEY = 'mydsh:pinned-session-ids'

/** 按项目隔离的 ACP 会话置顶键映射的本地存储键名。 */
export const PINNED_ACP_SESSIONS_STORAGE_KEY = 'mydsh:pinned-acp-sessions'

/** 置顶持久化所需的最小同步存储接口。 */
export interface SessionPinStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** 按项目 ID 索引的 ACP 置顶会话稳定键映射。 */
export type ProjectPinnedAcpMap = Readonly<Record<string, readonly string[]>>

const MAX_PINNED_SESSION_IDS = 200
const MAX_PINNED_PROJECTS = 200
const MAX_SESSION_ID_LENGTH = 512

function defaultStorage(): SessionPinStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

function isValidSessionId(sessionId: unknown): sessionId is string {
  return (
    typeof sessionId === 'string' && sessionId !== '' && sessionId.length <= MAX_SESSION_ID_LENGTH
  )
}

function normalizeSessionIds(sessionIds: readonly string[]): string[] {
  const normalized: string[] = []
  const seen = new Set<string>()

  for (const sessionId of sessionIds) {
    if (!isValidSessionId(sessionId)) continue
    if (seen.has(sessionId)) continue
    seen.add(sessionId)
    normalized.push(sessionId)
    if (normalized.length >= MAX_PINNED_SESSION_IDS) break
  }

  return normalized
}

function readStoredSessionIds(raw: string): string[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }

  if (!Array.isArray(parsed)) return null

  const sessionIds: string[] = []
  for (const value of parsed) {
    if (!isValidSessionId(value)) return null
    sessionIds.push(value)
  }

  return sessionIds
}

/** 从本地存储读取已置顶的原生会话 ID 列表；缺失或损坏时回退为空数组。 */
export function readPinnedSessionIds(storage: SessionPinStorage): readonly string[] {
  try {
    const raw = storage.getItem(PINNED_SESSION_IDS_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return []
    const sessionIds = readStoredSessionIds(raw)
    return sessionIds === null ? [] : normalizeSessionIds(sessionIds)
  } catch {
    return []
  }
}

/** 规范化并持久化原生会话置顶 ID 列表；存储异常时返回内存规范化结果。 */
export function persistPinnedSessionIds(
  storage: SessionPinStorage,
  sessionIds: readonly string[],
): readonly string[] {
  const normalized = normalizeSessionIds(sessionIds)
  try {
    storage.setItem(PINNED_SESSION_IDS_STORAGE_KEY, JSON.stringify(normalized))
  } catch {
    // 本地缓存不可写时保留调用方内存中的规范化结果。
  }
  return normalized
}

/** 切换单条原生会话的置顶态：新置顶插入首位，已置顶则移除。 */
export function togglePinnedSessionId(
  sessionIds: readonly string[],
  sessionId: string,
): readonly string[] {
  const normalized = normalizeSessionIds(sessionIds)
  if (!isValidSessionId(sessionId)) return normalized

  const index = normalized.indexOf(sessionId)
  if (index >= 0) {
    return normalized.filter(existingSessionId => existingSessionId !== sessionId)
  }

  return normalizeSessionIds([sessionId, ...normalized])
}

/** 根据当前仍存在的原生会话集合回收失效置顶项，维持其余项顺序。 */
export function reconcilePinnedSessionIds(
  sessionIds: readonly string[],
  currentSessionIds: readonly string[],
): readonly string[] {
  const currentSessionIdSet = new Set(currentSessionIds.filter(isValidSessionId))
  return normalizeSessionIds(sessionIds.filter(sessionId => currentSessionIdSet.has(sessionId)))
}

function normalizeProjectPinnedAcpMap(raw: unknown): ProjectPinnedAcpMap {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const result: Record<string, readonly string[]> = {}
  let projectCount = 0
  for (const [projectId, value] of Object.entries(raw)) {
    if (!isValidSessionId(projectId) || !Array.isArray(value)) continue
    const validEntries = value.filter(isValidSessionId)
    const keys = normalizeSessionIds(validEntries)
    if (keys.length === 0) continue
    result[projectId] = keys
    projectCount += 1
    if (projectCount >= MAX_PINNED_PROJECTS) break
  }
  return result
}

/** 读取按项目隔离的 ACP 会话置顶映射；缺失或损坏时安全回退为空对象。 */
export function readProjectPinnedAcpKeys(
  storage: SessionPinStorage | null = defaultStorage(),
): ProjectPinnedAcpMap {
  if (!storage) return {}
  try {
    const raw = storage.getItem(PINNED_ACP_SESSIONS_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return {}
    return normalizeProjectPinnedAcpMap(JSON.parse(raw))
  } catch {
    return {}
  }
}

/** 规范化并持久化按项目隔离的 ACP 会话置顶映射；存储不可写时保留内存规范化值。 */
export function persistProjectPinnedAcpKeys(
  map: ProjectPinnedAcpMap,
  storage: SessionPinStorage | null = defaultStorage(),
): ProjectPinnedAcpMap {
  const normalized = normalizeProjectPinnedAcpMap(map)
  if (!storage) return normalized
  try {
    storage.setItem(PINNED_ACP_SESSIONS_STORAGE_KEY, JSON.stringify(normalized))
  } catch {
    // 本地缓存不可写时保留内存状态，不中断交互。
  }
  return normalized
}

/** 在指定项目内切换一条 ACP 会话稳定键的置顶状态，不干扰其他项目的置顶集合。 */
export function toggleProjectPinnedAcpKey(
  map: ProjectPinnedAcpMap,
  projectId: string,
  entryKey: string,
): ProjectPinnedAcpMap {
  if (!isValidSessionId(projectId) || !isValidSessionId(entryKey)) return map
  const current = map[projectId] ?? []
  const nextKeys = togglePinnedSessionId(current, entryKey)
  const updated: Record<string, readonly string[]> = { ...map }
  if (nextKeys.length === 0) delete updated[projectId]
  else updated[projectId] = nextKeys
  return normalizeProjectPinnedAcpMap(updated)
}

/** 从指定项目（或全部项目）中移除已删除的 ACP 会话置顶键。 */
export function removeProjectPinnedAcpKey(
  map: ProjectPinnedAcpMap,
  entryKey: string,
  projectId?: string,
): ProjectPinnedAcpMap {
  if (!isValidSessionId(entryKey)) return map
  let changed = false
  const updated: Record<string, readonly string[]> = {}
  for (const [key, list] of Object.entries(map)) {
    if (projectId !== undefined && key !== projectId) {
      updated[key] = list
      continue
    }
    const filtered = list.filter(item => item !== entryKey)
    if (filtered.length !== list.length) changed = true
    if (filtered.length > 0) updated[key] = filtered
  }
  return changed ? updated : map
}

/** 将临时活动态 ACP 置顶键迁移为稳定远端键（保留原顺序并自动去重）。 */
export function migrateProjectPinnedAcpKey(
  map: ProjectPinnedAcpMap,
  fromKey: string,
  toKey: string,
): ProjectPinnedAcpMap {
  if (!isValidSessionId(fromKey) || !isValidSessionId(toKey) || fromKey === toKey) return map
  let changed = false
  const updated: Record<string, readonly string[]> = {}
  for (const [projectId, list] of Object.entries(map)) {
    if (!list.includes(fromKey)) {
      updated[projectId] = list
      continue
    }
    changed = true
    updated[projectId] = normalizeSessionIds(list.map(item => (item === fromKey ? toKey : item)))
  }
  return changed ? normalizeProjectPinnedAcpMap(updated) : map
}

/** 在删除托管项目后清理该项目残留的 ACP 置顶记录。 */
export function removeProjectPinnedAcpProject(
  map: ProjectPinnedAcpMap,
  projectId: string,
): ProjectPinnedAcpMap {
  if (!Object.hasOwn(map, projectId)) return map
  const updated: Record<string, readonly string[]> = { ...map }
  delete updated[projectId]
  return updated
}

/** 按最近活跃时间倒序排列置顶组条目；活跃时间相同时按稳定键保序。 */
export function sortPinnedByActivity<T>(
  items: readonly T[],
  getUpdatedAt: (item: T) => number,
  getStableKey: (item: T) => string,
): T[] {
  return items.toSorted((left, right) => {
    const diff = getUpdatedAt(right) - getUpdatedAt(left)
    if (diff !== 0) return diff
    return getStableKey(left).localeCompare(getStableKey(right))
  })
}
