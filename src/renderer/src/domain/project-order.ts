/**
 * 项目选择器排序规则、活跃信号聚合与手动顺序本地持久化纯领域模块：运行在 renderer。
 * 不依赖 DOM 或 Electron 句柄；仅在显式读写本地存储时访问调用方传入的 Storage 接口。
 */
import type { DesktopSessionActivity } from '../../../shared/notifications.ts'
import {
  DEFAULT_DESKTOP_PROJECT_SORT_MODE,
  type DesktopProjectSortMode,
} from '../../../shared/projects.ts'

export { DEFAULT_DESKTOP_PROJECT_SORT_MODE, type DesktopProjectSortMode }
import type { DesktopPendingInteraction } from '../../../shared/session-live.ts'
import type { AcpLiveSessionMeta } from '../features/acp/acp-session-store.ts'
import type { AcpHistorySessionItem } from '../features/acp/acp-types.ts'
import {
  projectContainsPath,
  sessionsForProject,
  WORK_PROJECT_ID,
  type ProjectSummary,
} from './project.ts'
import type { SessionSummary } from './session.ts'

/** 本地存储各项目最近操作时间戳的键名。 */
export const PROJECT_ACTIVITY_STORAGE_KEY = 'mydsh:project-activity-timestamps'

/** 本地存储非受管工作区回退手动项目顺序的键名。 */
export const PROJECT_MANUAL_ORDER_STORAGE_KEY = 'mydsh:project-manual-order'

const MAX_STORED_PROJECTS = 500
const MAX_ID_LENGTH = 512

/** 项目排序规则展示元信息。 */
export interface ProjectSortModeOption {
  readonly value: DesktopProjectSortMode
  readonly label: string
  readonly shortLabel: string
  readonly description: string
}

/** 供设置中心与项目选择器展示的全部可选排序规则清单。 */
export const PROJECT_SORT_MODE_OPTIONS: readonly ProjectSortModeOption[] = [
  {
    value: 'recent',
    label: '最近操作优先',
    shortLabel: '最近操作',
    description: '最近有对话、切换、文件或终端操作的项目排在前面，尚未操作的项目排在后面。',
  },
  {
    value: 'active',
    label: '活跃状态优先',
    shortLabel: '活跃优先',
    description: '有待确认、运行中、出错或未读回复的项目置顶，其余项目按最近操作排列。',
  },
  {
    value: 'manual',
    label: '手动排序',
    shortLabel: '手动排序',
    description: '完全遵循你在项目选择器或项目管理列表中拖拽调整的顺序。',
  },
  {
    value: 'name',
    label: '按名称排序（A–Z）',
    shortLabel: '按名称',
    description: '按项目名称自然顺序升序排列。',
  },
  {
    value: 'created',
    label: '按创建时间',
    shortLabel: '按创建',
    description: '最新创建的项目排在前面。',
  },
]

/** 单个项目的排序活跃信号（最近操作时间戳与实时状态计数）。 */
export interface ProjectSortSignal {
  readonly operatedAt: number
  readonly pendingCount: number
  readonly runningCount: number
  readonly errorCount: number
  readonly unreadCount: number
}

/** 按排序规则值查找展示元信息；未知值回退至默认规则。 */
export function projectSortModeOption(
  mode: DesktopProjectSortMode | undefined,
): ProjectSortModeOption {
  const target = mode ?? DEFAULT_DESKTOP_PROJECT_SORT_MODE
  return (
    PROJECT_SORT_MODE_OPTIONS.find(item => item.value === target) ?? PROJECT_SORT_MODE_OPTIONS[0]!
  )
}

/** 返回排序规则的简短标签（供项目选择器标题栏展示）。 */
export function projectSortModeShortLabel(mode: DesktopProjectSortMode | undefined): string {
  return projectSortModeOption(mode).shortLabel
}

function isValidProjectId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    value !== WORK_PROJECT_ID
  )
}

function isPositiveTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** 读取本地记录的各项目最近操作时间戳；解析异常时安全返回空映射。 */
export function readProjectActivityTimestamps(
  storage: Pick<Storage, 'getItem'> | null | undefined,
): Readonly<Record<string, number>> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(PROJECT_ACTIVITY_STORAGE_KEY)
    if (!raw || !raw.trim()) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const entries: [string, number][] = []
    for (const [id, value] of Object.entries(parsed)) {
      if (!isValidProjectId(id) || !isPositiveTimestamp(value)) continue
      entries.push([id, Math.floor(value)])
    }
    entries.sort((left, right) => right[1] - left[1])
    return Object.fromEntries(entries.slice(0, MAX_STORED_PROJECTS))
  } catch {
    return {}
  }
}

