/**
 * 内置会话界面插件：注册对话与轨迹主浮岛、计划全文临时浮岛，以及右侧浮岛「会话概览」常驻标签。
 * 运行在 renderer；插件注册副作用随前端 Cordis 生命周期自动回收。
 */
import { useWorkspaceTabs } from '../../features/workspace-tabs/WorkspaceTabsProvider.tsx'
import type { Context, Plugin } from '@deepseek-ai/cordis'
import { Info, ListTree, MessageSquare } from 'lucide-react'
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react'
import {
  normalizeSessionEvents,
  projectConversation,
} from '../../../../shared/session-projection.ts'
import { permissionPresetLabel } from '../../domain/session-controls.ts'
import { sessionTitle } from '../../domain/session.ts'
import {
  isAcpAccountQuotaSupported,
  localizeAcpMode,
  localizeAcpThoughtLevel,
  resolveAcpModelEfforts,
  type AcpLiveSessionState,
} from '../../features/acp/acp-types.ts'
import {
  useOptionalAcp,
  useOptionalAcpSession,
  type AcpContextValue,
} from '../../features/acp/AcpProvider.tsx'
import { ConversationFrame } from '../../features/conversation/ConversationFrame.tsx'
import { ConversationTools } from '../../features/conversation/ConversationTools.tsx'
import { PlanPreview } from '../../features/plan/PlanPreview.tsx'
import { useOptionalSourceControl } from '../../features/source-control/SourceControlProvider.tsx'
import { projectTrace } from '../../features/trajectory/trajectory-model.ts'
import { TrajectoryView } from '../../features/trajectory/TrajectoryView.tsx'
import { useCompactInformation } from '../../hooks/useCompactInformation.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { ChatLeftPanel } from '../../pages/workspace/components/leftpanel/chat-leftpanel/index.tsx'
import {
  ChatComposer,
  ChatMainPanel,
} from '../../pages/workspace/components/mainpanel/chat-mainpanel/index.tsx'
import {
  ChatRightPanel,
  readChatContext,
  type ChatRightEnvironment,
} from '../../pages/workspace/components/rightpanel/chat-rightpanel/index.tsx'
import type { IslandPresentationProps } from '../registry.ts'

const DeferredTrajectoryView = memo(TrajectoryView)

/** 对话和轨迹共享同一份日志投影，导航更新优先于 Markdown 和历史解析。 */
function useSessionContent() {
  const snapshot = useWorkspaceSnapshot()
  const content = useDeferredValue(snapshot)
  const events = useMemo(() => normalizeSessionEvents(content.history), [content.history])
  const history = useMemo(
    () => (content.liveEvents.length === 0 ? content.history : [...events, ...content.liveEvents]),
    [content.history, content.liveEvents, events],
  )
  return {
    snapshot,
    content,
    history,
  }
}

