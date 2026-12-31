/**
 * 工作台视图布局、右侧浮岛、计划预览、浮岛协同与设置面板操作模块。
 * 运行在 renderer；持久化左右面板尺寸与折叠偏好，不持有独立的订阅或定时器资源。
 */

import {
  COMPOSER_HEIGHT_RANGE,
  clampComposerHeight,
  clampConversationWidth,
  clampPanelWidth,
  defaultPanelWidth,
  persistComposerHeight,
  persistConversationWidth,
  persistPanelCapsulesPersistent,
  persistPanelCollapsed,
  persistPanelWidth,
  type PanelName,
} from '../../domain/panel-layout.ts'
import type { BusyEnterBehavior } from '../../domain/session-controls.ts'
import type { BackgroundLayer, DesktopBridge } from '../../platform/contracts.ts'
import type { IslandContribution, ModeContribution } from '../../plugins/registry.ts'
import { computeCenteredBackgroundCrop, formatStoreError } from './store-helpers.ts'
import type {
  IslandCollaborationIntent,
  WorkspaceMutableState,
  WorkspaceSnapshot,
  WorkspaceStoreRuntime,
} from './store-types.ts'
import { transitionWorkspaceView, type WorkspaceView } from './view.ts'

const MAX_OPENED_PLAN_REVIEWS = 128
const MAX_PLAN_PREVIEW_TEXT_LENGTH = 256 * 1024
const MAX_RIGHT_ISLAND_ID_LENGTH = 200

/** 判断指定视图是否属于对话类主视图（原生对话、轨迹或 ACP）。 */
export function isChatView(state: WorkspaceMutableState, view: WorkspaceView): boolean {
  return view === state.sessionHomeModeId || view === 'trajectory' || view === 'acp'
}

/** 判断指定模式是否支持同步更新左侧导航视图。 */
export function supportsNavigationView(state: WorkspaceMutableState, view: WorkspaceView): boolean {
  if (state.navigationModeIds !== null) return state.navigationModeIds.has(view)
  return !['trajectory', 'terminal', 'browser', 'plugins'].includes(view)
}

/**
 * 计算工作模式切换后的临时面板折叠补丁。
 * 进入声明了临时收起的模式时暂存原折叠状态，离开后恢复；不改写持久化布局偏好。
 */
export function buildViewTransitionPatch(
  state: WorkspaceMutableState,
  view: WorkspaceView,
): Partial<WorkspaceSnapshot> {
  const transition = transitionWorkspaceView(
    state.snapshot,
    state.temporaryPanelRestore,
    view,
    state.panelCollapseModes.get(view) ?? false,
  )
  state.temporaryPanelRestore = transition.restore
  return transition.patch
}

/** 同步已加载插件声明的工作区模式与浮岛投放约束，返回会话默认入口模式 ID。 */
export function configureWorkspaceModes(
  state: WorkspaceMutableState,
  modes: readonly Pick<
    ModeContribution,
    'id' | 'mainIslandId' | 'sessionHome' | 'collapsePanelsOnEnter' | 'left'
  >[],
  islands: readonly Pick<IslandContribution, 'id' | 'placements'>[] = [],
): string | null {
  state.panelCollapseModes = new Map(
    modes.map(mode => [mode.id, mode.collapsePanelsOnEnter ?? false]),
  )
  state.navigationModeIds = new Set(
    modes
      .filter(
        mode =>
          mode.left !== undefined &&
          mode.collapsePanelsOnEnter !== true &&
          !['trajectory', 'terminal', 'browser', 'command-watch', 'subagent-watch'].includes(
            mode.id,
          ),
      )
      .map(mode => mode.id),
  )
  state.modeMainIslandIds = new Map(modes.map(mode => [mode.id, mode.mainIslandId]))
  state.islandPlacements = new Map(islands.map(island => [island.id, island.placements]))
  const homeMode = modes.find(mode => mode.sessionHome) ?? modes[0]
  if (homeMode !== undefined) {
    state.sessionHomeModeId = homeMode.id
    state.sessionHomeIslandId = homeMode.mainIslandId
  }
  return homeMode?.id ?? null
}

/** 读取指定会话当前的右侧浮岛手动选择修订号。 */
export function getRightSelectionRevision(state: WorkspaceMutableState, sessionId: string): number {
  return state.sessionRightSelectionRevisions.get(sessionId) ?? 0
}