/** 将项目最近操作时间戳映射写入本地存储；存储不可写时静默降级。 */
export function persistProjectActivityTimestamps(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  timestamps: Readonly<Record<string, number>>,
): void {
  if (!storage) return
  try {
    storage.setItem(PROJECT_ACTIVITY_STORAGE_KEY, JSON.stringify(timestamps))
  } catch {
    /* 本地缓存不可写时保持内存状态，不中断交互。 */
  }
}

/**
 * 为指定代码项目记录一条不倒退的操作时间戳；超过上限时裁剪最旧记录。
 * 若传入 Work 空间、非法 ID 或时间戳未前进则返回原引用。
 */
export function recordProjectActivityTimestamp(
  current: Readonly<Record<string, number>>,
  projectId: string | null | undefined,
  timestamp: number,
): Readonly<Record<string, number>> {
  if (!isValidProjectId(projectId) || !isPositiveTimestamp(timestamp)) return current
  const normalized = Math.floor(timestamp)
  const previous = current[projectId] ?? 0
  if (previous >= normalized) return current
  const next: Record<string, number> = { ...current, [projectId]: normalized }
  const keys = Object.keys(next)
  if (keys.length <= MAX_STORED_PROJECTS) return next
  const trimmed = Object.entries(next)
    .toSorted((left, right) => right[1] - left[1])
    .slice(0, MAX_STORED_PROJECTS)
  return Object.fromEntries(trimmed)
}

/** 从操作时间戳映射中移除已删除的项目 ID；无变化时返回原引用。 */
export function removeProjectActivityTimestamp(
  current: Readonly<Record<string, number>>,
  projectId: string,
): Readonly<Record<string, number>> {
  if (!(projectId in current)) return current
  const next = { ...current }
  delete next[projectId]
  return next
}

/** 读取本地保存的非受管工作区回退手动项目顺序；解析异常时安全返回空数组。 */
export function readProjectManualOrder(
  storage: Pick<Storage, 'getItem'> | null | undefined,
): readonly string[] {
  if (!storage) return []
  try {
    const raw = storage.getItem(PROJECT_MANUAL_ORDER_STORAGE_KEY)
    if (!raw || !raw.trim()) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const result: string[] = []
    for (const item of parsed) {
      if (!isValidProjectId(item) || seen.has(item)) continue
      seen.add(item)
      result.push(item)
      if (result.length >= MAX_STORED_PROJECTS) break
    }
    return result
  } catch {
    return []
  }
}

/** 将项目手动排序序列写入本地存储；存储不可写时静默降级。 */
export function persistProjectManualOrder(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  orderedIds: readonly string[],
): void {
  if (!storage) return
  try {
    storage.setItem(PROJECT_MANUAL_ORDER_STORAGE_KEY, JSON.stringify(orderedIds))
  } catch {
    /* 本地缓存不可写时保持内存状态，不中断交互。 */
  }
}

/** 从本地手动排序序列中移除已删除项目 ID；无变化时返回原引用。 */
export function removeProjectFromManualOrder(
  current: readonly string[],
  projectId: string,
): readonly string[] {
  if (!current.includes(projectId)) return current
  return current.filter(id => id !== projectId)
}

function accumulateNativeSignals(options: {
  readonly project: ProjectSummary
  readonly sessions: readonly SessionSummary[]
  readonly unreadSet: ReadonlySet<string>
  readonly awaitingSet: ReadonlySet<string>
  readonly pendingInteractionsBySession: Readonly<
    Record<string, readonly DesktopPendingInteraction[]>
  >
  readonly nativeActivities: Readonly<Record<string, DesktopSessionActivity>>
}): ProjectSortSignal {
  const {
    project,
    sessions,
    unreadSet,
    awaitingSet,
    pendingInteractionsBySession,
    nativeActivities,
  } = options
  let operatedAt = project.latestSessionActivity ?? 0
  let pendingCount = 0
  let runningCount = 0
  let errorCount = 0
  let unreadCount = 0
  for (const session of sessionsForProject(sessions, project)) {
    const activity = nativeActivities[session.sessionId]
    if (!session.blank && session.updatedAt > operatedAt) operatedAt = session.updatedAt
    if (activity !== undefined && activity.updatedAt > operatedAt) operatedAt = activity.updatedAt
    const interactions = pendingInteractionsBySession[session.sessionId] ?? []
    if (interactions.some(item => item.kind === 'approval' || item.kind === 'question')) {
      pendingCount += 1
    } else if (session.running || awaitingSet.has(session.sessionId)) {
      runningCount += 1
    } else if (activity?.phase === 'error') {
      errorCount += 1
    } else if (unreadSet.has(session.sessionId)) {
      unreadCount += 1
    }
  }
  return { operatedAt, pendingCount, runningCount, errorCount, unreadCount }
}

