import { ChevronDown, ChevronUp } from 'lucide-react'
import { memo, useCallback, useRef } from 'react'
import {
  normalizeSessionEvents,
  projectConversation,
} from '../../../../../../../shared/session-projection.js'
import type { DesktopImageAttachment } from '../../../../../platform/contracts.ts'
import type {
  OptimisticUserMessage,
  WorkspaceSnapshot,
} from '../../../../../models/workspace/store.ts'
import { useWorkspaceStore } from '../../../../../hooks/useWorkspace.ts'
import { shallowEqual, useWorkspaceSelector } from '../../../../../hooks/useWorkspaceSelector.ts'
import { useElementWidthAtLeast } from '../../../../../hooks/useElementWidth.ts'
import { useProjectWorkspace } from '../../../../../features/project-workspace/ProjectWorkspaceProvider.tsx'
import { ConversationView } from '../../../../../features/conversation/ConversationView.tsx'
import { EmptyConversation } from '../../../../../features/conversation/EmptyConversation.tsx'
import { QueueDock } from '../../../../../features/conversation/QueueDock.tsx'
import { Composer } from '../../../../../features/composer/Composer.tsx'
import { ComposerTodos } from '../../../../../features/composer/ComposerTodos.tsx'
import { ComposerWorkspaceBar } from '../../../../../features/composer/ComposerWorkspaceBar.tsx'
import { useComposerDockShellFlags } from '../../../../../features/composer/useComposerDockShellFlags.ts'
import { parseHubTodos } from '../../../../../domain/session-hub.ts'
import { WORK_PROJECT_ID } from '../../../../../domain/project.ts'
import { PendingInteractionPanel } from '../../../../../features/composer/PendingInteractionPanel.tsx'
import { ElasticPress } from '../../../../../shared/ui/ElasticPress.tsx'
import { ComposerDivider } from '../../PanelDividers.tsx'
import { SessionPresetPicker } from '../../rightpanel/chat-rightpanel/SessionPresetPicker.tsx'

function resolveNewSessionProject(snapshot: WorkspaceSnapshot) {
  if (snapshot.newSessionProjectId === null) return undefined
  if (snapshot.newSessionProjectId === WORK_PROJECT_ID) {
    return snapshot.workProject ?? undefined
  }
  return snapshot.projects.find(item => item.id === snapshot.newSessionProjectId)
}

function resolveEmptyConversationCopy(options: {
  readonly newSessionProject: ReturnType<typeof resolveNewSessionProject>
  readonly newSessionDraftActive: boolean
  readonly inWorkMode: boolean
  readonly hasProjects: boolean
}): { readonly title: string; readonly description: string } {
  const { newSessionProject, newSessionDraftActive, inWorkMode, hasProjects } = options
  if (newSessionDraftActive && newSessionProject !== undefined) {
    return {
      title:
        newSessionProject.id === WORK_PROJECT_ID
          ? '开始 Work 对话'
          : `在 ${newSessionProject.name} 中开始新会话`,
      description: '输入并发送第一条消息后才会创建会话。',
    }
  }
  if (inWorkMode) {
    return {
      title: '开始 Work 对话',
      description: '无需绑定代码仓库，可直接用于日常文档、调研、浏览器或数据库协作。',
    }
  }
  if (!hasProjects) {
    return {
      title: '从一个项目聊天开始',
      description: '先在左侧打开目录，或切到 Work 模式直接开始对话。',
    }
  }
  return {
    title: '从一个项目聊天开始',
    description: '选择左侧已有聊天，或在当前项目中新建聊天。',
  }
}

function buildNewSessionOptimisticMessages(
  rawDraft: string,
): readonly OptimisticUserMessage[] | undefined {
  const text = rawDraft.trim()
  if (text === '') return undefined
  return [
    {
      clientId: 'optimistic-new-session',
      sessionId: '__new__',
      text,
      time: Date.now(),
      afterSeq: -1,
      images: [],
      fileAttachments: [],
    },
  ]
}

function extractLastUserFallbackText(history: unknown): string | undefined {
  const projected = projectConversation(normalizeSessionEvents(history))
  return projected.findLast(item => item.type === 'user')?.text
}

