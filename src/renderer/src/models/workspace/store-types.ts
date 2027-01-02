/**
 * 工作台 Store 契约与内部状态定义：集中声明供界面订阅的公开快照类型、附件与命令状态类型，
 * 以及供各领域操作模块共享的内部可变状态容器与运行时接口。
 * 运行在 renderer；仅包含类型定义与不可变常量，不持有外部句柄。
 */

import type { DesktopFolderAttachment } from '../../../../shared/chat-assets.ts'
import type { DesktopHostFrame } from '../../../../shared/host-live.ts'
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import type { PluginProjectionCache } from '../../../../shared/plugin-projections.ts'
import type { DesktopManagedProject } from '../../../../shared/projects.ts'
import type { DesktopSessionCommandDirectory } from '../../../../shared/session-capabilities.ts'
import type {
  DesktopPendingInteraction,
  DesktopQueueSnapshot,
} from '../../../../shared/session-live.ts'
import type { CanonicalSessionEvent } from '../../../../shared/session-projection.ts'
import type { DesktopWorkspaceView } from '../../../../shared/workspace-capabilities.ts'
import type { PanelLayoutStorage } from '../../domain/panel-layout.ts'
import type { ProjectSummary } from '../../domain/project.ts'
import type {
  BusyEnterBehavior,
  ModelSelection,
  PermissionPresetOption,
  PermissionSelection,
  SessionModels,
} from '../../domain/session-controls.ts'
import type { PersistedSessionTabsState } from '../../domain/session-tabs.ts'
import type { SessionSummary } from '../../domain/session.ts'
import type {
  DesktopBridge,
  DesktopProjectOperation,
  DesktopSettings,
  HostStatus,
} from '../../platform/contracts.ts'
import type { PanelVisibility, WorkspaceView } from './view.ts'

/** 持久化当前选中项目的本地存储键。 */
export const PROJECT_STORAGE_KEY = 'mydsh:selected-project'

/** 单次分页拉取的会话历史消息上限。 */
export const SESSION_HISTORY_PAGE_SIZE = 25

/** 会触发项目活跃时间戳更新的项目变更类操作集合。 */
export const MUTATING_PROJECT_OPERATIONS: ReadonlySet<DesktopProjectOperation> = new Set([
  'writeFile',
  'createFile',
  'createDirectory',
  'renamePath',
  'trashPath',
  'gitStage',
  'gitUnstage',
  'gitCommit',
  'gitCreateCommit',
  'gitAiExecute',
])

/** 会话斜杠命令与 Skill 目录的加载生命周期状态。 */
export type SessionCommandDirectoryStatus = 'idle' | 'loading' | 'ready' | 'stale' | 'error'

/** 当前运行核心对会话归档能力的探测状态。 */
export type SessionArchiveCapability = 'checking' | 'available' | 'unavailable'

/** 当前运行核心对工作区能力的探测状态。 */
export type WorkspaceCapability = 'checking' | 'available' | 'legacy'

/** 单个会话的斜杠命令与 Skill 目录缓存状态。 */
export interface SessionCommandDirectoryState {
  readonly status: SessionCommandDirectoryStatus
  readonly value: DesktopSessionCommandDirectory | null
  readonly error: string | null
  readonly commandError: string | null
  readonly skillError: string | null
}

/** 输入区主动提交的斜杠命令执行进度与结果。 */
export type SessionCommandExecutionState = {
  readonly phase: 'submitting' | 'running' | 'success' | 'error'
  readonly name: string
  readonly submittedDraft?: string
  readonly commandId?: string
  readonly text?: string
}

/** 尚未初始化命令目录时的共享只读空状态。 */
export const EMPTY_COMMAND_DIRECTORY_STATE: SessionCommandDirectoryState = Object.freeze({
  status: 'idle',
  value: null,
  error: null,
  commandError: null,
  skillError: null,
})

/** 待发送到会话的普通文件上传回执条目。 */
export interface SessionFileAttachment {
  readonly id: string
  readonly name: string
  readonly bytes: number
  readonly status: 'uploading' | 'ready' | 'error'
  readonly receiptId?: string
  readonly error?: string
}

