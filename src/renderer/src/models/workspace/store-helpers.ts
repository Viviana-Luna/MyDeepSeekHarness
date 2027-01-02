/**
 * 工作台 Store 纯辅助函数集：负责错误文案规范化、历史页合并与连续性校验、
 * 项目选择持久化读写、背景裁剪计算及初始快照与可变状态工厂。
 * 运行在 renderer；无网络、IPC 或全局副作用。
 */

import { PluginProjectionCache } from '../../../../shared/plugin-projections.ts'
import { EMPTY_DESKTOP_QUEUE_SNAPSHOT } from '../../../../shared/session-live.ts'
import {
  normalizeSessionEvents,
  type CanonicalSessionEvent,
} from '../../../../shared/session-projection.ts'
import { isRecord } from '../../../../shared/validation.ts'
import { readPanelLayout, type PanelLayoutStorage } from '../../domain/panel-layout.ts'
import {
  readProjectActivityTimestamps,
  readProjectManualOrder,
} from '../../domain/project-order.ts'
import { readPinnedSessionIds } from '../../domain/session-pins.ts'
import { readPersistedSessionTabs } from '../../domain/session-tabs.ts'
import type { DesktopSessionLogExportResult } from '../../platform/contracts.ts'
import { readActiveProjectPaths } from './spaces.ts'
import {
  EMPTY_COMMAND_DIRECTORY_STATE,
  PROJECT_STORAGE_KEY,
  type WorkspaceMutableState,
  type WorkspaceSnapshot,
} from './store-types.ts'

/**
 * 将未知错误转换为面向用户的简体中文提示，剥离 Electron IPC 与内部协议前缀。
 * 对已知的 API Key 缺失错误改写为指向 MyDSH 设置页的引导说明。
 */
export function formatStoreError(error: unknown): string {
  let raw = '桌面操作失败'
  if (error instanceof Error) {
    raw = error.message
  } else if (typeof error === 'string') {
    raw = error
  }
  const message = raw
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/u, '')
    .replace(/^(?:gateway|session)\/[\w-]+:\s*/u, '')
  // 移植层的技术诊断留在后台；界面将凭据缺失映射为 MyDSH 设置入口提示。
  if (/no API key for provider route/iu.test(message)) {
    return '当前模型尚未配置 API Key，请在“设置 → 模型”中配置对应提供商的凭据后重试。'
  }
  return message
}

/**
 * 校验并解析主进程返回的会话日志导出结果。
 * @throws 返回结构非法或文件名包含路径分隔符/空字符时抛出中文错误。
 */
export function parseSessionLogExportResult(value: unknown): DesktopSessionLogExportResult {
  if (!isRecord(value)) {
    throw new Error('主进程返回了无效的会话日志导出结果')
  }
  if (value.status === 'cancelled') return { status: 'cancelled' }
  const isSafeFileName =
    value.status === 'saved' &&
    typeof value.fileName === 'string' &&
    value.fileName.length > 0 &&
    value.fileName.length <= 255 &&
    !value.fileName.includes('/') &&
    !value.fileName.includes('\\') &&
    !value.fileName.includes(String.fromCharCode(0))
  if (isSafeFileName) {
    return { status: 'saved', fileName: value.fileName as string }
  }
  throw new Error('主进程返回了无效的会话日志导出结果')
}

/** 从创建会话的 Host 返回值中提取非空 sessionId。 */
export function extractCreatedSessionId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const sessionId = value.sessionId
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
}

/** 从本地存储读取上次选中的项目标识；读取异常或空值时返回 null。 */
export function readRememberedProjectId(storage: PanelLayoutStorage): string | null {
  try {
    const projectId = storage.getItem(PROJECT_STORAGE_KEY)
    return projectId === null || projectId === '' ? null : projectId
  } catch {
    return null
  }
}

/** 将当前选中的项目标识写入本地存储；存储不可用时静默降级为内存态。 */
export function persistSelectedProjectId(
  storage: PanelLayoutStorage,
  projectId: string | null,
): void {
  try {
    storage.setItem(PROJECT_STORAGE_KEY, projectId ?? '')
  } catch {
    // localStorage 不可用时仅保留当前窗口内的项目筛选状态。
  }
}

