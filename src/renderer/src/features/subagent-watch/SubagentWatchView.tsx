/**
 * 子代理实时观察标签页视图：运行在 renderer。
 * 统一承接原生子代理会话（实时跟随完整思考、工具调用、Diff 与回复）、跨引擎编排子代理
 * （原生 ↔ ACP 实时模型与步骤时间线）与外部 ACP 引擎内部子代理（角色、继承/指定模型、
 * 任务指令与关联消息往来），提供清晰的状态、模型、耗时与二次确认中止能力。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { NativeSubagentDetailSnapshot } from '../../../../shared/multi-agent.ts'
import { cancelAcpTurn } from '../acp/acp-client.ts'
import { useOptionalAcpSession } from '../acp/AcpProvider.tsx'
import { formatJobElapsed } from '../command-watch/ansi-render.ts'
import { ConversationView } from '../conversation/ConversationView.tsx'
import { useOptionalOrchestration } from '../orchestration/OrchestrationProvider.tsx'
import { useOptionalProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import {
  collectAcpSubagentInteractions,
  normalizeAcpSubagentStatus,
  parseSubagentToolCall,
  resolveAcpSessionModelName,
  type SubagentDisplayStatus,
  type SubagentSourceKind,
} from './subagent-extractor.ts'
import {
  AcpInternalSubagentBody,
  OrchestratedSubagentBody,
  SubagentStopConfirmBar,
  SubagentWatchHeader,
} from './SubagentWatchParts.tsx'
import styles from './SubagentWatchView.module.css'

/** 单个子代理观察标签页的持久化元数据描述。 */
export interface SubagentWatchTab {
  readonly id: string
  readonly source: SubagentSourceKind
  readonly projectId: string
  readonly projectCwd?: string | undefined
  readonly title: string
  readonly engineLabel: string
  readonly modelLabel: string
  readonly agentType?: string | undefined
  readonly workspaceMode?: string | undefined
  readonly status: SubagentDisplayStatus
  readonly startedAt: number
  readonly endedAt?: number | undefined
  readonly prompt?: string | undefined
  readonly outputText?: string | null | undefined
  readonly parentSessionId?: string | undefined
  readonly childSessionId?: string | undefined
  readonly runId?: string | undefined
  readonly acpSessionId?: string | undefined
  readonly toolCallId?: string | undefined
  readonly conversationId?: string | undefined
  readonly depth?: number | undefined
}

interface SubagentWatchViewProps {
  readonly tab: SubagentWatchTab
  readonly visible: boolean
  readonly onSyncTab?:
    | ((
        id: string,
        patch: {
          readonly status?: SubagentDisplayStatus | undefined
          readonly endedAt?: number | undefined
          readonly modelLabel?: string | undefined
          readonly title?: string | undefined
        },
      ) => void)
    | undefined
}

const NATIVE_POLL_INTERVAL_MS = 900

