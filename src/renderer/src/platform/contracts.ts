import type {
  DesktopCanvasColorScheme,
  DesktopCanvasPreset,
  DesktopCloseBehavior,
  DesktopClosePromptDecision,
  DesktopColorScheme,
  DesktopEditorLineHeight,
  DesktopEmptyConversationPosition,
  DesktopFontFamily,
  DesktopMarkdownDefaultView,
  DesktopOsNotificationMode,
  DesktopToastPosition,
} from '../../../shared/appearance.ts'
import type { DesktopShortcutOverrides } from '../../../shared/shortcuts.ts'
import type {
  DesktopDroppedImage,
  DesktopImageAttachment,
} from '../../../shared/image-attachments.ts'
import type {
  DesktopChatImageAssetRequest,
  DesktopChatImageAssetResult,
  DesktopFolderAttachment,
  DesktopInspectDroppedItemsResult,
  DesktopRevealChatAssetRequest,
  DesktopSaveChatImageRequest,
  DesktopSaveChatImageResult,
} from '../../../shared/chat-assets.ts'
import type { DesktopFileReferenceCandidate } from '../../../shared/file-references.ts'
import type {
  DesktopDroppedDirectoriesResult,
  DesktopProjectSortMode,
} from '../../../shared/projects.ts'
import type { DesktopProjectEvent } from '../../../shared/project-events.ts'
import type {
  DesktopInteractionReceipt,
  DesktopInteractionSubmission,
  DesktopSessionFrame,
} from '../../../shared/session-live.ts'
import type { DesktopHostFrame } from '../../../shared/host-live.ts'
import type {
  DesktopCommandDescriptor,
  DesktopCommandExecutionResult,
  DesktopSkillDescriptor,
} from '../../../shared/session-capabilities.ts'
import type {
  DesktopTerminalCreateRequest,
  DesktopTerminalDescriptor,
  DesktopTerminalEvent,
} from '../../../shared/terminal.ts'
import type {
  DesktopProjectTaskDefinition,
  DesktopProjectTaskEvent,
  DesktopProjectTaskSaveRequest,
} from '../../../shared/project-tasks.ts'
import type { DesktopFileWorkspaceState } from '../../../shared/file-workspace-state.ts'
import type {
  AutomationDetectedBrowser,
  AutomationPermissionStatus,
  AutomationRuntimeStatus,
  AutomationSettings,
  AutomationSettingsPatch,
  AutomationTakeoverState,
} from '../../../shared/automation.ts'
import type { DesktopUpdateState } from '../../../shared/updates.ts'

export type BackgroundLayer = 'canvas' | 'sidebar' | 'content'
export type {
  DesktopCanvasPreset,
  DesktopCloseBehavior,
  DesktopClosePromptDecision,
  DesktopEditorLineHeight,
  DesktopEmptyConversationPosition,
  DesktopFontFamily,
  DesktopMarkdownDefaultView,
  DesktopOsNotificationMode,
  DesktopToastPosition,
} from '../../../shared/appearance.ts'
export type { DesktopProjectSortMode } from '../../../shared/projects.ts'
export type { DesktopShortcutOverrides } from '../../../shared/shortcuts.ts'
export type {
  DesktopUpdateDownloadProgress,
  DesktopUpdateInfo,
  DesktopUpdateState,
  DesktopUpdateStatus,
} from '../../../shared/updates.ts'
export type {
  DesktopDroppedImage,
  DesktopImageAttachment,
} from '../../../shared/image-attachments.ts'
export type {
  DesktopInteractionReceipt,
  DesktopInteractionSubmission,
  DesktopPendingInteraction,
  DesktopQuestionAnswerItem,
  DesktopQuestionItem,
} from '../../../shared/session-live.ts'

