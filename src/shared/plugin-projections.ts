/**
 * 插件扩展投影的有界 JSON 校验与按会话隔离的内存缓存。
 *
 * 在主进程事件流与 renderer 工作台间共享，用于约束第三方/扩展插件推送的投影键值对体积，
 * 避免无界数据或原型污染拖垮界面；缓存实例生命周期归属于各自宿主，由 `clear()` / `delete()` 释放。
 */
import { isRecord } from './validation.ts'

/** 允许在插件投影中传输的纯 JSON 值类型。 */
export type ProjectionJson =
  | null
  | boolean
  | number
  | string
  | readonly ProjectionJson[]
  | { readonly [key: string]: ProjectionJson }

/** 单个投影键的值序列化后允许的最大 UTF-8 字节数（128 KiB）。 */
export const PROJECTION_VALUE_MAX_BYTES = 128 * 1024

/** 单个会话所有插件投影累计允许的最大 UTF-8 字节数（1 MiB）。 */
export const PROJECTION_SESSION_MAX_BYTES = 1024 * 1024

/** 单个会话最多保留的插件投影键数量。 */
export const PROJECTION_MAX_KEYS = 128

/** 单次全量快照或增量补丁形式的插件投影变更载荷。 */
export interface PluginProjectionChange {
  readonly kind: 'snapshot' | 'patch'
  readonly asOfSeq: number
  readonly values: Readonly<Record<string, ProjectionJson>>
  readonly omitted: number
}

/** 面向前端只读消费的某会话当前插件投影合并快照。 */
export interface PluginProjectionSnapshot {
  readonly asOfSeq: number
  readonly values: Readonly<Record<string, ProjectionJson>>
  readonly omitted: number
}

const TOTAL_CACHE_MAX_BYTES = 8 * 1024 * 1024
const MAX_CACHED_SESSIONS = 256
const MAX_OMITTED_COUNT = 1_000_000
const MAX_KEY_LENGTH = 160
const MAX_JSON_NODES = 8_192
const MAX_JSON_DEPTH = 24
const DEDICATED_PROJECTION_KEYS: ReadonlySet<string> = new Set([
  'title',
  'modelSelection',
  'permissions',
  'inbox',
])
const utf8Encoder = new TextEncoder()

interface CachedProjectionEntry {
  readonly value: ProjectionJson
  readonly seq: number
  readonly bytes: number
}

interface SessionProjectionBucket {
  baseline: number
  readonly values: Map<string, CachedProjectionEntry>
  bytes: number
  omitted: number
}

/**
 * 判断投影键是否属于核心专用通道（title / modelSelection / permissions / inbox），
 * 专用投影不进入通用插件键值容器。
 */