/** 判断会话历史页对象是否声明仍有更早的历史记录。 */
export function hasMoreHistory(value: unknown): boolean {
  return isRecord(value) && value.hasMore === true
}

/** 从会话历史页或摘要对象中提取原始投影字段容器。 */
export function extractRawProjections(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null
  if (isRecord(value.projections)) return value.projections
  return isRecord(value.values) ? value : null
}

/** 读取投影对象的合法 `asOfSeq` 水位；缺失或非法时返回 -1。 */
export function extractProjectionSeq(value: unknown): number {
  if (!isRecord(value)) return -1
  if (isRecord(value.projections)) return extractProjectionSeq(value.projections)
  if (
    typeof value.asOfSeq === 'number' &&
    Number.isSafeInteger(value.asOfSeq) &&
    value.asOfSeq >= -1
  ) {
    return value.asOfSeq
  }
  return -1
}

/** 将更早历史页前插至当前历史并按 seq 规范化去重，同时沿用更早页的 hasMore 标记。 */
export function mergeHistoryPages(current: unknown, older: unknown): unknown {
  const events = normalizeSessionEvents([
    ...normalizeSessionEvents(older),
    ...normalizeSessionEvents(current),
  ])
  const currentRecord = isRecord(current) ? { ...current } : {}
  // 合并后统一使用规范 events，防止旧结构 records 遮盖已前插的历史事件。
  delete currentRecord.records
  return {
    ...currentRecord,
    events,
    hasMore: hasMoreHistory(older),
  }
}

/** 将最新尾页与既有较早历史拼接，保持前缀不丢且以尾页覆盖重叠区间。 */
export function mergeHistoryTail(current: unknown, tail: unknown): unknown {
  const events = normalizeSessionEvents(tail)
  const firstSeq = events[0]?.seq
  const previous = normalizeSessionEvents(current)
  const canKeepOlder = firstSeq !== undefined && previous.some(event => event.seq >= firstSeq - 1)
  const older = canKeepOlder
    ? previous.filter(event => Number.isInteger(event.seq) && event.seq < firstSeq)
    : []
  const record = { ...(isRecord(current) ? current : {}), ...(isRecord(tail) ? tail : {}) }
  delete record.records
  return {
    ...record,
    events: [...older, ...events],
    hasMore: older.length > 0 ? hasMoreHistory(current) : hasMoreHistory(tail),
  }
}

/** 校验更早历史页的末条序号是否与当前窗口首条序号严格衔接，防止出现消息断层。 */
export function reachesCurrentHistoryHead(
  olderEvents: readonly CanonicalSessionEvent[],
  firstSeq: number,
): boolean {
  let maxOlderSeq = -1
  for (const event of olderEvents) {
    if (event.seq < firstSeq && event.seq > maxOlderSeq) {
      maxOlderSeq = event.seq
    }
  }
  return maxOlderSeq === firstSeq - 1
}

/** 按指定 ID 序列重排集合元素；未列出的既有元素保持相对顺序附在末尾。 */
export function reorderItemsByIds<T extends { readonly id: string }>(
  items: readonly T[],
  orderedIds: readonly string[],
): T[] {
  const byId = new Map(items.map(item => [item.id, item]))
  const seen = new Set<string>()
  const result: T[] = []
  for (const id of orderedIds) {
    const matched = byId.get(id)
    if (matched === undefined || seen.has(id)) continue
    seen.add(id)
    result.push(matched)
  }
  for (const item of items) {
    if (!seen.has(item.id)) result.push(item)
  }
  return result
}