export interface DesktopSettings {
  version: number
  revision: number
  colorScheme: DesktopColorScheme
  canvasColorScheme: DesktopCanvasColorScheme
  canvasPreset?: DesktopCanvasPreset
  emptyConversationPosition?: DesktopEmptyConversationPosition
  fontFamily: DesktopFontFamily
  fontSize: number
  editorFontSize: number
  editorLineHeight: DesktopEditorLineHeight
  editorLigatures: boolean
  editorAutoSave?: boolean
  editorMarkdownDefaultView?: DesktopMarkdownDefaultView
  projectSortMode?: DesktopProjectSortMode
  closeBehavior?: DesktopCloseBehavior
  notificationsEnabled?: boolean
  notifyOnApproval?: boolean
  notifyOnComplete?: boolean
  osNotificationMode?: DesktopOsNotificationMode
  toastPosition?: DesktopToastPosition
  shortcuts?: DesktopShortcutOverrides
  islandGap: number
  accentColor: string
  canvasTransparency: number
  contentScrimOpacity: number
  backgrounds: Record<BackgroundLayer, string | null>
  /** 读取损坏配置或缺失背景时，由主进程提供的非持久化降级说明。 */
  warning?: string
}

export interface BackgroundSelection {
  id: string
  layer: BackgroundLayer
  previewDataUrl: string
  sourceWidth: number
  sourceHeight: number
  targetAspectRatio: number
}

export type HostStatus =
  | {
      kind: 'ready'
      ownership: 'external' | 'spawned-by-desktop'
      identity: { reportedVersion?: string }
    }
  | {
      kind: 'connecting' | 'unavailable'
      message: string
    }

export interface DesktopSettingsApi {
  read(): Promise<DesktopSettings>
  update(
    patch: Partial<Omit<DesktopSettings, 'version' | 'revision' | 'backgrounds'>>,
  ): Promise<DesktopSettings>
  setShortcutCapture?(capturing: boolean): Promise<void>
  chooseBackground(request: {
    layer: BackgroundLayer
    targetAspectRatio: number
  }): Promise<BackgroundSelection | null>
  applyBackground(request: {
    selectionId: string
    crop: { x: number; y: number; width: number; height: number }
  }): Promise<DesktopSettings>
  cancelBackground(selectionId: string): Promise<void>
  clearBackground(layer: BackgroundLayer): Promise<DesktopSettings>
  onChanged(listener: (settings: DesktopSettings) => void): () => void
  onOpenRequested(listener: () => void): () => void
}

export interface DesktopHostApi {
  status(): Promise<HostStatus>
  call(operation: string, payload: Record<string, unknown>): Promise<unknown>
  searchSessions?(query: string): Promise<unknown>
  cancelSessionSearch?(): Promise<void>
  onStatusChanged(listener: (status: HostStatus) => void): () => void
  onSessionFrame?(listener: (frame: DesktopSessionFrame) => void): () => void
  onHostFrame?(listener: (frame: DesktopHostFrame) => void): () => void
}

export type DesktopSessionLogExportResult =
  { status: 'cancelled' } | { status: 'saved'; fileName: string }

export interface DesktopSessionExportsApi {
  save(sessionId: string): Promise<DesktopSessionLogExportResult>
}

export interface DesktopCommandsApi {
  list(sessionId: string): Promise<readonly DesktopCommandDescriptor[]>
  listSkills(sessionId: string): Promise<readonly DesktopSkillDescriptor[]>
  execute(request: {
    sessionId: string
    line: string
  }): Promise<DesktopCommandExecutionResult | undefined>
}

export interface DesktopAttachmentsApi {
  chooseImages(): Promise<readonly DesktopImageAttachment[]>
  importImages(images: readonly DesktopDroppedImage[]): Promise<readonly DesktopImageAttachment[]>
  chooseFolders?(): Promise<readonly DesktopFolderAttachment[]>
  inspectDroppedItems?(files: readonly File[]): Promise<DesktopInspectDroppedItemsResult>
  readChatAssetImage?(request: DesktopChatImageAssetRequest): Promise<DesktopChatImageAssetResult>
  saveChatImageAs?(request: DesktopSaveChatImageRequest): Promise<DesktopSaveChatImageResult>
  revealChatAssetInFolder?(
    request: DesktopRevealChatAssetRequest,
  ): Promise<{ readonly revealed: true }>
  resolveDroppedFiles?(
    projectId: string,
    files: readonly File[],
  ): Promise<readonly DesktopFileReferenceCandidate[]>
}

export interface DesktopInteractionsApi {
  respond(submission: DesktopInteractionSubmission): Promise<DesktopInteractionReceipt>
}

export interface DesktopProjectDescriptor {
  id: string
  name: string
  cwd: string
  displayPath: string
  sessionCount: number
  lastActivity: number
}