/** 聊天主面板使用区域入口合并后的 Session 历史，选择和消息操作仍由原 Store 持有。 */
export const ChatMainPanel = memo(function ChatMainPanel({
  history,
  snapshot,
  liveSnapshot = snapshot,
}: {
  history: unknown
  snapshot: WorkspaceSnapshot
  liveSnapshot?: WorkspaceSnapshot
}) {
  const store = useWorkspaceStore()
  const projectWorkspace = useProjectWorkspace()
  const { openFileFromConversation } = projectWorkspace
  const openFileMain = useCallback(
    (relativePath: string, line?: number) => {
      void openFileFromConversation(relativePath, line)
    },
    [openFileFromConversation],
  )
  const session = snapshot.sessions.find(item => item.sessionId === snapshot.selectedSessionId)
  const activeSessionId = session?.sessionId ?? null
  const handleOpenPlan = useCallback(
    (id: string, text: string) => {
      if (activeSessionId !== null) store.openPlanPreview(activeSessionId, id, text)
    },
    [activeSessionId, store],
  )
  const handleLoadOlder = useCallback(
    () =>
      activeSessionId === null ? Promise.resolve(false) : store.loadOlderHistory(activeSessionId),
    [activeSessionId, store],
  )
  const handleQuoteMessage = useCallback(
    (quoted: string) => {
      if (activeSessionId === null) return
      const current = store.getSnapshot().sessionDrafts[activeSessionId] ?? ''
      const next = current.trim() === '' ? quoted : `${current.trimEnd()}\n\n${quoted}`
      store.setSessionDraft(activeSessionId, next)
      requestAnimationFrame(() => {
        const input = document.querySelector<HTMLTextAreaElement>(
          '.composer-card:not([data-acp-composer]):not([data-subagent-composer]) textarea',
        )
        if (input) {
          input.focus()
          input.setSelectionRange(input.value.length, input.value.length)
        }
      })
    },
    [activeSessionId, store],
  )
  const handleSendImageToComposer = useCallback(
    (image: DesktopImageAttachment) => {
      if (activeSessionId === null) return
      const added = store.appendVerifiedImageAttachment(activeSessionId, image)
      if (!added) return
      requestAnimationFrame(() => {
        const input = document.querySelector<HTMLTextAreaElement>(
          '.composer-card:not([data-acp-composer]):not([data-subagent-composer]) textarea',
        )
        input?.focus()
      })
    },
    [activeSessionId, store],
  )
  const handleRetryTurn = useCallback(async (): Promise<boolean> => {
    if (activeSessionId === null || typeof store.retryFailedTurn !== 'function') return false
    return store.retryFailedTurn(activeSessionId, extractLastUserFallbackText(history))
  }, [activeSessionId, history, store])
  const newSessionProject = resolveNewSessionProject(snapshot)
  const newSessionDraftActive =
    newSessionProject !== undefined &&
    (newSessionProject.id === WORK_PROJECT_ID ||
      snapshot.selectedProjectId === null ||
      snapshot.selectedProjectId === newSessionProject.id)
  const isBottomPreset = snapshot.settings?.emptyConversationPosition === 'bottom'
  if (session === undefined) {
    if (newSessionDraftActive && liveSnapshot.sendingNewSession) {
      const optimisticFirst = buildNewSessionOptimisticMessages(liveSnapshot.newSessionDraft)
      return (
        <ConversationView
          history={[]}
          pendingSend
          {...(optimisticFirst === undefined ? {} : { optimisticMessages: optimisticFirst })}
        />
      )
    }
    const inWorkMode = snapshot.selectedProjectId === WORK_PROJECT_ID
    const emptyCopy = resolveEmptyConversationCopy({
      newSessionProject,
      newSessionDraftActive,
      inWorkMode,
      hasProjects: snapshot.projects.length > 0,
    })
    return (
      <EmptyConversation
        title={emptyCopy.title}
        description={emptyCopy.description}
        preset={
          !isBottomPreset && (newSessionDraftActive || inWorkMode) ? (
            <SessionPresetPicker />
          ) : undefined
        }
      />
    )
  }
  return (
    <ConversationView
      emptyState={
        <EmptyConversation
          title="这个对话还没有消息"
          description="在下方输入任务，开始这段对话。"
          preset={!isBottomPreset ? <SessionPresetPicker /> : undefined}
        />
      }
      onOpenPlan={handleOpenPlan}
      history={history}
      turnOutline={historyTurnOutline(snapshot.history) ?? session.projections?.values?.turnOutline}
      sessionId={session?.sessionId ?? null}
      scrollPositions={store.conversationScrollPositions}
      running={
        liveSnapshot.sessions.find(item => item.sessionId === session.sessionId)?.running ===
          true ||
        liveSnapshot.awaitingResponseSessionIds.includes(session.sessionId) ||
        (liveSnapshot.selectedSessionId === session.sessionId && liveSnapshot.sendingMessage)
      }
      pendingSend={liveSnapshot.awaitingResponseSessionIds.includes(session.sessionId)}
      optimisticMessages={liveSnapshot.optimisticUserMessages?.[session.sessionId]}
      loading={snapshot.loadingHistory}
      loadingOlder={snapshot.loadingOlderHistory}
      hasMore={snapshot.historyHasMore}
      {...(snapshot.historyError === null ? {} : { error: snapshot.historyError })}
      onLoadOlder={handleLoadOlder}
      projectCwd={session.cwd}
      onOpenFile={openFileMain}
      onSendImageToComposer={handleSendImageToComposer}
      onQuoteMessage={handleQuoteMessage}
      onRetryTurn={handleRetryTurn}
    />
  )
})

