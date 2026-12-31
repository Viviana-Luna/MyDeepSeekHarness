/**
 * 工作台全局状态门面（WorkspaceStore）：汇总桌面桥事件、会话与项目基线、实时流同步、
 * 队列/附件/命令操作及面板布局偏好，向 renderer 界面暴露单一订阅源与完整公开契约。
 * 运行在 renderer；拥有桌面桥事件订阅与动画帧通知句柄，卸载时由 dispose() 统一释放。
 */

import type { DesktopFolderAttachment } from '../../../../shared/chat-assets.ts'
import type { DesktopFileReferenceCandidate } from '../../../../shared/file-references.ts'
import type {
  DesktopDroppedImage,
  DesktopImageAttachment,
} from '../../../../shared/image-attachments.ts'
import type {
  DesktopDroppedDirectoriesResult,
  DesktopManagedProject,
  DesktopProjectDeleteResult,
  DesktopProjectDeleteSessionAction,
} from '../../../../shared/projects.ts'
import type { DesktopSessionSearchResult } from '../../../../shared/session-capabilities.ts'
import type {
  DesktopInteractionReceipt,
  DesktopInteractionSubmission,
  DesktopSessionQueueAction,
} from '../../../../shared/session-live.ts'
import type { PanelLayoutStorage, PanelName } from '../../domain/panel-layout.ts'
import type { ProjectSummary } from '../../domain/project.ts'
import type { BusyEnterBehavior, ModelSelection } from '../../domain/session-controls.ts'
import type { SessionSummary } from '../../domain/session.ts'
import type {
  BackgroundLayer,
  DesktopBridge,
  DesktopProjectOperation,
  DesktopSessionLogExportResult,
} from '../../platform/contracts.ts'
import type { IslandContribution, ModeContribution } from '../../plugins/registry.ts'
import * as attachments from './store-attachments.ts'
import * as composerOps from './store-composer-ops.ts'
import * as controlsOps from './store-controls-ops.ts'
import * as engine from './store-engine.ts'
import { createInitialMutableState } from './store-helpers.ts'
import * as historyOps from './store-history-ops.ts'
import * as hostFrames from './store-host-frames.ts'
import * as hostSync from './store-host-sync.ts'
import * as layoutOps from './store-layout.ts'
import * as navOps from './store-navigation.ts'
import * as projectOps from './store-project-ops.ts'
import * as projectOrder from './store-project-order.ts'
import * as projections from './store-projections.ts'
import * as queueOps from './store-queue-ops.ts'
import * as sessionAdmin from './store-session-admin.ts'
import * as sessionOps from './store-session-ops.ts'
import * as streamSync from './store-stream-sync.ts'
import type {
  ConversationScrollPosition,
  IslandCollaborationIntent,
  WorkspaceListener,
  WorkspaceMutableState,
  WorkspaceSnapshot,
  WorkspaceStoreRuntime,
} from './store-types.ts'
import * as viewRouting from './store-view-routing.ts'
import type { WorkspaceView } from './view.ts'

export type {
  IslandCollaborationIntent,
  OptimisticUserMessage,
  SessionArchiveCapability,
  SessionCommandDirectoryState,
  SessionCommandDirectoryStatus,
  SessionCommandExecutionState,
  SessionFileAttachment,
  WorkspaceCapability,
  WorkspaceSnapshot,
} from './store-types.ts'

/**
 * 工作台的应用状态与会话操作入口，通过 DesktopBridge 请求主进程能力。
 * Host 拥有会话、Workspace、运行状态和队列；此处合并列表与事件，保留草稿和导航偏好。
 * snapshot 是界面当前读取的一份状态，各 Session 的临时状态按 ID 分开保存。
 * 文件正文与未保存导航保护由 ProjectWorkspaceProvider 管理，终端进程由主进程管理。
 */
export class WorkspaceStore {
  private readonly state: WorkspaceMutableState
  private readonly runtime: WorkspaceStoreRuntime
  readonly conversationScrollPositions: Map<string, ConversationScrollPosition>

