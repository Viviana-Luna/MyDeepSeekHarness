/**
 * 原生会话顶部标签的本地持久化与刷新恢复纯函数模块：
 * - 将已打开的原生会话标签列表与当前选中会话合并为单条紧凑记录（`mydsh:session-tabs`）持久化；
 * - 施加数量上限、过滤未命名空白新会话并做写前比对去重，避免高频同步写入阻塞主线程；
 * - 刷新初始化时仅恢复标签元数据与选中会话（其余标签保持惰性，不触发额外历史拉取），
 *   同时自动捞回仍在后台运行的原生会话，保证其与后台活跃 ACP 标签一致可见。
 * 运行在 renderer；无后台订阅，存储读写失败时安全降级。
 */

import { isUntitledBlankSession, type SessionSummary } from './session.ts'

/** 原生会话已打开标签与当前选中态的本地存储键名。 */
export const SESSION_TABS_STORAGE_KEY = 'mydsh:session-tabs'

/** 单个窗口最多持久化的原生会话标签数量，控制内存占用与单次序列化体积。 */
export const MAX_PERSISTED_OPENED_SESSION_IDS = 32

const MAX_SESSION_ID_LENGTH = 512

/** 原生会话标签持久化所需的最小同步存储接口。 */
export interface SessionTabsStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** 持久化的原生会话标签状态快照。 */
export interface PersistedSessionTabsState {
  readonly openedSessionIds: readonly string[]
  readonly selectedSessionId: string | null
}

/** 从本地存储读取的结果，同时保留原始序列化文本供写前比对去重。 */
export interface ReadPersistedSessionTabsResult {
  readonly state: PersistedSessionTabsState
  readonly raw: string
}

/** 刷新初始化恢复原生会话标签所需的输入上下文。 */
export interface ResolveRestoredSessionTabsInput {
  readonly persisted: PersistedSessionTabsState | null
  readonly sessions: readonly SessionSummary[]
  readonly focusedSessions: readonly SessionSummary[]
  readonly orphanSessions: readonly SessionSummary[]
  readonly selectedProjectId: string | null
  readonly currentSelectedSessionId: string | null
  readonly currentOpenedSessionIds: readonly string[]
  readonly newSessionProjectId: string | null
  readonly sessionTabsInitialized: boolean
}

/** 刷新初始化恢复后的原生会话标签与选中结果。 */
export interface RestoredSessionTabsResult {
  readonly openedSessionIds: readonly string[]
  readonly selectedSessionId: string | null
  readonly newSessionProjectId: string | null
}

function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= MAX_SESSION_ID_LENGTH
}

function capSessionIds(options: {
  readonly ids: readonly string[]
  readonly pinnedIds: ReadonlySet<string>
  readonly limit: number
}): string[] {
  const { ids, pinnedIds, limit } = options
  if (ids.length <= limit) return [...ids]
  const kept: string[] = []
  const protectedIds = new Set<string>()
  for (const id of ids) {
    if (pinnedIds.has(id)) protectedIds.add(id)
  }
  const extraBudget = Math.max(0, limit - protectedIds.size)
  let extraUsed = 0
  for (const id of ids) {
    if (protectedIds.has(id)) {
      kept.push(id)
      continue
    }
    if (extraUsed < extraBudget) {
      kept.push(id)
      extraUsed += 1
    }
  }
  return kept
}

function normalizeStoredOpenedIds(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isValidSessionId(item)) return null
    if (seen.has(item)) continue
    seen.add(item)
    result.push(item)
    if (result.length >= MAX_PERSISTED_OPENED_SESSION_IDS) break
  }
  return result
}

/**
 * 从本地存储读取原生会话标签快照；缺失、损坏或存储不可用时返回 null。
 */