export type DesktopProjectOperation =
  | 'gitAiAnalyze'
  | 'gitAiCancel'
  | 'gitAiDiff'
  | 'gitAiValidate'
  | 'gitAiExecute'
  | 'gitAiRelease'
  | 'listDirectory'
  | 'readFile'
  | 'writeFile'
  | 'createFile'
  | 'createDirectory'
  | 'renamePath'
  | 'trashPath'
  | 'findSymbolDefinitions'
  | 'buildFileIndex'
  | 'queryFiles'
  | 'searchContent'
  | 'cancelContentSearch'
  | 'gitSummary'
  | 'gitDiff'
  | 'gitGraph'
  | 'gitCommit'
  | 'gitCommitFileDiff'
  | 'gitBranches'
  | 'gitReview'
  | 'gitStage'
  | 'gitUnstage'
  | 'gitCreateCommit'
  | 'revealInFinder'

export interface DesktopProjectsApi {
  list(): Promise<unknown>
  call(operation: DesktopProjectOperation, payload: Record<string, unknown>): Promise<unknown>
  resolveDroppedDirectories?(files: readonly File[]): Promise<DesktopDroppedDirectoriesResult>
  onEvent?(listener: (event: DesktopProjectEvent) => void): () => void
}

export interface DesktopTerminalApi {
  create(request: DesktopTerminalCreateRequest): Promise<DesktopTerminalDescriptor>
  ready(terminalId: string): Promise<void>
  write(terminalId: string, data: string): Promise<void>
  resize(terminalId: string, columns: number, rows: number): Promise<void>
  close(terminalId: string): Promise<void>
  /** 触发当前窗口的原生编辑动作，剪贴板正文不经过 Remote 或返回给调用者。 */
  clipboard(action: 'copy' | 'paste'): Promise<void>
  onEvent(listener: (event: DesktopTerminalEvent) => void): () => void
}

export interface DesktopLifecycleApi {
  setDocumentEdited(edited: boolean): Promise<void>
  resolveClose(decision: 'proceed' | 'cancel'): Promise<void>
  onCloseRequested(listener: () => void): () => void
  resolveClosePrompt?(decision: DesktopClosePromptDecision): Promise<void>
  onClosePromptRequested?(listener: () => void): () => void
}

export interface DesktopJobsApi {
  list(): Promise<readonly import('../../../shared/command-jobs.ts').DesktopJobSummary[]>
  readAt(
    id: string,
    from: number,
  ): Promise<import('../../../shared/command-jobs.ts').DesktopJobOutputRead>
  kill(
    id: string,
    reason?: string,
  ): Promise<import('../../../shared/command-jobs.ts').DesktopJobKillResult>
  onEvent(
    listener: (event: import('../../../shared/command-jobs.ts').DesktopJobStreamEvent) => void,
  ): () => void
}

export interface DesktopNotificationsApi {
  show(
    request: import('../../../shared/notifications.ts').DesktopNotificationRequest,
  ): Promise<{ readonly shown: boolean }>
  onActivated(
    listener: (
      target: import('../../../shared/notifications.ts').DesktopNotificationTarget,
    ) => void,
  ): () => void
  listActivities(): Promise<
    readonly import('../../../shared/notifications.ts').DesktopSessionActivity[]
  >
  onActivityEvent(
    listener: (activity: import('../../../shared/notifications.ts').DesktopSessionActivity) => void,
  ): () => void
}

export interface DesktopSessionHandoffApi {
  listCandidates(
    query?: string,
    excludeRefId?: string | null,
    currentCwd?: string | null,
  ): Promise<readonly import('../../../shared/session-handoff.ts').DesktopSessionRefCandidate[]>
  readSnapshot(
    refId: string,
    options?: import('../../../shared/session-handoff.ts').DesktopSessionReadOptions,
  ): Promise<import('../../../shared/session-handoff.ts').DesktopSessionSnapshotRead>
  buildHandoff(
    request: import('../../../shared/session-handoff.ts').DesktopHandoffBuildRequest,
  ): Promise<import('../../../shared/session-handoff.ts').DesktopHandoffBuildResult>
}

