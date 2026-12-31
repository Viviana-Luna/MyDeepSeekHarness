/**
 * 项目内混排会话（普通对话 + ACP 对话）的手动拖拽排序与本地持久化工具。
 * 运行在 renderer；仅读写浏览器 `localStorage`，不持有独立后台订阅或文件句柄。
 */
import type { MixedProjectEntry } from './ChatLeftAcpItems.tsx'

/** 本地存储项目内会话手动顺序的键名。 */
export const PROJECT_SESSION_ORDER_STORAGE_KEY = 'mydsh:project-session-order'

/** 供本地排序持久化使用的最小存储接口。 */
export interface ProjectSessionOrderStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

const MAX_PROJECTS = 200
const MAX_ENTRIES_PER_PROJECT = 400
const MAX_KEY_LENGTH = 512

function defaultStorage(): ProjectSessionOrderStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

function isValidKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_KEY_LENGTH
}

function normalizeKeyList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (!isValidKey(item) || seen.has(item)) continue
    seen.add(item)
    result.push(item)
    if (result.length >= MAX_ENTRIES_PER_PROJECT) break
  }
  return result
}

/**
 * 为单条混排项目会话生成跨活动/历史状态稳定的排序键。
 * ACP 会话在“历史未打开”与“已恢复活动标签”间切换时复用同一 `acp:<profileId>:<remoteSessionId>` 键，
 * 避免点开或关闭标签后丢失用户手动排列的位置。
 */
export function mixedEntryOrderKey(item: MixedProjectEntry): string {
  if (item.kind === 'native') return `native:${item.session.sessionId}`
  if (item.entry.kind === 'history') {
    return `acp:${item.entry.item.profileId}:${item.entry.item.remoteSessionId}`
  }
  if (item.entry.remoteSessionId !== null) {
    return `acp:${item.entry.profileId}:${item.entry.remoteSessionId}`
  }
  return `acp-live:${item.entry.id}`
}

/** 读取全部项目的本地手动会话排序映射；解析失败时安全回退为空对象。 */
export function readProjectSessionOrder(
  storage: ProjectSessionOrderStorage | null = defaultStorage(),
): Readonly<Record<string, readonly string[]>> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(PROJECT_SESSION_ORDER_STORAGE_KEY)
    if (!raw || !raw.trim()) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const result: Record<string, readonly string[]> = {}
    let count = 0
    for (const [projectId, value] of Object.entries(parsed)) {
      if (!isValidKey(projectId)) continue
      const keys = normalizeKeyList(value)
      if (keys.length === 0) continue
      result[projectId] = keys
      count += 1
      if (count >= MAX_PROJECTS) break
    }
    return result
  } catch {
    return {}
  }
}

/** 将项目手动会话排序映射写入本地存储；存储不可写时静默降级。 */
export function persistProjectSessionOrder(
  orderMap: Readonly<Record<string, readonly string[]>>,
  storage: ProjectSessionOrderStorage | null = defaultStorage(),
): void {
  if (!storage) return
  try {
    storage.setItem(PROJECT_SESSION_ORDER_STORAGE_KEY, JSON.stringify(orderMap))
  } catch {
    // 本地缓存不可写时保留内存顺序，不中断交互。
  }
}

/**
 * 将用户手动保存的排序应用到当前项目的混排会话列表：
 * 新增且尚未记录顺序的会话保持在顶部按时间排列，已排过序的条目严格维持用户顺序。
 */
export function applyManualProjectOrder(
  entries: readonly MixedProjectEntry[],
  savedKeys: readonly string[] | undefined,
): readonly MixedProjectEntry[] {
  if (!savedKeys || savedKeys.length === 0 || entries.length <= 1) return entries
  const rank = new Map<string, number>()
  savedKeys.forEach((key, index) => {
    rank.set(key, index)
  })
  const unsaved: MixedProjectEntry[] = []
  const saved: { readonly entry: MixedProjectEntry; readonly order: number }[] = []
  for (const entry of entries) {
    const order = rank.get(mixedEntryOrderKey(entry))
    if (order === undefined) unsaved.push(entry)
    else saved.push({ entry, order })
  }
  if (saved.length === 0) return entries
  saved.sort((left, right) => left.order - right.order)
  return [...unsaved, ...saved.map(item => item.entry)]
}

/** 根据拖拽源键、目标键及落点前后位置，计算项目内最新的完整会话键序列；无位移时返回 `null`。 */
export function reorderMixedEntryKeys(
  entries: readonly MixedProjectEntry[],
  draggedKey: string,
  targetKey: string,
  placement: 'before' | 'after',
): readonly string[] | null {
  const keys = entries.map(mixedEntryOrderKey)
  const fromIndex = keys.indexOf(draggedKey)
  const originalTargetIndex = keys.indexOf(targetKey)
  if (fromIndex === -1 || originalTargetIndex === -1 || fromIndex === originalTargetIndex) {
    return null
  }
  const next = keys.filter(key => key !== draggedKey)
  const targetIndex = next.indexOf(targetKey)
  if (targetIndex === -1) return null
  const insertAt = placement === 'after' ? targetIndex + 1 : targetIndex
  next.splice(insertAt, 0, draggedKey)
  if (next.every((key, index) => key === keys[index])) return null
  return next
}

/** 将临时活动态 ACP 排序键迁移为稳定远端键（保留顺序并去重）。 */
export function migrateManualOrderKeys(
  orderMap: Readonly<Record<string, readonly string[]>>,
  migrations: readonly { readonly fromKey: string; readonly toKey: string }[],
): Readonly<Record<string, readonly string[]>> {
  let changed = false
  const updated: Record<string, readonly string[]> = {}
  for (const [projectId, keys] of Object.entries(orderMap)) {
    let nextKeys = keys
    for (const { fromKey, toKey } of migrations) {
      if (!nextKeys.includes(fromKey)) continue
      changed = true
      const seen = new Set<string>()
      nextKeys = nextKeys
        .map(key => (key === fromKey ? toKey : key))
        .filter(key => {
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
    }
    updated[projectId] = nextKeys
  }
  return changed ? updated : orderMap
}

/** 查找新混排顺序中紧跟指定键之后的原生会话 ID，用于同步 Durable Workspace 持久化顺序。 */
export function resolveNextNativeSessionId(
  orderedKeys: readonly string[],
  draggedKey: string,
): string | undefined {
  const startIndex = orderedKeys.indexOf(draggedKey)
  if (startIndex === -1) return undefined
  for (let index = startIndex + 1; index < orderedKeys.length; index += 1) {
    const key = orderedKeys[index]!
    if (key.startsWith('native:')) return key.slice('native:'.length)
  }
  return undefined
}