/** 恢复主区浮岛协同占用前的右侧浮岛选择；若用户期间手动切换过其他栏则尊重用户选择。 */
export function restoreIslandCollaboration(state: WorkspaceMutableState, sessionId: string): void {
  const collaboration = state.sessionIslandCollaborations.get(sessionId)
  if (collaboration === undefined) return
  state.sessionIslandCollaborations.delete(sessionId)
  const current = state.sessionRightSelections.get(sessionId)
  const manuallyChanged =
    getRightSelectionRevision(state, sessionId) !== collaboration.rightSelectionRevision
  const restored =
    manuallyChanged && current !== undefined && current !== collaboration.companionIslandId
      ? current
      : collaboration.previousRightIslandId
  state.sessionRightSelections.set(sessionId, restored ?? null)
}

/** 切换会话或回到对话主页时生成右侧浮岛恢复补丁，并收起临时计划预览。 */
export function buildRightLayoutPatch(
  state: WorkspaceMutableState,
  sessionId: string | null,
): Pick<WorkspaceSnapshot, 'activeRightIslandId' | 'rightIslandsInitialized'> &
  Partial<Pick<WorkspaceSnapshot, 'planPreview' | 'informationCollapsed'>> {
  const snapshot = state.snapshot
  const preview = snapshot.planPreview
  const planPatch =
    preview === null
      ? {}
      : {
          planPreview: null,
          ...(snapshot.activeRightIslandId === 'plan-preview'
            ? { informationCollapsed: preview.previousInformationCollapsed }
            : {}),
        }
  if (sessionId !== null) restoreIslandCollaboration(state, sessionId)
  if (sessionId === null || !state.sessionRightSelections.has(sessionId)) {
    return { ...planPatch, activeRightIslandId: null, rightIslandsInitialized: false }
  }
  return {
    ...planPatch,
    activeRightIslandId: state.sessionRightSelections.get(sessionId) ?? null,
    rightIslandsInitialized: true,
  }
}

function resolvePlanPreviewRestoreBaseline(
  snapshot: WorkspaceSnapshot,
  sessionId: string,
): { readonly previousRightIslandId: string; readonly previousInformationCollapsed: boolean } {
  const previous = snapshot.planPreview
  const reusingActivePreview =
    snapshot.activeRightIslandId === 'plan-preview' && previous?.sessionId === sessionId
  if (reusingActivePreview && previous !== null) {
    return {
      previousRightIslandId: previous.previousRightIslandId,
      previousInformationCollapsed: previous.previousInformationCollapsed,
    }
  }
  const previousRightIslandId =
    snapshot.activeRightIslandId === 'plan-preview'
      ? 'session-info'
      : (snapshot.activeRightIslandId ?? 'session-info')
  return {
    previousRightIslandId,
    previousInformationCollapsed: snapshot.informationCollapsed,
  }
}

/**
 * 在右侧栏临时展开计划全文审阅视图；带 `requestKey` 时同一会话内仅自动打开一次。
 * 临时展开不改写会话的常规右侧栏选择或持久折叠偏好。
 */
export function openPlanPreview(
  runtime: WorkspaceStoreRuntime,
  options: {
    readonly sessionId: string
    readonly id: string
    readonly text: string
    readonly requestKey?: string | undefined
  },
): void {
  const { state } = runtime
  const snapshot = state.snapshot
  const { sessionId, id, text, requestKey } = options
  if (
    sessionId !== snapshot.selectedSessionId ||
    !text.trim() ||
    text.length > MAX_PLAN_PREVIEW_TEXT_LENGTH
  ) {
    return
  }
  if (requestKey !== undefined) {
    const key = `${sessionId}:${requestKey}`
    if (state.openedPlanReviews.has(key)) return
    state.openedPlanReviews.add(key)
    if (state.openedPlanReviews.size > MAX_OPENED_PLAN_REVIEWS) {
      const oldest = state.openedPlanReviews.values().next().value
      if (oldest !== undefined) state.openedPlanReviews.delete(oldest)
    }
  }
  const baseline = resolvePlanPreviewRestoreBaseline(snapshot, sessionId)
  runtime.commit({
    planPreview: {
      sessionId,
      id,
      text,
      previousRightIslandId: baseline.previousRightIslandId,
      previousInformationCollapsed: baseline.previousInformationCollapsed,
    },
    activeRightIslandId: 'plan-preview',
    rightIslandsInitialized: true,
    informationCollapsed: false,
  })
}