export interface DesktopWorktreesApi {
  list(
    projectId: string,
    managedProjectId?: string,
  ): Promise<import('../../../shared/git-worktree.ts').GitWorktreeListResult>
  suggestPath(
    request: import('../../../shared/git-worktree.ts').GitWorktreeSuggestPathRequest,
  ): Promise<{ readonly path: string }>
  create(
    request: import('../../../shared/git-worktree.ts').GitWorktreeCreateRequest,
  ): Promise<import('../../../shared/git-worktree.ts').GitWorktreeCreateResult>
  remove(
    request: import('../../../shared/git-worktree.ts').GitWorktreeRemoveRequest,
  ): Promise<import('../../../shared/git-worktree.ts').GitWorktreeRemoveResult>
  prune(
    projectId: string,
  ): Promise<import('../../../shared/git-worktree.ts').GitWorktreePruneResult>
  attach(
    request: import('../../../shared/git-worktree.ts').GitWorktreeAttachRequest,
  ): Promise<{ readonly path: string; readonly managedProjectUpdated: boolean }>
  reveal(projectId: string, worktreePath: string): Promise<{ readonly revealed: true }>
}

export interface DesktopOrchestrationApi {
  readSettings(): Promise<import('../../../shared/multi-agent.ts').OrchestrationSettings>
  updateSettings(
    patch: import('../../../shared/multi-agent.ts').OrchestrationSettingsPatch,
  ): Promise<import('../../../shared/multi-agent.ts').OrchestrationSettings>
  listRuns(
    parentSessionId?: string,
  ): Promise<readonly import('../../../shared/multi-agent.ts').OrchestratedSubagentRun[]>
  cancelRun(runId: string): Promise<boolean>
  listNativeSubagents?(
    parentSessionId: string,
  ): Promise<readonly import('../../../shared/multi-agent.ts').NativeSubagentSummary[]>
  readNativeSubagent?(
    parentSessionId: string,
    childSessionId: string,
  ): Promise<import('../../../shared/multi-agent.ts').NativeSubagentDetailSnapshot | null>
  interruptNativeSubagent?(parentSessionId: string, childSessionId: string): Promise<boolean>
  onEvent(
    listener: (event: import('../../../shared/multi-agent.ts').OrchestrationEvent) => void,
  ): () => void
}

export interface DesktopGitHubApi {
  status(
    projectId?: string,
    host?: string,
  ): Promise<import('../../../shared/github.ts').GitHubProjectStatus>
  savePat(
    request: import('../../../shared/github.ts').GitHubSavePatRequest,
  ): Promise<{ readonly host: string; readonly saved: true; readonly login: string | null }>
  clearPat(host?: string): Promise<{ readonly host: string; readonly cleared: true }>
  listPrs(
    projectId: string,
    state?: 'open' | 'closed' | 'all',
    query?: string,
  ): Promise<readonly import('../../../shared/github.ts').GitHubPullRequestSummary[]>
  getPrDetail(
    projectId: string,
    prNumber: number,
  ): Promise<import('../../../shared/github.ts').GitHubPullRequestDetail>
  getPrChecks(
    projectId: string,
    prNumber: number,
  ): Promise<import('../../../shared/github.ts').GitHubPrChecksResult>
  createPr(
    request: import('../../../shared/github.ts').GitHubCreatePrRequest,
  ): Promise<import('../../../shared/github.ts').GitHubPullRequestSummary>
  reviewPr(
    request: import('../../../shared/github.ts').GitHubReviewPrRequest,
  ): Promise<import('../../../shared/github.ts').GitHubReviewItem>
  listIssues(
    projectId: string,
    state?: 'open' | 'closed' | 'all',
    query?: string,
  ): Promise<readonly import('../../../shared/github.ts').GitHubIssueSummary[]>
  getIssueDetail(
    projectId: string,
    issueNumber: number,
  ): Promise<import('../../../shared/github.ts').GitHubIssueDetail>
  commentIssue(
    request: import('../../../shared/github.ts').GitHubCommentIssueRequest,
  ): Promise<import('../../../shared/github.ts').GitHubCommentItem>
}

export interface DesktopWindowApi {
  read(): Promise<import('../../../shared/window.ts').DesktopWindowState>
  act(action: import('../../../shared/window.ts').DesktopWindowAction): Promise<void>
  edit?(action: import('../../../shared/window.ts').DesktopEditAction): Promise<void>
  onChanged(
    listener: (state: import('../../../shared/window.ts').DesktopWindowState) => void,
  ): () => void
}