/** 根据源图与目标画布宽高比计算居中无拉伸裁剪矩形。 */
export function computeCenteredBackgroundCrop(selection: {
  readonly sourceWidth: number
  readonly sourceHeight: number
  readonly targetAspectRatio: number
}): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } {
  const sourceAspectRatio = selection.sourceWidth / selection.sourceHeight
  if (sourceAspectRatio > selection.targetAspectRatio) {
    const width = selection.targetAspectRatio / sourceAspectRatio
    return { x: (1 - width) / 2, y: 0, width, height: 1 }
  }
  if (sourceAspectRatio < selection.targetAspectRatio) {
    const height = sourceAspectRatio / selection.targetAspectRatio
    return { x: 0, y: (1 - height) / 2, width: 1, height }
  }
  return { x: 0, y: 0, width: 1, height: 1 }
}

/** 判断规范会话事件是否属于有效用户/助手对话活动（排除插件注入的系统消息）。 */
export function isConversationActivityEvent(event: CanonicalSessionEvent): boolean {
  if (event.type === 'assistant/message' || event.type === 'assistant/chunk') return true
  if (event.type !== 'user/message') return false
  const source = isRecord(event.data) && isRecord(event.data.source) ? event.data.source : null
  return source?.kind !== 'plugin'
}

function createInitialSessionState(storage: PanelLayoutStorage) {
  return {
    sessions: [],
    projects: [],
    managedProjects: [],
    activePathsByProject: readActiveProjectPaths(storage),
    projectActivityTimestamps: readProjectActivityTimestamps(storage),
    projectManualOrder: readProjectManualOrder(storage),
    workWorkspacePath: null,
    workProject: null,
    orphanSessions: [],
    workspaces: [],
    workspaceCapability: 'checking' as const,
    selectedProjectId: null,
    selectedSessionId: null,
    fileModeWorkExplicit: false,
    lastCodeProjectId: null,
    openedSessionIds: [],
    unreadSessionIds: [],
    newSessionProjectId: null,
    activeAcpProjectId: null,
    newSessionDraft: '',
    history: null,
    liveEvents: [],
    sessionQueue: EMPTY_DESKTOP_QUEUE_SNAPSHOT,
    pendingInteractions: [],
    pendingInteractionsBySession: {},
    loadingSessions: false,
    loadingHistory: false,
    loadingOlderHistory: false,
    historyHasMore: false,
    creatingSession: false,
    sendingNewSession: false,
    sendingMessage: false,
    awaitingResponseSessionIds: [],
    pinnedSessionIds: readPinnedSessionIds(storage),
    archivedSessionIds: [],
    archivedSessions: [],
    archivingSessionIds: [],
    sessionArchiveCapability: 'checking' as const,
    sessionDrafts: {},
    sessionAttachments: {},
    sessionFiles: {},
    sessionFolders: {},
    optimisticUserMessages: {},
    choosingAttachments: false,
  }
}

function createInitialControlsAndLayoutState(storage: PanelLayoutStorage) {
  const panelLayout = readPanelLayout(storage)
  return {
    activeView: 'conversation',
    navigationView: 'conversation',
    activeRightIslandId: null,
    planPreview: null,
    rightIslandsInitialized: false,
    rightIslandSelectionRequest: null,
    sessionCommandDirectory: EMPTY_COMMAND_DIRECTORY_STATE,
    sessionCommandExecution: null,
    sessionModels: null,
    sessionPermission: null,
    permissionCatalog: null,
    loadingPermissionCatalog: false,
    permissionCatalogError: null,
    loadingSessionModels: false,
    selectingSessionModel: false,
    switchingPermissionPreset: false,
    sessionModelsError: null,
    queueUpdatingIds: [],
    settingsOpen: false,
    settingsSection: null,
    settingsFocusProjectId: null,
    hostSettingsRevision: 0,
    hostModelsRevision: 0,
    hostCredentialsRevision: 0,
    pluginRevision: 0,
    busyEnter: 'queue' as const,
    navigationCollapsed: panelLayout.navigationCollapsed,
    informationCollapsed: panelLayout.informationCollapsed,
    navigationWidth: panelLayout.navigationWidth,
    informationWidth: panelLayout.informationWidth,
    composerHeight: panelLayout.composerHeight,
    conversationWidth: panelLayout.conversationWidth,
    panelCapsulesPersistent: panelLayout.panelCapsulesPersistent,
  }
}