  constructor(bridge: DesktopBridge, storage: PanelLayoutStorage) {
    this.state = createInitialMutableState(storage)
    this.conversationScrollPositions = this.state.conversationScrollPositions
    this.runtime = {
      bridge,
      storage,
      state: this.state,
      hooks: {
        refreshSessions: () => this.refreshSessions(),
        loadSession: (session, throughSeq) =>
          historyOps.loadSession(this.runtime, session, throughSeq),
        loadSessionCommandDirectory: (sessionId, force) =>
          this.loadSessionCommandDirectory(sessionId, force),
        loadSessionModels: (force, sessionId) => this.loadSessionModels(force, sessionId),
        loadPermissionCatalog: force => this.loadPermissionCatalog(force),
        updateSettings: patch => this.updateSettings(patch),
        closeSettings: () => this.closeSettings(),
        selectProject: (projectId, startNew) => this.selectProject(projectId, startNew),
        selectProjectPath: (projectId, cwd) => this.selectProjectPath(projectId, cwd),
        selectSession: sessionId => this.selectSession(sessionId),
        setView: (view, options) => this.setView(view, options),
        acceptSessionFrame: frame => streamSync.acceptSessionFrame(this.runtime, frame),
        acceptHostFrame: frame => hostFrames.acceptHostFrame(this.runtime, frame),
      },
      getSnapshot: () => this.state.snapshot,
      commit: (patch, streaming = false) => this.set(patch, streaming),
      replaceQuiet: patch => {
        this.state.snapshot = { ...this.state.snapshot, ...patch }
      },
      sessionSnapshot: sessionId => this.sessionSnapshot(sessionId),
    }
  }

  private set(patch: Partial<WorkspaceSnapshot>, streaming = false): void {
    engine.publishSnapshot(this.runtime, patch, streaming)
  }

  getSnapshot = (): WorkspaceSnapshot => this.state.snapshot

  subscribe = (listener: WorkspaceListener): (() => void) => {
    this.state.listeners.add(listener)
    return () => {
      this.state.listeners.delete(listener)
    }
  }

  /** 分屏中的非焦点会话复用公开 Remote 流，卸载或失去可见性时释放订阅。 */
  observeSession(sessionId: string): () => void {
    return streamSync.observeSession(this.runtime, sessionId)
  }

  /** 标签读取自己的会话现场；导航焦点仍由窗口唯一 Store 管理。 */
  sessionSnapshot(sessionId: string): WorkspaceSnapshot {
    return engine.buildScopedSessionSnapshot(this.state, sessionId)
  }

  /** 先订阅桌面桥事件，再读取初始数据；取消订阅函数交由 dispose 在应用卸载时释放。 */
  initialize(): Promise<void> {
    return hostSync.initializeStore(this.runtime)
  }

  dispose(): void {
    hostSync.disposeStore(this.runtime)
  }

  /** 分别读取 Session 与 Workspace 基线，再合并请求期间到达的较新事件。 */
  refreshSessions(): Promise<void> {
    return hostSync.refreshSessions(this.runtime)
  }

  /** 切换到无项目「工作」对话空间；记住原代码项目以便随时切回。 */
  enterWorkMode(startNewSession = false): void {
    navOps.enterWorkMode(this.runtime, startNewSession)
  }

  /** 仅在文件模式中由用户主动点选 Work 时显式开放 Work 目录浏览。 */
  openWorkInFilesMode(): void {
    navOps.openWorkInFilesMode(this.runtime)
  }

  selectProject(projectId: string | null, startNewSession = false): void {
    navOps.selectProject(this.runtime, projectId, startNewSession)
  }

  selectSession(sessionId: string): void {
    navOps.selectSession(this.runtime, sessionId)
  }

  selectSessionTab(sessionId: string): void {
    navOps.selectSessionTab(this.runtime, sessionId)
  }

  moveSessionTab(sessionId: string, targetIndex: number): void {
    viewRouting.moveSessionTab(this.runtime, sessionId, targetIndex)
  }

  closeSessionTab(sessionId: string, closeFocused = false): void {
    viewRouting.closeSessionTab(this.runtime, sessionId, closeFocused)
  }