/** 关闭当前计划预览并按进入前基线恢复右侧栏与折叠状态。 */
export function closePlanPreview(
  runtime: WorkspaceStoreRuntime,
  expectedSessionId?: string,
  expectedDocumentId?: string,
): void {
  const snapshot = runtime.getSnapshot()
  const preview = snapshot.planPreview
  if (preview?.sessionId !== snapshot.selectedSessionId) return
  if (
    (expectedSessionId !== undefined && preview.sessionId !== expectedSessionId) ||
    (expectedDocumentId !== undefined && preview.id !== expectedDocumentId)
  ) {
    return
  }
  runtime.commit({
    planPreview: null,
    ...(snapshot.activeRightIslandId === 'plan-preview'
      ? {
          activeRightIslandId: preview.previousRightIslandId,
          informationCollapsed: preview.previousInformationCollapsed,
        }
      : {}),
  })
}

/** 在异步协同动作开始前捕获当前会话与右侧手动选择代次。 */
export function captureIslandCollaborationIntent(
  state: WorkspaceMutableState,
): IslandCollaborationIntent | null {
  const sessionId = state.snapshot.selectedSessionId
  if (sessionId === null) return null
  return {
    sessionId,
    rightSelectionRevision: getRightSelectionRevision(state, sessionId),
  }
}

/** 按声明的浮岛投放权限将目标模式呈现在右侧栏或主区，并校验会话与代次避免迟到覆写。 */
export function presentIslandCollaboration(
  runtime: WorkspaceStoreRuntime,
  intent: IslandCollaborationIntent,
  modeId: string,
  target: 'right' | 'main',
): boolean {
  const { state, storage } = runtime
  const snapshot = state.snapshot
  if (
    snapshot.selectedSessionId !== intent.sessionId ||
    getRightSelectionRevision(state, intent.sessionId) !== intent.rightSelectionRevision
  ) {
    return false
  }
  const targetIslandId = state.modeMainIslandIds.get(modeId)
  if (
    targetIslandId === undefined ||
    !state.islandPlacements.get(targetIslandId)?.includes('main')
  ) {
    return false
  }
  if (target === 'right' && !state.islandPlacements.get(targetIslandId)?.includes('right')) {
    return false
  }
  if (
    target === 'main' &&
    (targetIslandId === state.sessionHomeIslandId ||
      !state.islandPlacements.get(state.sessionHomeIslandId)?.includes('right'))
  ) {
    return false
  }

  closePlanPreview(runtime)
  if (state.modeMainIslandIds.get(state.snapshot.activeView) === targetIslandId) return true
  const previousRightIslandId = state.snapshot.activeRightIslandId
  if (target === 'right') {
    state.sessionRightSelections.set(intent.sessionId, targetIslandId)
    runtime.commit({
      activeRightIslandId: targetIslandId,
      rightIslandsInitialized: true,
      informationCollapsed: false,
    })
    persistPanelCollapsed(storage, 'information', false)
    return true
  }

  state.sessionRightSelections.set(intent.sessionId, state.sessionHomeIslandId)
  state.sessionIslandCollaborations.set(intent.sessionId, {
    previousRightIslandId,
    rightSelectionRevision: intent.rightSelectionRevision,
    companionIslandId: state.sessionHomeIslandId,
  })
  runtime.commit({
    ...buildViewTransitionPatch(state, modeId),
    activeRightIslandId: state.sessionHomeIslandId,
    rightIslandsInitialized: true,
    informationCollapsed: false,
  })
  persistPanelCollapsed(storage, 'information', false)
  return true
}

/** 为尚未建立右侧现场的会话设置一次默认右侧浮岛。 */
export function initializeRightIsland(
  runtime: WorkspaceStoreRuntime,
  defaultIslandId: string | null,
): void {
  const { state } = runtime
  if (state.snapshot.rightIslandsInitialized) return
  const id = defaultIslandId?.trim() || null
  if (state.snapshot.selectedSessionId !== null) {
    state.sessionRightSelections.set(state.snapshot.selectedSessionId, id)
  }
  runtime.commit({ activeRightIslandId: id, rightIslandsInitialized: true })
}