/** 尚未落盘的乐观用户消息快照，用于发送瞬间零延迟渲染气泡并无闪烁衔接图片附件。 */
export interface OptimisticUserMessage {
  readonly clientId: string
  readonly sessionId: string
  readonly text: string
  readonly time: number
  readonly afterSeq: number
  readonly images: readonly DesktopImageAttachment[]
  readonly fileAttachments: readonly {
    readonly id: string
    readonly name: string
    readonly bytes: number
  }[]
}

/**
 * 供界面订阅的完整工作台快照，包含运行核心数据的本地投影与用户布局偏好。
 * 更新快照只驱动界面渲染；修改核心状态必须经由桌面桥，布局偏好由显式存储函数持久化。
 */
export interface WorkspaceSnapshot {
  planPreview: {
    readonly sessionId: string
    readonly id: string
    readonly text: string
    readonly previousRightIslandId: string
    readonly previousInformationCollapsed: boolean
  } | null
  initialized: boolean
  hostStatus: HostStatus | null
  settings: DesktopSettings | null
  sessions: readonly SessionSummary[]
  projects: readonly ProjectSummary[]
  managedProjects: readonly DesktopManagedProject[]
  activePathsByProject: Readonly<Record<string, string>>
  projectActivityTimestamps: Readonly<Record<string, number>>
  projectManualOrder: readonly string[]
  workWorkspacePath: string | null
  workProject: ProjectSummary | null
  orphanSessions: readonly SessionSummary[]
  workspaces: readonly DesktopWorkspaceView[]
  workspaceCapability: WorkspaceCapability
  selectedProjectId: string | null
  selectedSessionId: string | null
  fileModeWorkExplicit: boolean
  lastCodeProjectId: string | null
  openedSessionIds: readonly string[]
  unreadSessionIds: readonly string[]
  newSessionProjectId: string | null
  activeAcpProjectId: string | null
  newSessionDraft: string
  activeView: WorkspaceView
  navigationView: WorkspaceView
  activeRightIslandId: string | null
  rightIslandsInitialized: boolean
  rightIslandSelectionRequest: { readonly islandId: string; readonly revision: number } | null
  history: unknown
  liveEvents: readonly CanonicalSessionEvent[]
  sessionQueue: DesktopQueueSnapshot
  pendingInteractions: readonly DesktopPendingInteraction[]
  pendingInteractionsBySession?: Readonly<Record<string, readonly DesktopPendingInteraction[]>>
  loadingSessions: boolean
  loadingHistory: boolean
  loadingOlderHistory: boolean
  historyHasMore: boolean
  creatingSession: boolean
  sendingNewSession: boolean
  sendingMessage: boolean
  awaitingResponseSessionIds: readonly string[]
  pinnedSessionIds: readonly string[]
  archivedSessionIds: readonly string[]
  archivedSessions: readonly SessionSummary[]
  archivingSessionIds: readonly string[]
  sessionArchiveCapability: SessionArchiveCapability
  sessionDrafts: Readonly<Record<string, string>>
  sessionFiles: Readonly<Record<string, readonly SessionFileAttachment[]>>
  sessionFolders: Readonly<Record<string, readonly DesktopFolderAttachment[]>>
  sessionAttachments: Readonly<Record<string, readonly DesktopImageAttachment[]>>
  optimisticUserMessages?: Readonly<Record<string, readonly OptimisticUserMessage[]>>
  choosingAttachments: boolean
  sessionCommandDirectory: SessionCommandDirectoryState
  sessionCommandExecution: SessionCommandExecutionState | null
  sessionModels: SessionModels | null
  sessionPermission: PermissionSelection | null
  permissionCatalog: readonly PermissionPresetOption[] | null
  loadingPermissionCatalog: boolean
  permissionCatalogError: string | null
  loadingSessionModels: boolean
  selectingSessionModel: boolean
  switchingPermissionPreset: boolean
  sessionModelsError: string | null
  queueUpdatingIds: readonly string[]
  settingsOpen: boolean
  settingsSection: string | null
  settingsFocusProjectId: string | null
  hostSettingsRevision: number
  hostModelsRevision: number
  hostCredentialsRevision: number
  pluginRevision: number
  busyEnter: BusyEnterBehavior
  navigationCollapsed: boolean
  informationCollapsed: boolean
  navigationWidth: number
  informationWidth: number
  composerHeight: number
  conversationWidth: number | null
  panelCapsulesPersistent: boolean
  historyError: string | null
  settingsError: string | null
  error: string | null
}