  enterNewSessionWelcome(
    preferredProjectId?: string | null,
    options?: {
      readonly openedSessionIds?: readonly string[]
      readonly excludeSessionId?: string
    },
  ): void {
    viewRouting.enterNewSessionWelcome(this.runtime, preferredProjectId, options)
  }

  togglePinnedSession(sessionId: string): void {
    navOps.togglePinnedSession(this.runtime, sessionId)
  }

  loadOlderHistory(sessionId = this.state.snapshot.selectedSessionId): Promise<boolean> {
    return historyOps.loadOlderHistory(this.runtime, sessionId)
  }

  respondPendingInteraction(
    submission: DesktopInteractionSubmission,
  ): Promise<DesktopInteractionReceipt> {
    return projections.respondPendingInteraction(this.runtime, submission)
  }

  updateSessionQueue(
    itemId: string,
    action: DesktopSessionQueueAction,
    sessionId = this.state.snapshot.selectedSessionId,
  ): Promise<boolean> {
    return queueOps.updateSessionQueue(this.runtime, itemId, action, sessionId)
  }

  recallSessionQueueItem(
    itemId: string,
    sessionId = this.state.snapshot.selectedSessionId,
  ): Promise<boolean> {
    return queueOps.recallSessionQueueItem(this.runtime, itemId, sessionId)
  }

  createSession(
    projectId?: string,
    agentPreset?: string,
    options?: { readonly cwd?: string | undefined; readonly forceNew?: boolean | undefined },
  ): Promise<boolean> {
    return sessionOps.createSession(this.runtime, projectId, agentPreset, options)
  }

  switchDraftWorkspace(projectId: string, sourceSessionId?: string | null): Promise<boolean> {
    return sessionOps.switchDraftWorkspace(this.runtime, projectId, sourceSessionId)
  }

  ensureComposerSession(agentPreset?: string): Promise<string | null> {
    return sessionOps.ensureComposerSession(this.runtime, agentPreset)
  }

  selectProjectPath(projectId: string, cwd: string): void {
    projectOps.selectProjectPath(this.runtime, projectId, cwd)
  }

  pickProjectDirectory(): Promise<string | null> {
    return projectOps.pickProjectDirectory(this.runtime)
  }

  resolveDroppedDirectories(
    files: readonly File[],
  ): Promise<DesktopDroppedDirectoriesResult | null> {
    return projectOps.resolveDroppedDirectories(this.runtime, files)
  }

  openDroppedDirectories(directories: readonly string[]): Promise<boolean> {
    return projectOps.openDroppedDirectories(this.runtime, directories)
  }

  createManagedProject(input: {
    readonly name?: string | undefined
    readonly paths: readonly string[]
  }): Promise<DesktopManagedProject | null> {
    return projectOps.createManagedProject(this.runtime, input)
  }

  updateManagedProject(input: {
    readonly projectId: string
    readonly name?: string | undefined
    readonly paths?: readonly string[] | undefined
  }): Promise<DesktopManagedProject | null> {
    return projectOps.updateManagedProject(this.runtime, input)
  }

  touchProjectActivity(projectId: string | null | undefined, timestamp = Date.now()): void {
    navOps.touchProjectActivity(this.runtime, projectId, timestamp)
  }

  reorderProjectsByIds(orderedProjectIds: readonly string[]): Promise<boolean> {
    return projectOrder.reorderProjectsByIds(this.runtime, orderedProjectIds)
  }

  reorderManagedProject(projectId: string, beforeProjectId: string | null): Promise<boolean> {
    return projectOrder.reorderManagedProject(this.runtime, projectId, beforeProjectId)
  }

  deleteManagedProject(
    projectId: string,
    sessionAction: DesktopProjectDeleteSessionAction,
  ): Promise<DesktopProjectDeleteResult | null> {
    return projectOps.deleteManagedProject(this.runtime, projectId, sessionAction)
  }

  createWorkspace(): Promise<boolean> {
    return projectOps.createWorkspace(this.runtime)
  }

  renameWorkspace(projectId: string, title: string): Promise<boolean> {
    return projectOps.renameWorkspace(this.runtime, projectId, title)
  }

  removeWorkspace(projectId: string): Promise<boolean> {
    return projectOps.removeWorkspace(this.runtime, projectId)
  }