/** 手动切换当前右侧浮岛并推进手动选择代次，同时展开右栏且持久化展开状态。 */
export function selectRightIsland(runtime: WorkspaceStoreRuntime, islandId: string): void {
  const { state, storage } = runtime
  const id = islandId.trim()
  if (id === '' || id.length > MAX_RIGHT_ISLAND_ID_LENGTH) return
  const sessionId = state.snapshot.selectedSessionId
  if (sessionId !== null) {
    state.sessionRightSelections.set(sessionId, id)
    state.sessionRightSelectionRevisions.set(
      sessionId,
      getRightSelectionRevision(state, sessionId) + 1,
    )
  }
  if (state.temporaryPanelRestore !== null) {
    state.temporaryPanelRestore = {
      ...state.temporaryPanelRestore,
      informationCollapsed: false,
    }
  }
  runtime.commit({
    activeRightIslandId: id,
    rightIslandsInitialized: true,
    rightIslandSelectionRequest: {
      islandId: id,
      revision: (state.snapshot.rightIslandSelectionRequest?.revision ?? 0) + 1,
    },
    planPreview: null,
    informationCollapsed: false,
  })
  persistPanelCollapsed(storage, 'information', false)
}

/** 打开设置对话框并可定位到指定分组或受管项目。 */
export function openSettings(
  runtime: WorkspaceStoreRuntime,
  section?: string,
  options?: { readonly projectId?: string },
): void {
  runtime.commit({
    settingsOpen: true,
    settingsSection: section ?? null,
    settingsFocusProjectId: options?.projectId ?? null,
    settingsError: null,
  })
}

/** 关闭设置对话框并清空定位目标与错误提示。 */
export function closeSettings(runtime: WorkspaceStoreRuntime): void {
  runtime.commit({
    settingsOpen: false,
    settingsSection: null,
    settingsFocusProjectId: null,
    settingsError: null,
  })
}

/** 清空设置页待消费的定位分组与项目焦点。 */
export function clearSettingsTarget(runtime: WorkspaceStoreRuntime): void {
  const snapshot = runtime.getSnapshot()
  if (snapshot.settingsSection === null && snapshot.settingsFocusProjectId === null) return
  runtime.commit({ settingsSection: null, settingsFocusProjectId: null })
}

/** 切换运行中按回车时的默认提交行为（排队或插队）。 */
export function setBusyEnter(runtime: WorkspaceStoreRuntime, behavior: BusyEnterBehavior): void {
  runtime.commit({ busyEnter: behavior })
}

/** 切换左侧导航栏折叠状态；整页临时收起模式下不覆写持久化偏好。 */
export function toggleNavigation(runtime: WorkspaceStoreRuntime): void {
  const { state, storage } = runtime
  const navigationCollapsed = !state.snapshot.navigationCollapsed
  runtime.commit({ navigationCollapsed })
  const isFullTemporaryCollapse =
    state.temporaryPanelRestore !== null &&
    state.panelCollapseModes.get(state.snapshot.activeView) === true
  if (isFullTemporaryCollapse) return
  if (state.temporaryPanelRestore !== null) {
    state.temporaryPanelRestore = { ...state.temporaryPanelRestore, navigationCollapsed }
  }
  persistPanelCollapsed(storage, 'navigation', navigationCollapsed)
}

/** 切换右侧信息栏折叠状态，同步更新临时恢复基线并持久化。 */
export function toggleInformation(runtime: WorkspaceStoreRuntime): void {
  const { state, storage } = runtime
  const informationCollapsed = !state.snapshot.informationCollapsed
  runtime.commit({ informationCollapsed })
  if (state.temporaryPanelRestore !== null) {
    state.temporaryPanelRestore = { ...state.temporaryPanelRestore, informationCollapsed }
  }
  persistPanelCollapsed(storage, 'information', informationCollapsed)
}

/** 调整左侧导航栏宽度并自动展开，按需持久化展开偏好。 */
export function resizeNavigation(runtime: WorkspaceStoreRuntime, width: number): void {
  const { state, storage } = runtime
  const navigationWidth = clampPanelWidth('navigation', width)
  runtime.commit({ navigationWidth, navigationCollapsed: false })
  persistPanelWidth(storage, 'navigation', navigationWidth)
  const isFullTemporaryCollapse =
    state.temporaryPanelRestore !== null &&
    state.panelCollapseModes.get(state.snapshot.activeView) === true
  if (isFullTemporaryCollapse) return
  if (state.temporaryPanelRestore !== null) {
    state.temporaryPanelRestore = { ...state.temporaryPanelRestore, navigationCollapsed: false }
  }
  persistPanelCollapsed(storage, 'navigation', false)
}