/** 异步协同操作开始前捕获的会话身份与右侧浮岛手动选择代次。 */
export interface IslandCollaborationIntent {
  readonly sessionId: string
  readonly rightSelectionRevision: number
}

/** 外部订阅工作台快照变更的监听函数类型。 */
export type WorkspaceListener = () => void

/** 对话滚动锚点记录结构，按会话 ID 保留视口阅读位置。 */
export interface ConversationScrollPosition {
  scrollTop: number
  anchorSeq: string | undefined
  anchorTop: number
  atBottom: boolean
}

/** 单个会话已缓存的历史页与实时事件切片。 */
export interface SessionHistoryCacheEntry {
  history: unknown
  liveEvents: readonly CanonicalSessionEvent[]
  historyHasMore: boolean
}

/** 单个会话在后台标签状态下缓存的视图与模型状态。 */
export interface SessionViewCacheEntry {
  activeView: WorkspaceView
  sessionModels: SessionModels | null
  sessionModelsError?: string | null
  loadingSessionModels?: boolean
  selectingSessionModel?: boolean
  switchingPermissionPreset?: boolean
}

/** 单个会话的模型选择与权限预设权威水位投影。 */
export interface SessionControlProjection {
  model: ModelSelection | null
  modelSeq: number
  modelFromSummary: boolean
  modelLocalRevision: number
  permission: string | null
  permissionSeq: number
  permissionFromSummary: boolean
}

/** 列表刷新飞行期间收到的单会话 Host 状态覆盖项。 */
export interface HostSessionOverlay {
  readonly revision: number
  readonly added?: SessionSummary
  readonly running?: boolean
  readonly detached?: boolean
}

/** 列表刷新飞行期间收到的工作区增量 Host 帧联合类型。 */
export type DesktopWorkspaceFrame = Extract<
  DesktopHostFrame,
  {
    readonly type:
      'host/workspace-changed' | 'host/workspace-removed' | 'host/workspace-order-changed'
  }
>

/** 主区协同占用了右侧浮岛时的原状态恢复记录。 */
export interface IslandCollaboration {
  readonly previousRightIslandId: string | null
  readonly rightSelectionRevision: number
  readonly companionIslandId: string
}

/** 暂存的跨领域回调钩子：经由 WorkspaceStore 门面分发，确保方法调用可被外部统一拦截与测试监视。 */
export interface WorkspaceStoreHooks {
  refreshSessions(): Promise<void>
  loadSession(session: SessionSummary, throughSeq?: number): Promise<void>
  loadSessionCommandDirectory(sessionId?: string | null, force?: boolean): Promise<boolean>
  loadSessionModels(force?: boolean, sessionId?: string | null): Promise<boolean>
  loadPermissionCatalog(force?: boolean): Promise<boolean>
  updateSettings(patch: Parameters<DesktopBridge['settings']['update']>[0]): Promise<boolean>
  closeSettings(): void
  selectProject(projectId: string | null, startNewSession?: boolean): void
  selectProjectPath(projectId: string, cwd: string): void
  selectSession(sessionId: string): void
  setView(
    view: WorkspaceView,
    options?: { readonly syncNavigation?: boolean; readonly restoreChatView?: boolean },
  ): void
  acceptSessionFrame(frame: import('../../../../shared/session-live.ts').DesktopSessionFrame): void
  acceptHostFrame(frame: DesktopHostFrame): void
}

/** WorkspaceStore 内部所有非快照可变运行时状态与缓存集合。 */
export interface WorkspaceMutableState {
  snapshot: WorkspaceSnapshot
  readonly listeners: Set<WorkspaceListener>
  notificationFrame: number | undefined
  readonly disposers: Array<() => void>
  readonly conversationScrollPositions: Map<string, ConversationScrollPosition>

  // 各类异步读写代次，用于屏蔽旧连接或旧会话的迟到响应。
  historyGeneration: number
  sessionsGeneration: number
  hostGeneration: number
  permissionCatalogGeneration: number
  hostFrameRevision: number
  sessionsRefresh: Promise<void> | undefined
  sessionsRefreshRequested: boolean