  reorderWorkspace(projectId: string, beforeProjectId?: string): Promise<boolean> {
    return projectOps.reorderWorkspace(this.runtime, projectId, beforeProjectId)
  }

  archiveSession(sessionId: string): Promise<boolean> {
    return sessionAdmin.archiveSession(this.runtime, sessionId)
  }

  unarchiveSession(sessionId: string): Promise<boolean> {
    return sessionAdmin.unarchiveSession(this.runtime, sessionId)
  }

  deleteArchivedSession(sessionId: string, refresh = true): Promise<boolean> {
    return sessionAdmin.deleteArchivedSession(this.runtime, sessionId, refresh)
  }

  renameSession(sessionId: string, title: string): Promise<boolean> {
    return sessionAdmin.renameSession(this.runtime, sessionId, title)
  }

  searchSessions(query: string): Promise<DesktopSessionSearchResult> {
    return sessionAdmin.searchSessions(this.runtime, query)
  }

  cancelSessionSearch(): void {
    sessionAdmin.cancelSessionSearch(this.runtime)
  }

  forkSession(sessionId: string): Promise<boolean> {
    return sessionAdmin.forkSession(this.runtime, sessionId)
  }

  reorderWorkspaceSession(
    projectId: string,
    sessionId: string,
    beforeSessionId?: string,
  ): Promise<boolean> {
    return sessionAdmin.reorderWorkspaceSession(this.runtime, projectId, sessionId, beforeSessionId)
  }

  loadSessionCommandDirectory(
    sessionIdInput: string | null = this.state.snapshot.selectedSessionId,
    force = false,
  ): Promise<boolean> {
    return controlsOps.loadSessionCommandDirectory(this.runtime, sessionIdInput, force)
  }

  loadPermissionCatalog(force = false): Promise<boolean> {
    return controlsOps.loadPermissionCatalog(this.runtime, force)
  }

  loadSessionModels(
    force = false,
    sessionId = this.state.snapshot.selectedSessionId,
  ): Promise<boolean> {
    return controlsOps.loadSessionModels(this.runtime, force, sessionId)
  }

  selectSessionModel(
    selection: ModelSelection,
    sessionId = this.state.snapshot.selectedSessionId,
  ): Promise<boolean> {
    return controlsOps.selectSessionModel(this.runtime, selection, sessionId)
  }

  selectPermissionPreset(
    preset: string,
    sessionId = this.state.snapshot.selectedSessionId,
  ): Promise<boolean> {
    return controlsOps.selectPermissionPreset(this.runtime, preset, sessionId)
  }

  setSessionDraft(sessionId: string, text: string): void {
    attachments.setSessionDraft(this.runtime, sessionId, text)
  }

  setSessionDraftQuiet(sessionId: string, text: string): void {
    attachments.setSessionDraftQuiet(this.runtime, sessionId, text)
  }

  setNewSessionDraft(text: string): void {
    attachments.setNewSessionDraft(this.runtime, text)
  }

  setNewSessionDraftQuiet(text: string): void {
    attachments.setNewSessionDraftQuiet(this.runtime, text)
  }

  clearSessionDraft(sessionId: string, submittedText?: string): void {
    attachments.clearSessionDraft(this.runtime, sessionId, submittedText)
  }

  appendVerifiedImageAttachment(sessionId: string, image: DesktopImageAttachment): boolean {
    return attachments.appendVerifiedImageAttachment(this.runtime, sessionId, image)
  }

  addSessionFolders(sessionId: string, incoming: readonly DesktopFolderAttachment[]): boolean {
    return attachments.addSessionFolders(this.runtime, sessionId, incoming)
  }

  chooseSessionFolders(sessionIdInput?: string): Promise<boolean> {
    return attachments.chooseSessionFolders(this.runtime, sessionIdInput)
  }

  removeSessionFolder(sessionId: string, folderId: string): void {
    attachments.removeSessionFolder(this.runtime, sessionId, folderId)
  }

  chooseSessionAttachments(sessionIdInput?: string): Promise<boolean> {
    return attachments.chooseSessionAttachments(this.runtime, sessionIdInput)
  }