export function isDedicatedProjection(key: string): boolean {
  return DEDICATED_PROJECTION_KEYS.has(key)
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function validateJsonTree(node: unknown, depth: number, budget: { remaining: number }): boolean {
  budget.remaining -= 1
  if (budget.remaining < 0 || depth > MAX_JSON_DEPTH) return false
  if (node === null || typeof node === 'boolean') return true
  if (typeof node === 'number') return Number.isFinite(node)
  if (typeof node === 'string') return node.length <= PROJECTION_VALUE_MAX_BYTES
  if (Array.isArray(node)) {
    if (node.length > MAX_JSON_NODES) return false
    return node.every(child => validateJsonTree(child, depth + 1, budget))
  }
  if (!isPlainJsonObject(node)) return false
  for (const [key, child] of Object.entries(node)) {
    if (key.length > PROJECTION_VALUE_MAX_BYTES) return false
    if (!validateJsonTree(child, depth + 1, budget)) return false
  }
  return true
}

function measureProjectionValueBytes(value: unknown): number | null {
  if (!validateJsonTree(value, 0, { remaining: MAX_JSON_NODES })) return null
  try {
    const encoded = utf8Encoder.encode(JSON.stringify(value))
    return encoded.byteLength <= PROJECTION_VALUE_MAX_BYTES ? encoded.byteLength : null
  } catch {
    return null
  }
}

function isValidProjectionKey(key: string): boolean {
  if (key.length === 0 || key.length > MAX_KEY_LENGTH) return false
  for (let index = 0; index < key.length; index += 1) {
    if (key.charCodeAt(index) < 32) return false
  }
  return true
}

function clampOmitted(count: number): number {
  return Math.min(count, MAX_OMITTED_COUNT)
}

function measureEntryBytes(key: string, value: unknown): number | null {
  const valueBytes = measureProjectionValueBytes(value)
  if (valueBytes === null) return null
  return valueBytes + utf8Encoder.encode(key).byteLength
}

/**
 * 解析并裁剪未知插件投影变更：过滤核心专用键、剔除超限或非法 JSON 项并累计 omitted 计数。
 * 输入顶层结构或序号不合法时返回 null。
 */
export function parsePluginProjectionChange(input: unknown): PluginProjectionChange | null {
  if (!isRecord(input)) return null
  if (input.kind !== 'snapshot' && input.kind !== 'patch') return null
  const minSeq = input.kind === 'snapshot' ? -1 : 0
  if (
    typeof input.asOfSeq !== 'number' ||
    !Number.isSafeInteger(input.asOfSeq) ||
    input.asOfSeq < minSeq
  ) {
    return null
  }
  if (!isRecord(input.values)) return null

  // 使用无原型字典承载任意插件键，避免 `__proto__` 等特殊键污染对象原型链。
  const values = Object.create(null) as Record<string, ProjectionJson>
  let omitted =
    typeof input.omitted === 'number' && Number.isSafeInteger(input.omitted) && input.omitted >= 0
      ? clampOmitted(input.omitted)
      : 0
  let totalBytes = 0
  let keptKeys = 0

  for (const [key, rawValue] of Object.entries(input.values)) {
    if (isDedicatedProjection(key)) continue
    const entryBytes = isValidProjectionKey(key) ? measureEntryBytes(key, rawValue) : null
    if (
      entryBytes === null ||
      keptKeys >= PROJECTION_MAX_KEYS ||
      totalBytes + entryBytes > PROJECTION_SESSION_MAX_BYTES
    ) {
      omitted = clampOmitted(omitted + 1)
      continue
    }
    values[key] = rawValue as ProjectionJson
    totalBytes += entryBytes
    keptKeys += 1
  }

  return {
    kind: input.kind,
    asOfSeq: input.asOfSeq,
    values,
    omitted,
  }
}

/**
 * 按会话维护插件扩展投影的有界内存缓存。
 * 支持乱序快照与增量补丁合并：基线快照会淘汰不晚于该序号的旧键，同时保留更晚到达的增量键。
 */
export class PluginProjectionCache {
  private readonly sessions = new Map<string, SessionProjectionBucket>()
  private totalBytes = 0

  /** 清空全部会话缓存并归零总字节统计。 */
  clear(): void {
    this.sessions.clear()
    this.totalBytes = 0
  }

  /** 移除指定会话的缓存并扣减其占用的总字节配额。 */
  delete(sessionId: string): void {
    const existing = this.sessions.get(sessionId)
    if (existing === undefined) return
    this.totalBytes -= existing.bytes
    this.sessions.delete(sessionId)
  }

  private getOrCreateBucket(sessionId: string): SessionProjectionBucket | null {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) return existing
    if (this.sessions.size >= MAX_CACHED_SESSIONS) return null
    const created: SessionProjectionBucket = {
      baseline: -2,
      values: new Map(),
      bytes: 0,
      omitted: 0,
    }
    this.sessions.set(sessionId, created)
    return created
  }

  private applySnapshotBaseline(
    bucket: SessionProjectionBucket,
    change: PluginProjectionChange,
  ): void {
    for (const [key, entry] of bucket.values) {
      if (entry.seq > change.asOfSeq) continue
      bucket.values.delete(key)
      bucket.bytes -= entry.bytes
      this.totalBytes -= entry.bytes
    }
    bucket.baseline = change.asOfSeq
    bucket.omitted = change.omitted
  }

  private applyEntry(
    bucket: SessionProjectionBucket,
    key: string,
    value: ProjectionJson,
    seq: number,
  ): boolean {
    const previous = bucket.values.get(key)
    if (previous !== undefined && previous.seq >= seq) return false
    const nextBytes = measureEntryBytes(key, value)
    const delta = (nextBytes ?? 0) - (previous?.bytes ?? 0)
    const exceedsKeyLimit = previous === undefined && bucket.values.size >= PROJECTION_MAX_KEYS
    const exceedsBudget =
      nextBytes === null ||
      exceedsKeyLimit ||
      bucket.bytes + delta > PROJECTION_SESSION_MAX_BYTES ||
      this.totalBytes + delta > TOTAL_CACHE_MAX_BYTES
    if (exceedsBudget) {
      bucket.omitted = clampOmitted(bucket.omitted + 1)
      return true
    }
    bucket.values.set(key, { value, seq, bytes: nextBytes })
    bucket.bytes += delta
    this.totalBytes += delta
    return true
  }

  /** 将一次快照或增量变更合入指定会话缓存，返回是否产生了可见状态变动。 */
  apply(sessionId: string, change: PluginProjectionChange): boolean {
    const bucket = this.getOrCreateBucket(sessionId)
    if (bucket === null) return false
    if (
      change.asOfSeq < bucket.baseline ||
      (change.kind === 'patch' && change.asOfSeq <= bucket.baseline)
    ) {
      return false
    }

    let changed = change.kind === 'snapshot' || change.omitted > 0
    if (change.kind === 'snapshot') {
      this.applySnapshotBaseline(bucket, change)
    } else {
      bucket.omitted = clampOmitted(bucket.omitted + change.omitted)
    }

    for (const [key, value] of Object.entries(change.values)) {
      if (this.applyEntry(bucket, key, value, change.asOfSeq)) {
        changed = true
      }
    }
    return changed
  }

  /** 读取指定会话当前的合并快照；尚无记录时返回 undefined。 */
  read(sessionId: string): PluginProjectionSnapshot | undefined {
    const bucket = this.sessions.get(sessionId)
    if (bucket === undefined) return undefined
    let latestSeq = bucket.baseline
    const entries: Array<[string, ProjectionJson]> = []
    for (const [key, entry] of bucket.values) {
      if (entry.seq > latestSeq) latestSeq = entry.seq
      entries.push([key, entry.value])
    }
    return {
      asOfSeq: latestSeq,
      values: Object.fromEntries(entries),
      omitted: bucket.omitted,
    }
  }
}