/**
 * 为代码项目列表聚合最近操作时间戳与活跃状态计数：
 * 综合非空原生会话时间、实时活动时间、ACP 活动与历史会话时间以及本地记录的用户主动操作时间。
 */
export function buildProjectSortSignals(options: {
  readonly projects: readonly ProjectSummary[]
  readonly sessions?: readonly SessionSummary[] | undefined
  readonly unreadSessionIds?: readonly string[] | undefined
  readonly awaitingResponseSessionIds?: readonly string[] | undefined
  readonly pendingInteractionsBySession?:
    Readonly<Record<string, readonly DesktopPendingInteraction[]>> | undefined
  readonly nativeActivities?: Readonly<Record<string, DesktopSessionActivity>> | undefined
  readonly acpLiveSessions?: readonly AcpLiveSessionMeta[] | undefined
  readonly acpHistorySessions?:
    readonly Pick<AcpHistorySessionItem, 'projectId' | 'cwd' | 'updatedAt'>[] | undefined
  readonly projectActivityTimestamps?: Readonly<Record<string, number>> | undefined
}): Readonly<Record<string, ProjectSortSignal>> {
  const sessions = options.sessions ?? []
  const unreadSet = new Set(options.unreadSessionIds ?? [])
  const awaitingSet = new Set(options.awaitingResponseSessionIds ?? [])
  const pendingBySession = options.pendingInteractionsBySession ?? {}
  const nativeActivities = options.nativeActivities ?? {}
  const acpLive = options.acpLiveSessions ?? []
  const acpHistory = options.acpHistorySessions ?? []
  const recorded = options.projectActivityTimestamps ?? {}
  const result: Record<string, ProjectSortSignal> = {}

  for (const project of options.projects) {
    const native = accumulateNativeSignals({
      project,
      sessions,
      unreadSet,
      awaitingSet,
      pendingInteractionsBySession: pendingBySession,
      nativeActivities,
    })
    let operatedAt = Math.max(native.operatedAt, recorded[project.id] ?? 0)
    let pendingCount = native.pendingCount
    let runningCount = native.runningCount
    let errorCount = native.errorCount
    let unreadCount = native.unreadCount

    for (const meta of acpLive) {
      if (meta.projectId !== project.id) continue
      if (meta.updatedAt > operatedAt) operatedAt = meta.updatedAt
      if (meta.firstPendingPermission !== undefined || (meta.pendingInteractionCount ?? 0) > 0) {
        pendingCount += 1
      } else if (meta.running && meta.status !== 'starting') {
        runningCount += 1
      } else if (meta.status === 'error') {
        errorCount += 1
      } else if (meta.unread) {
        unreadCount += 1
      }
    }
    for (const item of acpHistory) {
      const hasExplicitProjectId =
        typeof item.projectId === 'string' &&
        item.projectId !== '' &&
        item.projectId !== 'unassigned'
      const matched = hasExplicitProjectId
        ? item.projectId === project.id
        : typeof item.cwd === 'string' && projectContainsPath(project, item.cwd)
      if (matched && item.updatedAt > operatedAt) {
        operatedAt = item.updatedAt
      }
    }
    if (operatedAt === 0 && (pendingCount > 0 || runningCount > 0 || unreadCount > 0)) {
      operatedAt = 1
    }
    result[project.id] = { operatedAt, pendingCount, runningCount, errorCount, unreadCount }
  }
  return result
}

function buildManualRankMap(
  projects: readonly ProjectSummary[],
  fallbackManualOrder: readonly string[] | undefined,
): ReadonlyMap<string, number> {
  const hasManagedOrder = projects.some(project => project.managedProjectId !== undefined)
  if (hasManagedOrder || !fallbackManualOrder || fallbackManualOrder.length === 0) {
    return new Map(projects.map((project, index) => [project.id, index]))
  }
  const rank = new Map<string, number>()
  let cursor = 0
  for (const id of fallbackManualOrder) {
    if (!rank.has(id)) {
      rank.set(id, cursor)
      cursor += 1
    }
  }
  for (const project of projects) {
    if (!rank.has(project.id)) {
      rank.set(project.id, cursor)
      cursor += 1
    }
  }
  return rank
}

function activePriorityBucket(signal: ProjectSortSignal | undefined): number {
  if (signal === undefined) return 0
  if (signal.pendingCount > 0) return 4
  if (signal.runningCount > 0) return 3
  if (signal.errorCount > 0) return 2
  if (signal.unreadCount > 0) return 1
  return 0
}

function resolvedOperatedAt(
  project: ProjectSummary,
  signal: ProjectSortSignal | undefined,
): number {
  if (signal !== undefined) return signal.operatedAt
  return project.latestSessionActivity ?? 0
}