/** 调整右侧信息栏宽度并自动展开，同步更新临时恢复基线与持久化偏好。 */
export function resizeInformation(runtime: WorkspaceStoreRuntime, width: number): void {
  const { state, storage } = runtime
  const informationWidth = clampPanelWidth('information', width)
  runtime.commit({ informationWidth, informationCollapsed: false })
  persistPanelWidth(storage, 'information', informationWidth)
  if (state.temporaryPanelRestore !== null) {
    state.temporaryPanelRestore = { ...state.temporaryPanelRestore, informationCollapsed: false }
  }
  persistPanelCollapsed(storage, 'information', false)
}

/** 调整底部输入框高度并持久化。 */
export function resizeComposer(runtime: WorkspaceStoreRuntime, height: number): void {
  const composerHeight = clampComposerHeight(height)
  runtime.commit({ composerHeight })
  persistComposerHeight(runtime.storage, composerHeight)
}

/** 将底部输入框高度重置为默认值并持久化。 */
export function resetComposerHeight(runtime: WorkspaceStoreRuntime): void {
  resizeComposer(runtime, COMPOSER_HEIGHT_RANGE.defaultValue)
}

/** 调整对话内容区最大可读宽度并持久化。 */
export function setConversationWidth(runtime: WorkspaceStoreRuntime, width: number | null): void {
  const conversationWidth = clampConversationWidth(width)
  runtime.commit({ conversationWidth })
  persistConversationWidth(runtime.storage, conversationWidth)
}

/** 保持浮岛折叠胶囊为按需显隐模式并写回存储。 */
export function setPanelCapsulesPersistent(
  runtime: WorkspaceStoreRuntime,
  _persistent: boolean,
): void {
  runtime.commit({ panelCapsulesPersistent: false })
  persistPanelCapsulesPersistent(runtime.storage, false)
}

/** 将指定侧栏宽度恢复为默认值，不改变其当前折叠状态。 */
export function resetPanelWidth(runtime: WorkspaceStoreRuntime, panel: PanelName): void {
  const width = defaultPanelWidth(panel)
  if (panel === 'navigation') runtime.commit({ navigationWidth: width })
  else runtime.commit({ informationWidth: width })
  persistPanelWidth(runtime.storage, panel, width)
}

/** 通过桌面桥更新持久化设置；排序模式成功写盘后清理在途同步标记。 */
export async function updateSettings(
  runtime: WorkspaceStoreRuntime,
  patch: Parameters<DesktopBridge['settings']['update']>[0],
): Promise<boolean> {
  try {
    const nextSettings = await runtime.bridge.settings.update(patch)
    runtime.commit({ settings: nextSettings, settingsError: null })
    if (patch.projectSortMode !== undefined) {
      runtime.state.pendingManualSortModeSync = false
      runtime.state.confirmedProjectSortMode = null
    }
    return true
  } catch (error) {
    runtime.commit({ settingsError: formatStoreError(error) })
    return false
  }
}

/** 选择自定义背景图并按目标画布宽高比自动居中裁剪后应用。 */
export async function chooseBackground(
  runtime: WorkspaceStoreRuntime,
  layer: BackgroundLayer,
  targetAspectRatio: number,
): Promise<void> {
  try {
    const selection = await runtime.bridge.settings.chooseBackground({ layer, targetAspectRatio })
    if (selection === null) return
    const crop = computeCenteredBackgroundCrop(selection)
    const nextSettings = await runtime.bridge.settings.applyBackground({
      selectionId: selection.id,
      crop,
    })
    runtime.commit({ settings: nextSettings, settingsError: null })
  } catch (error) {
    runtime.commit({ settingsError: formatStoreError(error) })
  }
}

/** 清除指定图层的自定义背景图并同步设置快照。 */
export async function clearBackground(
  runtime: WorkspaceStoreRuntime,
  layer: BackgroundLayer,
): Promise<void> {
  try {
    const nextSettings = await runtime.bridge.settings.clearBackground(layer)
    runtime.commit({ settings: nextSettings, settingsError: null })
  } catch (error) {
    runtime.commit({ settingsError: formatStoreError(error) })
  }
}

/** 清空当前全局错误提示；若指定了 `expected` 则仅在文案匹配时清除。 */
export function clearError(runtime: WorkspaceStoreRuntime, expected?: string | null): void {
  if (expected !== undefined && expected !== runtime.getSnapshot().error) return
  runtime.commit({ error: null })
}