  // 按会话隔离的缓存与状态映射。
  readonly sessionHistories: Map<string, SessionHistoryCacheEntry>
  readonly observedSessionCounts: Map<string, number>
  readonly fileSources: Map<string, File>
  readonly pagingSessions: Set<string>
  readonly historyErrors: Map<string, string>
  readonly sessionViews: Map<string, SessionViewCacheEntry>
  readonly sessionControlProjections: Map<string, SessionControlProjection>
  readonly scopedSnapshots: Map<string, { root: WorkspaceSnapshot; value: WorkspaceSnapshot }>
  readonly recallingQueueSessions: Set<string>
  readonly cancellingSessions: Set<string>
  readonly openedPlanReviews: Set<string>

  // 模型目录与推理等级乐观提交状态。
  readonly sessionModelsRequests: Map<string, number>
  readonly sessionEffortGenerations: Map<string, number>
  readonly pendingEffortSelections: Map<string, ModelSelection>
  readonly confirmedEffortBaselines: Map<string, ModelSelection>

  // 归档、工作区与项目顺序并发协调状态。
  latestArchivedSessionsFrame: {
    readonly revision: number
    readonly archivedSessionIds: readonly string[]
  } | null
  readonly workspaceFrames: Array<{
    readonly revision: number
    readonly frame: DesktopWorkspaceFrame
  }>
  projectSelectionRestored: boolean
  managedProjectsSupported: boolean
  projectOrderRequestSeq: number
  confirmedProjectOrderIds: readonly string[] | null
  confirmedProjectSortMode: NonNullable<DesktopSettings['projectSortMode']> | null
  pendingManualSortModeSync: boolean
  projectOrderWriteTail: Promise<void>

  // 会话标签持久化恢复状态。
  sessionTabsInitialized: boolean
  sessionTabsRestored: boolean
  persistedSessionTabs: PersistedSessionTabsState | null
  lastPersistedSessionTabsRaw: string | null

  // 空间与导航记忆及插件模式注册信息。
  lastWorkSessionId: string | null
  lastCodeProjectId: string | null
  lastChatView: WorkspaceView
  autoSwitchedFromWorkToProjectId: string | null
  autoSwitchedFromWorkEmpty: boolean
  readonly lastSpaceChatModes: Map<string, WorkspaceView>
  readonly lastProjectSessionIds: Map<string, string>
  readonly sessionRightSelections: Map<string, string | null>
  readonly sessionRightSelectionRevisions: Map<string, number>
  readonly sessionIslandCollaborations: Map<string, IslandCollaboration>
  temporaryPanelRestore: PanelVisibility | null
  sessionHomeModeId: string
  sessionHomeIslandId: string
  panelCollapseModes: Map<string, boolean | 'right'>
  navigationModeIds: ReadonlySet<WorkspaceView> | null
  modeMainIslandIds: Map<string, string>
  islandPlacements: Map<string, readonly ('main' | 'right')[]>

  // 实时队列、交互、覆盖层、投影、命令与 prompt 提交状态。
  readonly sessionQueues: Map<string, DesktopQueueSnapshot>
  readonly sessionInteractions: Map<string, Map<string, DesktopPendingInteraction>>
  readonly hostSessionOverlays: Map<string, HostSessionOverlay>
  readonly sessionTitleProjections: Map<string, { readonly seq: number; readonly title: string }>
  readonly pluginProjections: PluginProjectionCache
  readonly commandDirectories: Map<string, SessionCommandDirectoryState>
  readonly commandDirectoryRequests: Map<string, Promise<boolean>>
  readonly commandDirectoryGenerations: Map<string, number>
  readonly commandExecutions: Map<string, SessionCommandExecutionState>
  readonly commandExecutionGenerations: Map<string, number>
  readonly promptSubmissionGenerations: Map<string, number>
  readonly promptSubmittingSessionIds: Set<string>
  readonly pendingPromptTurns: Map<string, { afterSeq: number; turn: number | null }>
  nextCommandDirectoryGeneration: number
  nextCommandExecutionGeneration: number
  nextPromptSubmissionGeneration: number
  nextOptimisticMessageId: number
}

/** 各领域操作模块共同接收的受控运行时上下文。 */
export interface WorkspaceStoreRuntime {
  readonly bridge: DesktopBridge
  readonly storage: PanelLayoutStorage
  readonly state: WorkspaceMutableState
  readonly hooks: WorkspaceStoreHooks
  getSnapshot(): WorkspaceSnapshot
  commit(patch: Partial<WorkspaceSnapshot>, streaming?: boolean): void
  replaceQuiet(patch: Partial<WorkspaceSnapshot>): void
  sessionSnapshot(sessionId: string): WorkspaceSnapshot
}