function historyTurnOutline(history: unknown): unknown {
  if (typeof history !== 'object' || history === null || !('projections' in history))
    return undefined
  const projections = history.projections
  if (typeof projections !== 'object' || projections === null || !('values' in projections))
    return undefined
  const values = projections.values
  return typeof values === 'object' && values !== null && 'turnOutline' in values
    ? values.turnOutline
    : undefined
}

/** 读数条整条保留所需的最小 dock 宽度：仅图标形态约 116px，180 留出居中余量；
 *  更早的文字降级由 ComposerStatus.module.css 的容器查询按同一 dock 宽度处理。 */
const READINGS_DOCK_MIN_WIDTH = 180

function ComposerCollapseToggle({
  collapsed,
  onToggle,
}: {
  readonly collapsed: boolean
  readonly onToggle: () => void
}) {
  const label = collapsed ? '展开输入框' : '收起输入框'
  return (
    <div className={`composer-dock__toggle-slot${collapsed ? ' is-collapsed' : ''}`}>
      <ElasticPress>
        <button
          type="button"
          className={`composer-dock__toggle${collapsed ? ' is-collapsed' : ''}`}
          aria-label={label}
          aria-expanded={!collapsed}
          title={label}
          onClick={onToggle}
        >
          {collapsed ? (
            <ChevronUp size={13} aria-hidden="true" />
          ) : (
            <ChevronDown size={13} aria-hidden="true" />
          )}
          <span>{label}</span>
        </button>
      </ElasticPress>
    </div>
  )
}

/**
 * 输入区与待响应交互共用位置，由对话或轨迹中央区域持有。
 *
 * 会话仪表盘在两种平台始终保留，按输入区宽度收起次要文字，不受右侧栏显隐影响。
 * 轨迹视图允许手动收起输入区，但收到待响应交互时必须重新呈现以免遗漏审批。
 */