export function readPersistedSessionTabs(
  storage: SessionTabsStorage,
): ReadPersistedSessionTabsResult | null {
  try {
    const raw = storage.getItem(SESSION_TABS_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    const openedSessionIds = normalizeStoredOpenedIds(record.openedSessionIds)
    if (openedSessionIds === null) return null
    const selectedRaw = record.selectedSessionId
    if (selectedRaw !== null && !isValidSessionId(selectedRaw)) return null
    return {
      state: {
        openedSessionIds,
        selectedSessionId: selectedRaw,
      },
      raw,
    }
  } catch {
    return null
  }
}

/**
 * 将当前原生会话标签与选中态序列化为紧凑 JSON，自动过滤未命名空白新会话并受上限约束。
 */
export function serializePersistedSessionTabs(input: {
  readonly openedSessionIds: readonly string[]
  readonly selectedSessionId: string | null
  readonly sessions: readonly SessionSummary[]
}): string {
  const { openedSessionIds, selectedSessionId, sessions } = input
  const sessionsById = new Map<string, SessionSummary>()
  for (const session of sessions) sessionsById.set(session.sessionId, session)

  const filtered: string[] = []
  const seen = new Set<string>()
  const protectedIds = new Set<string>()
  for (const id of openedSessionIds) {
    if (!isValidSessionId(id) || seen.has(id)) continue
    const session = sessionsById.get(id)
    if (session === undefined) continue
    // 未发首条消息的空白新会话不占用持久化标签槽位，避免刷新后累积无意义的空标签。
    if (isUntitledBlankSession(session) && !session.running) continue
    seen.add(id)
    filtered.push(id)
    if (session.running || id === selectedSessionId) protectedIds.add(id)
  }

  const normalizedSelected =
    selectedSessionId !== null && sessionsById.has(selectedSessionId) ? selectedSessionId : null
  const capped = capSessionIds({
    ids: filtered,
    pinnedIds: protectedIds,
    limit: MAX_PERSISTED_OPENED_SESSION_IDS,
  })
  return JSON.stringify({
    openedSessionIds: capped,
    selectedSessionId: normalizedSelected,
  })
}

/**
 * 写前比对去重并持久化原生会话标签；序列化文本未变化时直接跳过同步存储写入。
 */
export function persistSessionTabsRaw(
  storage: SessionTabsStorage,
  serialized: string,
  previousRaw: string | null,
): string {
  if (serialized === previousRaw) return previousRaw
  try {
    storage.setItem(SESSION_TABS_STORAGE_KEY, serialized)
  } catch {
    // localStorage 不可写或配额受限时静默保留内存态，不中断会话交互。
  }
  return serialized
}

function resolveFallbackSelectedSessionId(input: {
  readonly persistedOpenedIds: readonly string[]
  readonly focusedSessions: readonly SessionSummary[]
}): string | null {
  const { persistedOpenedIds, focusedSessions } = input
  if (focusedSessions.length === 0) return null
  const persistedSet = new Set(persistedOpenedIds)
  const openedInProject = focusedSessions.find(session => persistedSet.has(session.sessionId))
  if (openedInProject !== undefined) return openedInProject.sessionId
  const runningInProject = focusedSessions.find(session => session.running)
  if (runningInProject !== undefined) return runningInProject.sessionId
  return focusedSessions[0]?.sessionId ?? null
}

function resolveInitialSelectedSession(input: {
  readonly persisted: PersistedSessionTabsState | null
  readonly focusedSessions: readonly SessionSummary[]
  readonly focusedIds: ReadonlySet<string>
  readonly orphanIds: ReadonlySet<string>
  readonly selectedProjectId: string | null
  readonly currentSelectedSessionId: string | null
  readonly newSessionProjectId: string | null
  readonly sessionTabsInitialized: boolean
}): { readonly selectedSessionId: string | null; readonly newSessionProjectId: string | null } {
  const {
    persisted,
    focusedSessions,
    focusedIds,
    orphanIds,
    selectedProjectId,
    currentSelectedSessionId,
    newSessionProjectId,
    sessionTabsInitialized,
  } = input
  if (newSessionProjectId !== null) {
    return { selectedSessionId: null, newSessionProjectId }
  }
  if (
    currentSelectedSessionId !== null &&
    (focusedIds.has(currentSelectedSessionId) || orphanIds.has(currentSelectedSessionId))
  ) {
    return { selectedSessionId: currentSelectedSessionId, newSessionProjectId: null }
  }
  if (persisted !== null) {
    const remembered = persisted.selectedSessionId
    if (remembered === null) {
      return {
        selectedSessionId: null,
        newSessionProjectId: selectedProjectId,
      }
    }
    if (focusedIds.has(remembered) || orphanIds.has(remembered)) {
      return { selectedSessionId: remembered, newSessionProjectId: null }
    }
    return {
      selectedSessionId: resolveFallbackSelectedSessionId({
        persistedOpenedIds: persisted.openedSessionIds,
        focusedSessions,
      }),
      newSessionProjectId: null,
    }
  }
  if (currentSelectedSessionId !== null || !sessionTabsInitialized) {
    return {
      selectedSessionId: focusedSessions[0]?.sessionId ?? null,
      newSessionProjectId: null,
    }
  }
  return { selectedSessionId: null, newSessionProjectId: null }
}

/**
 * 结合持久化记录、当前项目会话列表与后台运行中会话，计算刷新初始化时的原生会话标签与选中态。
 * 仅用于首轮会话列表就绪时的恢复；后台仍在运行的原生会话无论是否已有持久化记录都会自动恢复入栏。
 */
export function resolveRestoredSessionTabs(
  input: ResolveRestoredSessionTabsInput,
): RestoredSessionTabsResult {
  const {
    persisted,
    sessions,
    focusedSessions,
    orphanSessions,
    selectedProjectId,
    currentSelectedSessionId,
    currentOpenedSessionIds,
    newSessionProjectId,
    sessionTabsInitialized,
  } = input
  const validIds = new Set<string>()
  const runningIds = new Set<string>()
  for (const session of sessions) {
    validIds.add(session.sessionId)
    if (session.running) runningIds.add(session.sessionId)
  }
  const focusedIds = new Set(focusedSessions.map(session => session.sessionId))
  const orphanIds = new Set(orphanSessions.map(session => session.sessionId))

  const selection = resolveInitialSelectedSession({
    persisted,
    focusedSessions,
    focusedIds,
    orphanIds,
    selectedProjectId,
    currentSelectedSessionId,
    newSessionProjectId,
    sessionTabsInitialized,
  })

  const opened: string[] = []
  const seen = new Set<string>()
  const pushValid = (id: string | null | undefined) => {
    if (!id || !validIds.has(id) || seen.has(id)) return
    seen.add(id)
    opened.push(id)
  }

  for (const id of persisted?.openedSessionIds ?? []) pushValid(id)
  for (const id of currentOpenedSessionIds) pushValid(id)
  pushValid(selection.selectedSessionId)
  for (const session of sessions) {
    if (session.running) pushValid(session.sessionId)
  }

  const protectedIds = new Set<string>(runningIds)
  if (selection.selectedSessionId !== null) protectedIds.add(selection.selectedSessionId)

  return {
    openedSessionIds: capSessionIds({
      ids: opened,
      pinnedIds: protectedIds,
      limit: MAX_PERSISTED_OPENED_SESSION_IDS,
    }),
    selectedSessionId: selection.selectedSessionId,
    newSessionProjectId: selection.newSessionProjectId,
  }
}