/** 对话与轨迹主浮岛组件，承载聊天正文、轨迹时间轴与底部输入区。 */
export function ConversationMain({ placement, visibility }: IslandPresentationProps) {
  const store = useWorkspaceStore()
  const compact = useCompactInformation()
  const { snapshot, content, history } = useSessionContent()
  const focusedSessionId = store.getSnapshot().selectedSessionId
  useEffect(() => {
    if (
      visibility === 'foreground' &&
      snapshot.selectedSessionId !== null &&
      snapshot.selectedSessionId !== focusedSessionId
    )
      return store.observeSession(snapshot.selectedSessionId)
  }, [store, visibility, snapshot.selectedSessionId, focusedSessionId])
  const workTabs = useWorkspaceTabs()
  const grouped =
    snapshot.selectedSessionId !== null && workTabs?.split?.includes(snapshot.selectedSessionId)
  const [view, setView] = useState<'conversation' | 'trajectory'>(() =>
    snapshot.activeView === 'trajectory' ? 'trajectory' : 'conversation',
  )
  const [trajectoryComposerCollapsed, setTrajectoryComposerCollapsed] = useState(false)
  const exportLog = useCallback(
    () => store.exportSelectedSessionLog(snapshot.selectedSessionId),
    [store, snapshot.selectedSessionId],
  )
  const session = content.sessions.find(item => item.sessionId === content.selectedSessionId)
  const liveSession = snapshot.sessions.find(item => item.sessionId === snapshot.selectedSessionId)
  const sessionRunning =
    session?.running === true ||
    liveSession?.running === true ||
    (session !== undefined && snapshot.awaitingResponseSessionIds.includes(session.sessionId)) ||
    (session !== undefined &&
      snapshot.selectedSessionId === session.sessionId &&
      snapshot.sendingMessage)
  const hasTraceRecords = useMemo(
    () =>
      session !== undefined &&
      projectTrace(history, sessionRunning).some(turn => turn.records.length > 0),
    [history, session, sessionRunning],
  )
  const queuedCount = snapshot.sessionQueue?.items?.length ?? 0
  const hasConversationActivity = useMemo(() => {
    if (session === undefined) return false
    if (sessionRunning || session.blank !== true || queuedCount > 0 || hasTraceRecords) {
      return true
    }
    return projectConversation(history, { running: false }).length > 0
  }, [hasTraceRecords, history, queuedCount, session, sessionRunning])
  // 空对话尚无可见消息与轨迹记录时隐藏右上角对话/轨迹切换胶囊，发出消息或已有轨迹后自动显现。
  const showConversationTools = view === 'trajectory' || hasConversationActivity
  const hasTrajectoryRecords = view === 'trajectory' && hasTraceRecords
  const showingCompactPlan =
    compact &&
    snapshot.activeRightIslandId === 'plan-preview' &&
    snapshot.planPreview?.sessionId === snapshot.selectedSessionId &&
    !snapshot.informationCollapsed

  // 保持 ChatMainPanel 挂载以配合 useDeferredValue 平滑过渡，避免缓存会话切换时先卸载再闪屏重挂。
  let mainBody = <ChatMainPanel snapshot={content} liveSnapshot={snapshot} history={history} />
  if (view === 'trajectory') {
    mainBody = (
      <DeferredTrajectoryView
        key={session?.sessionId ?? 'no-session'}
        history={history}
        loading={content.loadingHistory}
        running={session?.running ?? false}
        hasMore={content.historyHasMore}
        loadingOlder={content.loadingOlderHistory}
        onLoadOlder={() => store.loadOlderHistory(snapshot.selectedSessionId)}
        canExport={session !== undefined && snapshot.hostStatus?.kind === 'ready'}
        onExport={exportLog}
        {...(content.historyError === null ? {} : { error: content.historyError })}
      />
    )
  } else if (showingCompactPlan) {
    mainBody = <PlanPreview compact />
  }

  return (
    <ConversationFrame
      width={view === 'conversation' && placement === 'main' ? snapshot.conversationWidth : null}
      onWidthChange={
        view === 'conversation' && placement === 'main'
          ? width => {
              store.setConversationWidth(width)
            }
          : undefined
      }
      overlayComposer={view === 'conversation'}
    >
      {showConversationTools && (
        <ConversationTools
          view={view}
          onViewChange={id => {
            setView(id)
            if (!grouped) {
              store.setView(id)
            }
          }}
        />
      )}
      {mainBody}
      <ChatComposer
        visible={visibility === 'foreground'}
        collapsible={hasTrajectoryRecords}
        collapsed={hasTrajectoryRecords && trajectoryComposerCollapsed}
        onCollapsedChange={setTrajectoryComposerCollapsed}
      />
    </ConversationFrame>
  )
}