function parseNativeEventsJson(eventsJson: string | undefined): readonly unknown[] {
  if (!eventsJson) return []
  try {
    const parsed: unknown = JSON.parse(eventsJson)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function useNativeSubagentDetail(
  parentSessionId: string | undefined,
  childSessionId: string | undefined,
  visible: boolean,
) {
  const [detail, setDetail] = useState<NativeSubagentDetailSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const api = window.dshDesktop?.orchestration
    if (!parentSessionId || !childSessionId || typeof api?.readNativeSubagent !== 'function') {
      return
    }
    setLoading(true)
    try {
      const next = await api.readNativeSubagent(parentSessionId, childSessionId)
      setDetail(next)
      setError(null)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }, [childSessionId, parentSessionId])

  useEffect(() => {
    if (!visible || !parentSessionId || !childSessionId) return
    void refresh()
  }, [childSessionId, parentSessionId, refresh, visible])

  const isRunning = detail === null || detail.summary.status === 'running'
  useEffect(() => {
    if (!visible || !parentSessionId || !childSessionId || !isRunning) return
    const timer = window.setInterval(() => {
      void refresh()
    }, NATIVE_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [childSessionId, isRunning, parentSessionId, refresh, visible])

  return { detail, loading, error, refresh }
}

function useResolvedSubagentWatchState(
  tab: SubagentWatchTab,
  visible: boolean,
  onSyncTab: SubagentWatchViewProps['onSyncTab'],
) {
  const orchestration = useOptionalOrchestration()
  const acpSession = useOptionalAcpSession(
    tab.source === 'acp-tool' ? (tab.acpSessionId ?? null) : null,
  )
  const liveRun = useMemo(() => {
    if (!tab.runId || !orchestration) return undefined
    return orchestration.runs.find(item => item.runId === tab.runId)
  }, [orchestration, tab.runId])

  const effectiveChildSessionId = tab.childSessionId ?? liveRun?.childSessionId
  const effectiveParentSessionId = tab.parentSessionId ?? liveRun?.parentSessionId
  const nativeWatch = useNativeSubagentDetail(
    effectiveParentSessionId,
    effectiveChildSessionId,
    visible && Boolean(effectiveChildSessionId && effectiveParentSessionId),
  )

  const liveAcpTool = useMemo(() => {
    if (tab.source !== 'acp-tool' || !acpSession || !tab.toolCallId) return null
    for (const item of acpSession.timeline) {
      if (item.kind === 'tool' && item.toolCallId === tab.toolCallId) return item
    }
    return null
  }, [acpSession, tab.source, tab.toolCallId])

  const liveAcpMeta = useMemo(() => {
    if (!liveAcpTool) return null
    return parseSubagentToolCall({
      toolName: liveAcpTool.toolName,
      title: liveAcpTool.title,
      rawInput: liveAcpTool.inputPreview,
      outputText: liveAcpTool.outputText,
      parentModelLabel: resolveAcpSessionModelName(acpSession?.summary),
    })
  }, [acpSession?.summary, liveAcpTool])

  const status: SubagentDisplayStatus =
    nativeWatch.detail?.summary.status ??
    liveRun?.status ??
    (liveAcpTool ? normalizeAcpSubagentStatus(liveAcpTool.status) : tab.status)
  const modelLabel =
    nativeWatch.detail?.summary.modelLabel ??
    liveRun?.modelLabel ??
    liveAcpMeta?.modelLabel ??
    tab.modelLabel
  const title =
    nativeWatch.detail?.summary.label ?? liveRun?.label ?? liveAcpMeta?.role ?? tab.title
  const startedAt =
    nativeWatch.detail?.summary.startedAt ??
    liveRun?.startedAt ??
    liveAcpTool?.startedAt ??
    tab.startedAt
  const endedAt =
    status === 'running'
      ? undefined
      : (nativeWatch.detail?.summary.endedAt ??
        liveRun?.endedAt ??
        liveAcpTool?.updatedAt ??
        tab.endedAt)
  const conversationId = liveAcpMeta?.conversationId ?? tab.conversationId

  useEffect(() => {
    if (!onSyncTab) return
    if (
      tab.status !== status ||
      tab.endedAt !== endedAt ||
      tab.modelLabel !== modelLabel ||
      tab.title !== title
    ) {
      onSyncTab(tab.id, { status, endedAt, modelLabel, title })
    }
  }, [
    endedAt,
    modelLabel,
    onSyncTab,
    status,
    tab.endedAt,
    tab.id,
    tab.modelLabel,
    tab.status,
    tab.title,
    title,
  ])

  return {
    orchestration,
    acpSession,
    liveRun,
    nativeWatch,
    liveAcpTool,
    liveAcpMeta,
    effectiveChildSessionId,
    effectiveParentSessionId,
    status,
    modelLabel,
    title,
    startedAt,
    endedAt,
    conversationId,
  }
}

function useSubagentStopControl(input: {
  readonly tab: SubagentWatchTab
  readonly isRunning: boolean
  readonly visible: boolean
  readonly liveRun: ReturnType<typeof useResolvedSubagentWatchState>['liveRun']
  readonly orchestration: ReturnType<typeof useOptionalOrchestration>
  readonly acpStatus: string | undefined
  readonly effectiveChildSessionId: string | undefined
  readonly effectiveParentSessionId: string | undefined
  readonly onRefreshNative: () => Promise<void>
}) {
  const {
    tab,
    isRunning,
    visible,
    liveRun,
    orchestration,
    acpStatus,
    effectiveChildSessionId,
    effectiveParentSessionId,
    onRefreshNative,
  } = input
  const [now, setNow] = useState(() => Date.now())
  const [confirmingStop, setConfirmingStop] = useState(false)
  const [stopping, setStopping] = useState(false)

  useEffect(() => {
    if (!isRunning || !visible) return
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [isRunning, visible])

  useEffect(() => {
    if (!isRunning) setConfirmingStop(false)
  }, [isRunning])

  const canStop =
    isRunning &&
    (Boolean(liveRun) ||
      Boolean(effectiveChildSessionId && effectiveParentSessionId) ||
      Boolean(tab.source === 'acp-tool' && tab.acpSessionId && acpStatus === 'running'))

  const handleConfirmStop = useCallback(async () => {
    if (!canStop || stopping) return
    setStopping(true)
    try {
      if (liveRun && orchestration) {
        await orchestration.cancelRun(liveRun.runId)
      } else if (effectiveChildSessionId && effectiveParentSessionId) {
        await window.dshDesktop?.orchestration?.interruptNativeSubagent?.(
          effectiveParentSessionId,
          effectiveChildSessionId,
        )
        await onRefreshNative()
      } else if (tab.source === 'acp-tool' && tab.acpSessionId) {
        await cancelAcpTurn(tab.acpSessionId)
      }
      setConfirmingStop(false)
    } finally {
      setStopping(false)
    }
  }, [
    canStop,
    effectiveChildSessionId,
    effectiveParentSessionId,
    liveRun,
    onRefreshNative,
    orchestration,
    stopping,
    tab.acpSessionId,
    tab.source,
  ])

  return { now, canStop, confirmingStop, setConfirmingStop, stopping, handleConfirmStop }
}

/** 渲染单个子代理实时观察标签页视图。 */
export function SubagentWatchView({ tab, visible, onSyncTab }: SubagentWatchViewProps) {
  const workspace = useOptionalProjectWorkspace()
  const resolved = useResolvedSubagentWatchState(tab, visible, onSyncTab)
  const {
    orchestration,
    acpSession,
    liveRun,
    nativeWatch,
    liveAcpTool,
    liveAcpMeta,
    effectiveChildSessionId,
    effectiveParentSessionId,
    status,
    modelLabel,
    title,
    startedAt,
    endedAt,
    conversationId,
  } = resolved
  const isRunning = status === 'running'
  const { now, canStop, confirmingStop, setConfirmingStop, stopping, handleConfirmStop } =
    useSubagentStopControl({
      tab,
      isRunning,
      visible,
      liveRun,
      orchestration,
      acpStatus: acpSession?.summary.status,
      effectiveChildSessionId,
      effectiveParentSessionId,
      onRefreshNative: nativeWatch.refresh,
    })

  const acpInteractions = useMemo(
    () =>
      tab.source === 'acp-tool'
        ? collectAcpSubagentInteractions(acpSession?.timeline, tab.toolCallId, conversationId)
        : [],
    [acpSession?.timeline, conversationId, tab.source, tab.toolCallId],
  )

  const agentType =
    nativeWatch.detail?.summary.agentPreset ??
    liveRun?.presetId ??
    liveAcpMeta?.agentType ??
    tab.agentType
  const workspaceMode = liveAcpMeta?.workspaceMode ?? tab.workspaceMode
  const openFile = workspace ? workspace.openFile : undefined
  const nativeHistory = useMemo(
    () => parseNativeEventsJson(nativeWatch.detail?.eventsJson),
    [nativeWatch.detail?.eventsJson],
  )
  const showNativeConversation = Boolean(effectiveChildSessionId && nativeWatch.detail !== null)
  let mainContent: ReactNode
  if (showNativeConversation && nativeWatch.detail !== null) {
    mainContent = (
      <div className={styles.nativeConversationWrap}>
        <ConversationView
          history={nativeHistory}
          sessionId={effectiveChildSessionId ?? null}
          running={isRunning}
          projectCwd={nativeWatch.detail.summary.cwd ?? tab.projectCwd}
          {...(openFile ? { onOpenFile: openFile } : {})}
          emptyState={
            <div className={styles.emptyState}>子代理刚刚启动，正在等待首条思考与工具轨迹…</div>
          }
        />
      </div>
    )
  } else if (tab.source === 'acp-tool') {
    mainContent = (
      <AcpInternalSubagentBody
        prompt={liveAcpMeta?.prompt ?? tab.prompt}
        outputText={liveAcpTool?.outputText ?? tab.outputText}
        interactions={acpInteractions}
        projectCwd={tab.projectCwd}
        onOpenFile={openFile}
      />
    )
  } else {
    mainContent = (
      <OrchestratedSubagentBody
        prompt={liveRun?.prompt ?? tab.prompt}
        steps={liveRun?.transcript ?? []}
        outputText={liveRun?.fullOutput ?? tab.outputText}
        diagnostic={liveRun?.diagnostic ?? nativeWatch.error ?? undefined}
        projectCwd={tab.projectCwd}
        onOpenFile={openFile}
      />
    )
  }

  return (
    <section
      className={`workspace-view ${styles.watchView}`}
      aria-label={`子代理观察：${title}`}
      data-subagent-watch-tab={tab.id}
    >
      <SubagentWatchHeader
        status={status}
        isRunning={isRunning}
        modelLabel={modelLabel}
        engineLabel={tab.engineLabel}
        agentType={agentType}
        workspaceMode={workspaceMode}
        elapsedText={formatJobElapsed(startedAt, endedAt, now)}
        toolCount={nativeWatch.detail?.summary.toolCallCount}
        showRefresh={Boolean(effectiveChildSessionId)}
        refreshing={nativeWatch.loading}
        canStop={canStop}
        onRefresh={() => {
          void nativeWatch.refresh()
        }}
        onRequestStop={() => setConfirmingStop(true)}
      />
      <div className={styles.identityBar}>
        <strong className={styles.identityTitle}>{title}</strong>
        {(effectiveChildSessionId || conversationId) && (
          <span className={styles.identitySub}>{effectiveChildSessionId ?? conversationId}</span>
        )}
      </div>
      {confirmingStop && canStop && (
        <SubagentStopConfirmBar
          source={tab.source}
          stopping={stopping}
          onCancel={() => setConfirmingStop(false)}
          onConfirm={() => {
            void handleConfirmStop()
          }}
        />
      )}
      {mainContent}
      <footer className={styles.footerNotice}>
        {tab.source === 'acp-tool'
          ? '已实时呈现 ACP 协议下发的子代理模型、任务指令、关联消息与输出；关闭本观察标签不影响子代理运行。'
          : '只读实时观察视图 · 关闭标签不会中断正在运行的子代理。'}
      </footer>
    </section>
  )
}