function compareByRecent(
  left: ProjectSummary,
  right: ProjectSummary,
  signals: Readonly<Record<string, ProjectSortSignal>>,
  manualRank: ReadonlyMap<string, number>,
): number {
  const leftOp = resolvedOperatedAt(left, signals[left.id])
  const rightOp = resolvedOperatedAt(right, signals[right.id])
  const leftHasOp = leftOp > 0 ? 1 : 0
  const rightHasOp = rightOp > 0 ? 1 : 0
  if (leftHasOp !== rightHasOp) return rightHasOp - leftHasOp
  if (rightOp !== leftOp) return rightOp - leftOp
  return (manualRank.get(left.id) ?? 0) - (manualRank.get(right.id) ?? 0)
}

/**
 * 按指定排序规则排列代码项目列表：
 * - `recent`：最近有操作的排在前面，未操作的排在后面，同级保持手动顺序；
 * - `active`：待确认 > 运行中 > 出错 > 未读置顶，其余按最近操作排列；
 * - `manual`：严格遵循手动拖拽保存顺序；
 * - `name`：按项目名称自然序升序排列；
 * - `created`：按项目创建时间倒序排列。
 */
export function sortProjects(options: {
  readonly projects: readonly ProjectSummary[]
  readonly mode?: DesktopProjectSortMode | undefined
  readonly signalsByProjectId?: Readonly<Record<string, ProjectSortSignal>> | undefined
  readonly fallbackManualOrder?: readonly string[] | undefined
}): ProjectSummary[] {
  const { projects, fallbackManualOrder } = options
  if (projects.length <= 1) return [...projects]
  const mode = options.mode ?? DEFAULT_DESKTOP_PROJECT_SORT_MODE
  const signals = options.signalsByProjectId ?? {}
  const manualRank = buildManualRankMap(projects, fallbackManualOrder)

  return [...projects].toSorted((left, right) => {
    if (mode === 'manual') {
      return (manualRank.get(left.id) ?? 0) - (manualRank.get(right.id) ?? 0)
    }
    if (mode === 'recent') {
      return compareByRecent(left, right, signals, manualRank)
    }
    if (mode === 'active') {
      const bucketDiff =
        activePriorityBucket(signals[right.id]) - activePriorityBucket(signals[left.id])
      if (bucketDiff !== 0) return bucketDiff
      return compareByRecent(left, right, signals, manualRank)
    }
    if (mode === 'name') {
      const nameDiff = left.name.localeCompare(right.name, 'zh-Hans-CN', {
        numeric: true,
        sensitivity: 'base',
      })
      if (nameDiff !== 0) return nameDiff
      return (manualRank.get(left.id) ?? 0) - (manualRank.get(right.id) ?? 0)
    }
    const createdDiff = (right.createdAt ?? 0) - (left.createdAt ?? 0)
    if (createdDiff !== 0) return createdDiff
    return (manualRank.get(left.id) ?? 0) - (manualRank.get(right.id) ?? 0)
  })
}

/** 根据拖拽源项目 ID、目标项目 ID 与落点前后计算新的项目顺序；无位移时返回 `null`。 */
export function reorderProjectIds(options: {
  readonly orderedIds: readonly string[]
  readonly draggedId: string
  readonly targetId: string
  readonly placement: 'before' | 'after'
}): readonly string[] | null {
  const { orderedIds, draggedId, targetId, placement } = options
  const fromIndex = orderedIds.indexOf(draggedId)
  const originalTargetIndex = orderedIds.indexOf(targetId)
  if (fromIndex === -1 || originalTargetIndex === -1 || fromIndex === originalTargetIndex) {
    return null
  }
  const remaining = orderedIds.filter(id => id !== draggedId)
  const targetIndex = remaining.indexOf(targetId)
  if (targetIndex === -1) return null
  const insertAt = placement === 'after' ? targetIndex + 1 : targetIndex
  const next = [...remaining.slice(0, insertAt), draggedId, ...remaining.slice(insertAt)]
  if (next.every((id, index) => id === orderedIds[index])) return null
  return next
}

/** 将指定项目沿当前可见顺序向上或向下移动一位（供键盘 `Alt + 上/下方向键` 调序）；越界返回 `null`。 */
export function moveProjectIdByOffset(
  orderedIds: readonly string[],
  projectId: string,
  delta: -1 | 1,
): readonly string[] | null {
  const index = orderedIds.indexOf(projectId)
  if (index === -1) return null
  const targetIndex = index + delta
  if (targetIndex < 0 || targetIndex >= orderedIds.length) return null
  const next = [...orderedIds]
  const [moved] = next.splice(index, 1)
  next.splice(targetIndex, 0, moved!)
  return next
}