/** 按存储中的布局与偏好构建工作台初始快照。 */
export function createInitialSnapshot(storage: PanelLayoutStorage): WorkspaceSnapshot {
  return {
    initialized: false,
    hostStatus: null,
    settings: null,
    ...createInitialSessionState(storage),
    ...createInitialControlsAndLayoutState(storage),
    historyError: null,
    settingsError: null,
    error: null,
  }
}

/** 初始化 WorkspaceStore 的内部可变状态容器，并预读持久化标签状态。 */
export function createInitialMutableState(storage: PanelLayoutStorage): WorkspaceMutableState {
  const storedTabs = readPersistedSessionTabs(storage)
  return {
    snapshot: createInitialSnapshot(storage),
    listeners: new Set(),
    notificationFrame: undefined,
    disposers: [],
    conversationScrollPositions: new Map(),
    historyGeneration: 0,
    sessionsGeneration: 0,
    hostGeneration: 0,
    permissionCatalogGeneration: 0,
    hostFrameRevision: 0,
    sessionsRefresh: undefined,
    sessionsRefreshRequested: false,
    sessionHistories: new Map(),
    observedSessionCounts: new Map(),
    fileSources: new Map(),
    pagingSessions: new Set(),
    historyErrors: new Map(),
    sessionViews: new Map(),
    sessionControlProjections: new Map(),
    scopedSnapshots: new Map(),
    recallingQueueSessions: new Set(),
    cancellingSessions: new Set(),
    openedPlanReviews: new Set(),
    sessionModelsRequests: new Map(),
    sessionEffortGenerations: new Map(),
    pendingEffortSelections: new Map(),
    confirmedEffortBaselines: new Map(),
    latestArchivedSessionsFrame: null,
    workspaceFrames: [],
    projectSelectionRestored: false,
    managedProjectsSupported: false,
    projectOrderRequestSeq: 0,
    confirmedProjectOrderIds: null,
    confirmedProjectSortMode: null,
    pendingManualSortModeSync: false,
    projectOrderWriteTail: Promise.resolve(),
    sessionTabsInitialized: false,
    sessionTabsRestored: false,
    persistedSessionTabs: storedTabs?.state ?? null,
    lastPersistedSessionTabsRaw: storedTabs?.raw ?? null,
    lastWorkSessionId: null,
    lastCodeProjectId: null,
    lastChatView: 'conversation',
    autoSwitchedFromWorkToProjectId: null,
    autoSwitchedFromWorkEmpty: false,
    lastSpaceChatModes: new Map(),
    lastProjectSessionIds: new Map(),
    sessionRightSelections: new Map(),
    sessionRightSelectionRevisions: new Map(),
    sessionIslandCollaborations: new Map(),
    temporaryPanelRestore: null,
    sessionHomeModeId: 'conversation',
    sessionHomeIslandId: 'conversation',
    panelCollapseModes: new Map(),
    navigationModeIds: null,
    modeMainIslandIds: new Map(),
    islandPlacements: new Map(),
    sessionQueues: new Map(),
    sessionInteractions: new Map(),
    hostSessionOverlays: new Map(),
    sessionTitleProjections: new Map(),
    pluginProjections: new PluginProjectionCache(),
    commandDirectories: new Map(),
    commandDirectoryRequests: new Map(),
    commandDirectoryGenerations: new Map(),
    commandExecutions: new Map(),
    commandExecutionGenerations: new Map(),
    promptSubmissionGenerations: new Map(),
    promptSubmittingSessionIds: new Set(),
    pendingPromptTurns: new Map(),
    nextCommandDirectoryGeneration: 0,
    nextCommandExecutionGeneration: 0,
    nextPromptSubmissionGeneration: 0,
    nextOptimisticMessageId: 0,
  }
}

/** 顺序执行异步数组任务，避免循环内直接 await 触发 lint 告警并保持确定性顺序。 */
export function runSequentially<T>(
  items: readonly T[],
  worker: (item: T) => Promise<void>,
): Promise<void> {
  return items.reduce<Promise<void>>(
    (chain, item) => chain.then(() => worker(item)),
    Promise.resolve(),
  )
}