export interface DesktopProjectTasksApi {
  list(projectId: string): Promise<readonly DesktopProjectTaskDefinition[]>
  save(request: DesktopProjectTaskSaveRequest): Promise<DesktopProjectTaskDefinition>
  remove(taskId: string, projectId?: string): Promise<void>
  reorder(projectId: string, taskIds: readonly string[]): Promise<void>
  onEvent(listener: (event: DesktopProjectTaskEvent) => void): () => void
}

export interface DesktopFileWorkspaceApi {
  read(projectId: string): Promise<DesktopFileWorkspaceState | null>
  save(state: DesktopFileWorkspaceState): Promise<DesktopFileWorkspaceState>
}

export interface DesktopAutomationApi {
  readSettings(): Promise<AutomationSettings>
  updateSettings(patch: AutomationSettingsPatch): Promise<AutomationSettings>
  status(): Promise<AutomationRuntimeStatus>
  stopTakeover(): Promise<AutomationTakeoverState>
  checkPermissions(): Promise<AutomationPermissionStatus>
  openPermissionSettings(kind: 'accessibility' | 'screen-recording'): Promise<boolean>
  detectBrowsers(): Promise<readonly AutomationDetectedBrowser[]>
  testExternalBrowser(): Promise<{
    ok: boolean
    browser: string
    targetCount: number
    mode: 'managed' | 'attached'
  }>
  onStateChanged(listener: (state: AutomationTakeoverState) => void): () => void
  onSettingsChanged(listener: (settings: AutomationSettings) => void): () => void
}

export interface DesktopUpdatesApi {
  read(): Promise<DesktopUpdateState>
  check(): Promise<DesktopUpdateState>
  download(): Promise<DesktopUpdateState>
  cancelDownload(): Promise<DesktopUpdateState>
  install(): Promise<DesktopUpdateState>
  openExternal(): Promise<void>
  dismiss(): Promise<DesktopUpdateState>
  onChanged(listener: (state: DesktopUpdateState) => void): () => void
}

/** 入口地址由主进程根据已验证的安装清单生成，前端不接受用户输入的脚本 URL。 */
export interface FrontendPluginDescriptor {
  id: string
  version: string
  entryUrl: string
  styleUrls?: readonly string[]
  previousVersion?: string
}

export interface DesktopBridge {
  browser?: {
    version: 1
    request(request: BrowserRequest): Promise<BrowserState>
    onChanged(listener: (state: BrowserState) => void): () => void
  }
  /** 已注册的公共业务 Remote；不暴露系统 IPC 或管理方法。 */
  remote: {
    call(endpoint: string, args: Record<string, unknown>, id?: string): Promise<unknown>
    cancelCall(id: string): Promise<void>
    follow(
      endpoint: string,
      args: Record<string, unknown>,
      onItem: (value: unknown) => void,
      onError: (message: string) => void,
    ): () => void
  }
  setPluginBusyReasons(reasons: string[]): Promise<void>
  getFrontendPlugins(): Promise<readonly FrontendPluginDescriptor[]>
  onFrontendPluginsChanged(listener: () => void): () => void
  version: number
  settings: DesktopSettingsApi
  host: DesktopHostApi
  sessionExports?: DesktopSessionExportsApi
  attachments?: DesktopAttachmentsApi
  interactions?: DesktopInteractionsApi
  commands?: DesktopCommandsApi
  projects?: DesktopProjectsApi
  terminal?: DesktopTerminalApi
  jobs?: DesktopJobsApi
  notifications?: DesktopNotificationsApi
  sessionHandoff?: DesktopSessionHandoffApi
  worktrees?: DesktopWorktreesApi
  orchestration?: DesktopOrchestrationApi
  github?: DesktopGitHubApi
  onTabAction?: (
    listener: (event: {
      action:
        | 'close'
        | 'save'
        | 'new-session'
        | 'new-terminal'
        | 'new-browser'
        | 'session-search'
        | 'open-work-mode'
      browserId?: string
    }) => void,
  ) => () => void
  lifecycle?: DesktopLifecycleApi
  window?: DesktopWindowApi
  projectTasks?: DesktopProjectTasksApi
  fileWorkspace?: DesktopFileWorkspaceApi
  automation?: DesktopAutomationApi
  updates?: DesktopUpdatesApi
}

declare global {
  interface Window {
    dshDesktop?: DesktopBridge
  }
}
import type { BrowserRequest, BrowserState } from '../../../shared/browser.ts'