function buildAcpRightModel(input: {
  readonly acp: AcpContextValue
  readonly acpSession: AcpLiveSessionState | undefined
  readonly projectName: string | undefined
  readonly projectCwd: string | undefined
  readonly branch: string | null
}) {
  const { acp, acpSession, projectName, projectCwd, branch } = input
  const summary = acpSession?.summary
  const profileId = summary?.profileId ?? acp.selectedProfileId
  const profile = acp.profiles.find(item => item.id === profileId) ?? acp.profiles[0]
  const catalog = profile ? acp.catalogs[profile.id] : undefined
  const startingWithoutCatalog =
    summary !== undefined && summary.status === 'starting' && summary.availableModels.length === 0
  const models =
    summary && !startingWithoutCatalog ? summary.availableModels : (catalog?.availableModels ?? [])
  const currentModelId = summary
    ? summary.currentModelId
    : (acp.draftModelId ?? catalog?.defaultModelId ?? null)
  const currentModel = models.find(item => item.id === currentModelId)
  const thoughtLevels =
    summary && !startingWithoutCatalog
      ? (summary.availableThoughtLevels ?? [])
      : (catalog?.availableThoughtLevels ?? [])
  const currentThoughtId = summary
    ? (summary.currentThoughtLevelId ?? null)
    : (acp.draftThoughtLevelId ?? catalog?.defaultThoughtLevelId ?? null)
  const modelEfforts = currentModel ? resolveAcpModelEfforts(currentModel, thoughtLevels) : []
  const matchedEffort = modelEfforts.find(item => item.id === currentThoughtId)
  const modes =
    summary && !startingWithoutCatalog ? summary.availableModes : (catalog?.availableModes ?? [])
  const currentModeId = summary
    ? summary.currentModeId
    : (acp.draftModeId ?? catalog?.defaultModeId ?? null)
  const matchedMode = modes.find(item => item.id === currentModeId)
  const isTurbo = summary ? Boolean(summary.turbo) : acp.draftTurbo
  let permissionLabel: string | undefined
  if (isTurbo) permissionLabel = 'Turbo'
  else if (matchedMode) permissionLabel = localizeAcpMode(matchedMode).label

  const environment: ChatRightEnvironment = {
    kind: 'acp',
    engineLabel: summary?.profileName ?? profile?.name ?? 'ACP',
    modelLabel: currentModel?.name ?? currentModelId ?? '未选择模型',
    effortLabel: matchedEffort ? localizeAcpThoughtLevel(matchedEffort) : undefined,
    running:
      summary !== undefined && (summary.status === 'running' || summary.status === 'starting'),
    projectName,
    cwd: summary?.cwd ?? projectCwd,
    branch,
    permissionLabel,
    queuedCount: acpSession?.queuedPrompts.length ?? 0,
  }
  const metadata =
    summary === undefined
      ? []
      : [
          { label: '名称', value: summary.title || '未命名 ACP 会话' },
          { label: '状态', value: environment.running ? '运行中' : '已就绪' },
          {
            label: '更新时间',
            value: new Date(summary.updatedAt).toLocaleString('zh-CN', { hour12: false }),
          },
          { label: '会话标识', value: summary.remoteSessionId ?? summary.id },
        ]
  const resolvedProfileId = profile?.id ?? profileId
  const acpQuota = resolvedProfileId ? (acp.quotas?.[resolvedProfileId] ?? null) : null
  const acpQuotaLoading =
    resolvedProfileId !== undefined && acp.loadingQuotaProfileId === resolvedProfileId
  const acpQuotaSupported = isAcpAccountQuotaSupported(profile)
  return {
    environment,
    metadata,
    acpUsage: summary?.usage ?? null,
    acpQuota,
    acpQuotaLoading,
    acpQuotaSupported,
    acpModels: models,
    profileId: resolvedProfileId,
  }
}