export function ChatComposer({
  collapsible = false,
  collapsed = false,
  visible = true,
  onCollapsedChange,
}: {
  readonly collapsible?: boolean
  readonly collapsed?: boolean
  readonly visible?: boolean
  readonly onCollapsedChange?: (collapsed: boolean) => void
} = {}) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSelector(
    state => ({
      pendingInteraction: state.pendingInteractions?.[0],
      selectedProjectId: state.selectedProjectId,
      newSessionProjectId: state.newSessionProjectId,
      selectedSessionId: state.selectedSessionId,
      navigationCollapsed: state.navigationCollapsed,
      projects: state.projects,
      workProject: state.workProject,
      emptyConversationPosition: state.settings?.emptyConversationPosition,
      sessionQueue: state.sessionQueue,
      queueUpdatingIds: state.queueUpdatingIds,
      awaitingResponseSessionIds: state.awaitingResponseSessionIds,
      sendingMessage: state.sendingMessage,
      session: state.sessions?.find(item => item.sessionId === state.selectedSessionId),
    }),
    shallowEqual,
  )
  const dockRef = useRef<HTMLDivElement>(null)
  useComposerDockShellFlags(dockRef, visible)
  const dockFitsReadings = useElementWidthAtLeast(dockRef, READINGS_DOCK_MIN_WIDTH)
  const pendingInteraction = snapshot.pendingInteraction
  const showReadings = dockFitsReadings
  const session = snapshot.session
  const todos = parseHubTodos(session?.projections?.values?.todos)
  const isDraftSession = session === undefined || session.blank === true
  const inWorkMode =
    snapshot.selectedProjectId === WORK_PROJECT_ID ||
    (session === undefined && snapshot.newSessionProjectId === WORK_PROJECT_ID)
  const isBottomPreset = snapshot.emptyConversationPosition === 'bottom'
  const hasDraftProject =
    snapshot.newSessionProjectId !== null &&
    ((snapshot.newSessionProjectId === WORK_PROJECT_ID &&
      snapshot.workProject !== null &&
      snapshot.workProject !== undefined) ||
      (snapshot.newSessionProjectId !== WORK_PROJECT_ID &&
        (snapshot.projects ?? []).some(
          item =>
            item.id === snapshot.newSessionProjectId &&
            (snapshot.selectedProjectId === null || snapshot.selectedProjectId === item.id),
        )))
  const showCompactPreset =
    pendingInteraction === undefined &&
    isBottomPreset &&
    isDraftSession &&
    (session !== undefined || hasDraftProject || inWorkMode)
  const showWorkspaceBar =
    pendingInteraction === undefined &&
    ((!inWorkMode && (isDraftSession || snapshot.navigationCollapsed === true)) ||
      showCompactPreset)
  const effectiveCollapsed = collapsible && collapsed && pendingInteraction === undefined
  const replyActive =
    session !== undefined &&
    (session.running === true ||
      snapshot.awaitingResponseSessionIds?.includes(session.sessionId) === true ||
      snapshot.sendingMessage === true)
  const focusComposerTextarea = useCallback(() => {
    requestAnimationFrame(() => {
      const input = dockRef.current?.querySelector<HTMLTextAreaElement>('textarea')
      if (!input) return
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    })
  }, [])
  const handleRecallQueuedItem = useCallback(
    async (itemId: string): Promise<boolean> => {
      if (session === undefined || typeof store.recallSessionQueueItem !== 'function') return false
      const recalled = await store.recallSessionQueueItem(itemId, session.sessionId)
      if (recalled) focusComposerTextarea()
      return recalled
    },
    [focusComposerTextarea, session, store],
  )
  const toggle = () => {
    const next = !effectiveCollapsed
    onCollapsedChange?.(next)
    if (!next) focusComposerTextarea()
  }
  return (
    <div
      className={`composer-dock${effectiveCollapsed ? ' composer-dock--collapsed' : ''}`}
      data-composer-collapsed={effectiveCollapsed ? 'true' : undefined}
      data-pending-interaction={
        pendingInteraction !== undefined && !effectiveCollapsed ? 'true' : undefined
      }
      ref={dockRef}
    >
      {collapsible && pendingInteraction === undefined && (
        <ComposerCollapseToggle collapsed={effectiveCollapsed} onToggle={toggle} />
      )}
      {!effectiveCollapsed && (
        <>
          {showWorkspaceBar && (
            <ComposerWorkspaceBar
              trailing={showCompactPreset ? <SessionPresetPicker variant="compact" /> : undefined}
            />
          )}
          {todos.length > 0 && <ComposerTodos key={session?.sessionId} todos={todos} />}
          {session !== undefined &&
            snapshot.sessionQueue &&
            snapshot.sessionQueue.totalCount > 0 && (
              <QueueDock
                queue={snapshot.sessionQueue}
                running={replyActive}
                updatingIds={snapshot.queueUpdatingIds ?? []}
                onUpdate={(itemId, action) =>
                  store.updateSessionQueue(itemId, action, session.sessionId)
                }
                onRecallToComposer={handleRecallQueuedItem}
              />
            )}
          {pendingInteraction === undefined ? (
            <div className="composer-dock__body">
              <Composer showReadings={showReadings} />
              <ComposerDivider />
            </div>
          ) : (
            <PendingInteractionPanel
              interaction={pendingInteraction}
              key={`${snapshot.selectedSessionId}:${pendingInteraction.key}`}
            />
          )}
        </>
      )}
    </div>
  )
}