  importSessionImages(
    images: readonly DesktopDroppedImage[],
    sessionIdInput?: string,
  ): Promise<boolean> {
    return attachments.importSessionImages(this.runtime, images, sessionIdInput)
  }

  addSessionFiles(sessionId: string, files: readonly File[]): Promise<void> {
    return attachments.addSessionFiles(this.runtime, sessionId, files)
  }

  retrySessionFile(sessionId: string, id: string): Promise<void> {
    return attachments.retrySessionFile(this.runtime, sessionId, id)
  }

  removeSessionFile(sessionId: string, id: string): void {
    attachments.removeSessionFile(this.runtime, sessionId, id)
  }

  removeSessionAttachment(sessionId: string, index: number): void {
    attachments.removeSessionAttachment(this.runtime, sessionId, index)
  }

  clearSessionAttachments(
    sessionId: string,
    submittedAttachments?: readonly DesktopImageAttachment[],
  ): void {
    attachments.clearSessionAttachments(this.runtime, sessionId, submittedAttachments)
  }

  executeSessionCommand(lineInput: string, sessionIdInput?: string): Promise<boolean> {
    return controlsOps.executeSessionCommand(this.runtime, lineInput, sessionIdInput)
  }

  submitComposerInput(
    textInput: string,
    mode: 'queue' | 'steer' = 'queue',
    attachmentInput?: readonly DesktopImageAttachment[],
    sessionId = this.state.snapshot.selectedSessionId,
  ): Promise<boolean> {
    return composerOps.submitComposerInput(this.runtime, {
      textInput,
      mode,
      attachmentInput,
      sessionId,
    })
  }

  sendMessage(textInput: string, mode: 'queue' | 'steer' = 'queue'): Promise<boolean> {
    return this.submitComposerInput(textInput, mode)
  }

  retryFailedTurn(sessionIdInput?: string | null, fallbackText?: string): Promise<boolean> {
    return composerOps.retryFailedTurn(this.runtime, sessionIdInput, fallbackText)
  }

  launchHandoffSession(options: {
    readonly projectId?: string | null
    readonly cwd?: string | null
    readonly agentPreset?: string
    readonly modelSelection?: { readonly provider: string; readonly model: string }
    readonly prompt: string
    readonly activate?: boolean
  }): Promise<string | null> {
    return composerOps.launchHandoffSession(this.runtime, options)
  }

  cancelSession(sessionId = this.state.snapshot.selectedSessionId): Promise<void> {
    return sessionOps.cancelSession(this.runtime, sessionId)
  }

  openPlanPreview(sessionId: string, id: string, text: string, requestKey?: string): void {
    layoutOps.openPlanPreview(this.runtime, { sessionId, id, text, requestKey })
  }

  closePlanPreview(expectedSessionId?: string, expectedDocumentId?: string): void {
    layoutOps.closePlanPreview(this.runtime, expectedSessionId, expectedDocumentId)
  }

  captureIslandCollaborationIntent(): IslandCollaborationIntent | null {
    return layoutOps.captureIslandCollaborationIntent(this.state)
  }

  presentIslandCollaboration(
    intent: IslandCollaborationIntent,
    modeId: string,
    target: 'right' | 'main',
  ): boolean {
    return layoutOps.presentIslandCollaboration(this.runtime, intent, modeId, target)
  }

  initializeRightIsland(defaultIslandId: string | null): void {
    layoutOps.initializeRightIsland(this.runtime, defaultIslandId)
  }

  selectRightIsland(islandId: string): void {
    layoutOps.selectRightIsland(this.runtime, islandId)
  }

  setView(
    view: WorkspaceView,
    options?: { readonly syncNavigation?: boolean; readonly restoreChatView?: boolean },
  ): void {
    viewRouting.setView(this.runtime, view, options)
  }

  setNavigationView(view: WorkspaceView): void {
    viewRouting.setNavigationView(this.runtime, view)
  }

  configureModes(
    modes: readonly Pick<
      ModeContribution,
      'id' | 'mainIslandId' | 'sessionHome' | 'collapsePanelsOnEnter' | 'left'
    >[],
    islands: readonly Pick<IslandContribution, 'id' | 'placements'>[] = [],
  ): string | null {
    return layoutOps.configureWorkspaceModes(this.state, modes, islands)
  }