function SessionRight() {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const sourceControl = useOptionalSourceControl()
  const acp = useOptionalAcp()
  const acpSession = useOptionalAcpSession(acp?.activeSessionId ?? null)
  const session = store.selectedSession()
  const project = store.selectedProject()
  const branch = sourceControl?.gitSummary?.available ? sourceControl.gitSummary.branch : null
  const projectScopeKey = project?.id ?? 'no-project'

  if (snapshot.activeView === 'acp' && acp !== null) {
    const acpProjectId = acpSession?.summary.projectId ?? acp.draftProjectId
    const acpProject =
      (acpProjectId ? snapshot.projects.find(item => item.id === acpProjectId) : undefined) ??
      project
    const acpBranch =
      sourceControl?.gitSummary?.available &&
      (sourceControl.gitSummaryProjectId === undefined ||
        sourceControl.gitSummaryProjectId === acpProject?.id)
        ? sourceControl.gitSummary.branch
        : null
    const acpModel = buildAcpRightModel({
      acp,
      acpSession,
      projectName: acpProject?.name,
      projectCwd: acpProject?.cwd,
      branch: acpBranch,
    })
    return (
      <ChatRightPanel
        values={{}}
        context={readChatContext({})}
        environment={acpModel.environment}
        acpUsage={acpModel.acpUsage}
        acpQuota={acpModel.acpQuota}
        acpQuotaLoading={acpModel.acpQuotaLoading}
        acpQuotaSupported={acpModel.acpQuotaSupported}
        acpModels={acpModel.acpModels}
        onRefreshAcpQuota={
          acp.refreshQuota && acpModel.profileId
            ? () => {
                void acp.refreshQuota?.(acpModel.profileId, true)
              }
            : undefined
        }
        metadata={acpModel.metadata}
        projectScopeKey={acpProject?.id ?? projectScopeKey}
      />
    )
  }

  const values = session?.projections?.values ?? {}
  const currentSelection = snapshot.sessionModels?.current
  const matchedModel = snapshot.sessionModels?.groups
    .find(group => group.id === currentSelection?.provider)
    ?.models.find(option => option.id === currentSelection?.model)
  const effectiveEffortId =
    currentSelection?.reasoningEffort ?? matchedModel?.reasoning?.defaultEffort
  const matchedEffortName = matchedModel?.reasoning?.efforts.find(
    option => option.id === effectiveEffortId,
  )?.name
  const permission = snapshot.sessionPermission
  const permissionLabel =
    permission === null
      ? undefined
      : permissionPresetLabel(
          permission.currentValue,
          permission.options.find(option => option.value === permission.currentValue)?.name ??
            permission.currentValue,
        )

  const environment: ChatRightEnvironment = {
    kind: 'native',
    modelLabel: matchedModel?.name ?? currentSelection?.model ?? '未加载模型',
    effortLabel: matchedEffortName ?? effectiveEffortId,
    running: session?.running === true,
    projectName: project?.name,
    cwd: session?.cwd ?? project?.cwd,
    branch,
    permissionLabel,
    queuedCount: snapshot.sessionQueue.totalCount,
  }
  const metadata =
    session === undefined
      ? []
      : [
          { label: '名称', value: sessionTitle(session) },
          { label: '状态', value: session.running ? '运行中' : '已停止' },
          {
            label: '更新时间',
            value: new Date(session.updatedAt).toLocaleString('zh-CN', { hour12: false }),
          },
          { label: '会话标识', value: session.sessionId },
        ]
  return (
    <ChatRightPanel
      values={values}
      context={readChatContext(values)}
      environment={environment}
      metadata={metadata}
      projectScopeKey={projectScopeKey}
    />
  )
}

function PlanRight() {
  return <PlanPreview />
}

/** MyDSH 内置会话与右侧概览插件。 */
export const sessionUi: Plugin = {
  name: 'mydsh.session-ui',
  inject: ['mydshSlots'],
  apply(ctx: Context) {
    ctx.mydshSlots.registerIsland({
      id: 'plan-preview',
      label: '计划全文',
      icon: ListTree,
      component: PlanRight,
      placements: ['right'],
      scope: 'session',
      ariaLabel: '计划文档',
      contextual: true,
    })
    ctx.mydshSlots.registerIsland({
      id: 'conversation',
      label: '对话',
      icon: MessageSquare,
      component: ConversationMain,
      placements: ['main', 'right'],
      scope: 'session',
      preserveWhenHidden: true,
      order: 0,
    })
    ctx.mydshSlots.registerIsland({
      id: 'trajectory',
      label: '轨迹',
      icon: ListTree,
      component: ConversationMain,
      placements: ['main'],
      scope: 'session',
      order: 1,
    })
    ctx.mydshSlots.registerIsland({
      id: 'session-info',
      label: '会话概览',
      icon: Info,
      component: SessionRight,
      placements: ['right'],
      scope: 'session',
      ariaLabel: '会话概览',
      order: 5,
    })
    ctx.mydshSlots.registerMode({
      id: 'conversation',
      label: '对话',
      icon: MessageSquare,
      mainIslandId: 'conversation',
      left: ChatLeftPanel,
      defaultRightIslandId: 'session-info',
      sessionHome: true,
      showComposer: true,
      order: 0,
    })
    ctx.mydshSlots.registerMode({
      id: 'trajectory',
      label: '轨迹',
      icon: ListTree,
      mainIslandId: 'trajectory',
      left: ChatLeftPanel,
      defaultRightIslandId: 'session-info',
      showComposer: true,
      order: 1,
    })
  },
}