  openSettings(section?: string, options?: { readonly projectId?: string }): void {
    layoutOps.openSettings(this.runtime, section, options)
  }

  closeSettings(): void {
    layoutOps.closeSettings(this.runtime)
  }

  clearSettingsTarget(): void {
    layoutOps.clearSettingsTarget(this.runtime)
  }

  setBusyEnter(behavior: BusyEnterBehavior): void {
    layoutOps.setBusyEnter(this.runtime, behavior)
  }

  toggleNavigation(): void {
    layoutOps.toggleNavigation(this.runtime)
  }

  toggleInformation(): void {
    layoutOps.toggleInformation(this.runtime)
  }

  resizeNavigation(width: number): void {
    layoutOps.resizeNavigation(this.runtime, width)
  }

  resizeInformation(width: number): void {
    layoutOps.resizeInformation(this.runtime, width)
  }

  resizeComposer(height: number): void {
    layoutOps.resizeComposer(this.runtime, height)
  }

  resetComposerHeight(): void {
    layoutOps.resetComposerHeight(this.runtime)
  }

  setConversationWidth(width: number | null): void {
    layoutOps.setConversationWidth(this.runtime, width)
  }

  setPanelCapsulesPersistent(persistent: boolean): void {
    layoutOps.setPanelCapsulesPersistent(this.runtime, persistent)
  }

  resetPanelWidth(panel: PanelName): void {
    layoutOps.resetPanelWidth(this.runtime, panel)
  }

  exportSelectedSessionLog(
    sessionId = this.state.snapshot.selectedSessionId,
  ): Promise<DesktopSessionLogExportResult> {
    return sessionAdmin.exportSelectedSessionLog(this.runtime, sessionId)
  }

  updateSettings(patch: Parameters<DesktopBridge['settings']['update']>[0]): Promise<boolean> {
    return layoutOps.updateSettings(this.runtime, patch)
  }

  chooseBackground(layer: BackgroundLayer, targetAspectRatio: number): Promise<void> {
    return layoutOps.chooseBackground(this.runtime, layer, targetAspectRatio)
  }

  clearBackground(layer: BackgroundLayer): Promise<void> {
    return layoutOps.clearBackground(this.runtime, layer)
  }

  callHost(operation: string, payload: Record<string, unknown> = {}): Promise<unknown> {
    return projectOps.callHost(this.runtime, operation, payload)
  }

  listFileReferences(
    sessionId: string,
    query: string,
  ): Promise<readonly DesktopFileReferenceCandidate[]> {
    return projectOps.listFileReferences(this.runtime, sessionId, query)
  }

  resolveDroppedProjectFiles(
    files: readonly File[],
    sessionId = this.state.snapshot.selectedSessionId,
  ): Promise<readonly DesktopFileReferenceCandidate[]> {
    return projectOps.resolveDroppedProjectFiles(this.runtime, files, sessionId)
  }

  clearError(expected?: string | null): void {
    layoutOps.clearError(this.runtime, expected)
  }

  callProject(
    operation: DesktopProjectOperation,
    payload: Record<string, unknown> = {},
    overrideProject?: ProjectSummary,
  ): Promise<unknown> {
    return projectOps.callProject(this.runtime, operation, payload, overrideProject)
  }

  revealProject(projectId: string): Promise<boolean> {
    return projectOps.revealProject(this.runtime, projectId)
  }

  setActiveAcpProjectId(projectId: string | null): void {
    navOps.setActiveAcpProjectId(this.runtime, projectId)
  }

  selectedProject(): ProjectSummary | undefined {
    return navOps.getSelectedProject(this.state.snapshot)
  }

  focusedProject(): ProjectSummary | undefined {
    return navOps.getFocusedProject(this.state.snapshot)
  }

  selectedSession(): SessionSummary | undefined {
    return navOps.getSelectedSession(this.state.snapshot)
  }

  focusedSessions(): SessionSummary[] {
    return navOps.getFocusedSessions(this.state.snapshot)
  }
}
