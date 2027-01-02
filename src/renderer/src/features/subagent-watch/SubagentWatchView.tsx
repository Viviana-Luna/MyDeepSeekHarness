/**
 * 子代理实时对话与观察标签页视图：运行在 renderer。
 * 对原生子代理通过 `session/follow` 实时流渲染与主对话一致的思考、工具调用、Diff 与 Markdown 回复，
 * 并在底部提供直接向可续聊子代理发送中途引导（steer）与续聊（queue）消息的输入区；
 * 同时兼容跨引擎编排与外部 ACP 内部子代理的轨迹、关联交互与二次确认中止。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
import { SubagentComposer } from './SubagentComposer.tsx'
import {
  AcpInternalSubagentBody,
  OrchestratedSubagentBody,
  SubagentStopConfirmBar,
  SubagentWatchHeader,
} from './SubagentWatchParts.tsx'
import { useNativeSubagentStream } from './useNativeSubagentStream.ts'
import styles from './SubagentWatchView.module.css'

/** 单个子代理观察标签页的持久化元数据描述。 */
export interface SubagentWatchTab {
  readonly id: string
  readonly source: SubagentSourceKind
  readonly mode?: 'one-shot' | 'continuable' | 'external' | undefined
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
          readonly mode?: SubagentWatchTab['mode'] | undefined
          readonly endedAt?: number | undefined
          readonly modelLabel?: string | undefined
          readonly title?: string | undefined
        },
      ) => void)
    | undefined
}

function resolveEffectiveStatus(input: {
  readonly streamRunning: boolean | null
  readonly nativeStatus: SubagentDisplayStatus | undefined
  readonly runStatus: SubagentDisplayStatus | undefined
  readonly acpToolStatus: string | undefined
  readonly tabStatus: SubagentDisplayStatus
}): SubagentDisplayStatus {
  const { streamRunning, nativeStatus, runStatus, acpToolStatus, tabStatus } = input
  if (streamRunning === true) return 'running'
  if (nativeStatus !== undefined) {
    if (streamRunning === false && nativeStatus === 'running') return 'completed'
    return nativeStatus
  }
  if (runStatus !== undefined) return runStatus
  if (acpToolStatus !== undefined) return normalizeAcpSubagentStatus(acpToolStatus)
  return tabStatus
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
  const nativeStream = useNativeSubagentStream({
    parentSessionId: effectiveParentSessionId,
    childSessionId: effectiveChildSessionId,
    visible: visible && Boolean(effectiveChildSessionId && effectiveParentSessionId),
  })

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

  const status = resolveEffectiveStatus({
    streamRunning: nativeStream.streamRunning,
    nativeStatus: nativeStream.detail?.summary.status,
    runStatus: liveRun?.status,
    acpToolStatus: liveAcpTool?.status,
    tabStatus: tab.status,
  })
  const mode = nativeStream.detail?.summary.mode ?? tab.mode
  const modelLabel =
    nativeStream.detail?.summary.modelLabel ??
    liveRun?.modelLabel ??
    liveAcpMeta?.modelLabel ??
    tab.modelLabel
  const title =
    nativeStream.detail?.summary.label ?? liveRun?.label ?? liveAcpMeta?.role ?? tab.title
  const startedAt =
    nativeStream.detail?.summary.startedAt ??
    liveRun?.startedAt ??
    liveAcpTool?.startedAt ??
    tab.startedAt
  const endedAt =
    status === 'running'
      ? undefined
      : (nativeStream.detail?.summary.endedAt ??
        liveRun?.endedAt ??
        liveAcpTool?.updatedAt ??
        tab.endedAt)
  const conversationId = liveAcpMeta?.conversationId ?? tab.conversationId

  useEffect(() => {
    if (!onSyncTab) return
    if (
      tab.status !== status ||
      tab.mode !== mode ||
      tab.endedAt !== endedAt ||
      tab.modelLabel !== modelLabel ||
      tab.title !== title
    ) {
      onSyncTab(tab.id, { status, mode, endedAt, modelLabel, title })
    }
  }, [
    endedAt,
    mode,
    modelLabel,
    onSyncTab,
    status,
    tab.endedAt,
    tab.id,
    tab.mode,
    tab.modelLabel,
    tab.status,
    tab.title,
    title,
  ])

  return {
    orchestration,
    acpSession,
    liveRun,
    nativeStream,
    liveAcpTool,
    liveAcpMeta,
    effectiveChildSessionId,
    effectiveParentSessionId,
    status,
    mode,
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

function resolveReadonlyFooterText(
  canSendMessage: boolean,
  source: SubagentSourceKind,
  mode: SubagentWatchTab['mode'],
): string | null {
  if (canSendMessage) return null
  if (source === 'acp-tool') {
    return '已实时呈现 ACP 子代理模型、指令、关联消息与输出；外部 ACP 内部子代理暂不支持直接注入消息。'
  }
  if (mode === 'one-shot') {
    return '一次性子代理不支持继续发送消息 · 关闭标签不会中断正在运行的子代理。'
  }
  return '只读实时观察视图 · 关闭标签不会中断正在运行的子代理。'
}

function SubagentWatchMainBody(props: {
  readonly tab: SubagentWatchTab
  readonly resolved: ReturnType<typeof useResolvedSubagentWatchState>
  readonly isRunning: boolean
  readonly canSendMessage: boolean
  readonly acpInteractions: ReturnType<typeof collectAcpSubagentInteractions>
  readonly openFile: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
  readonly onQuoteMessage: (quoted: string) => void
}): ReactNode {
  const { tab, resolved, isRunning, canSendMessage, acpInteractions, openFile, onQuoteMessage } =
    props
  const { effectiveChildSessionId, nativeStream, liveAcpMeta, liveAcpTool, liveRun } = resolved
  const showNativeConversation = Boolean(
    effectiveChildSessionId &&
    (tab.source === 'native-child' ||
      nativeStream.detail !== null ||
      nativeStream.history.length > 0),
  )
  if (showNativeConversation) {
    return (
      <div className={styles.nativeConversationWrap}>
        <ConversationView
          history={nativeStream.history}
          sessionId={effectiveChildSessionId ?? null}
          queue={nativeStream.queue}
          optimisticMessages={nativeStream.optimisticMessages}
          pendingSend={nativeStream.sending}
          running={isRunning}
          projectCwd={nativeStream.detail?.summary.cwd ?? tab.projectCwd}
          {...(openFile ? { onOpenFile: openFile } : {})}
          {...(canSendMessage ? { onQuoteMessage } : {})}
          emptyState={
            <div className={styles.emptyState}>子代理刚刚启动，正在等待首条思考与工具轨迹…</div>
          }
        />
      </div>
    )
  }
  if (tab.source === 'acp-tool') {
    return (
      <AcpInternalSubagentBody
        prompt={liveAcpMeta?.prompt ?? tab.prompt}
        outputText={liveAcpTool?.outputText ?? tab.outputText}
        interactions={acpInteractions}
        projectCwd={tab.projectCwd}
        onOpenFile={openFile}
      />
    )
  }
  return (
    <OrchestratedSubagentBody
      prompt={liveRun?.prompt ?? tab.prompt}
      steps={liveRun?.transcript ?? []}
      outputText={liveRun?.fullOutput ?? tab.outputText}
      diagnostic={liveRun?.diagnostic ?? nativeStream.error ?? undefined}
      projectCwd={tab.projectCwd}
      onOpenFile={openFile}
    />
  )
}

/** 渲染单个子代理实时对话与观察标签页视图。 */
export function SubagentWatchView({ tab, visible, onSyncTab }: SubagentWatchViewProps) {
  const workspace = useOptionalProjectWorkspace()
  const resolved = useResolvedSubagentWatchState(tab, visible, onSyncTab)
  const {
    orchestration,
    acpSession,
    liveRun,
    nativeStream,
    liveAcpMeta,
    effectiveChildSessionId,
    effectiveParentSessionId,
    status,
    mode,
    modelLabel,
    title,
    startedAt,
    endedAt,
    conversationId,
  } = resolved
  const isRunning = status === 'running'
  const [draft, setDraft] = useState('')
  const composerRef = useRef<HTMLTextAreaElement>(null)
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
      onRefreshNative: nativeStream.refresh,
    })

  const acpInteractions = useMemo(
    () =>
      tab.source === 'acp-tool'
        ? collectAcpSubagentInteractions(acpSession?.timeline, tab.toolCallId, conversationId)
        : [],
    [acpSession?.timeline, conversationId, tab.source, tab.toolCallId],
  )
  const agentType =
    nativeStream.detail?.summary.agentPreset ??
    liveRun?.presetId ??
    liveAcpMeta?.agentType ??
    tab.agentType
  const workspaceMode = liveAcpMeta?.workspaceMode ?? tab.workspaceMode
  const openFile = workspace ? workspace.openFile : undefined
  const canSendMessage =
    Boolean(effectiveChildSessionId && effectiveParentSessionId) &&
    tab.source !== 'acp-tool' &&
    mode !== 'one-shot' &&
    mode !== 'external'

  const handleQuoteMessage = useCallback(
    (quoted: string) => {
      if (!canSendMessage) return
      setDraft(current => (current.trim() === '' ? quoted : `${current.trimEnd()}\n\n${quoted}`))
      requestAnimationFrame(() => {
        const input = composerRef.current
        if (!input) return
        input.focus()
        input.setSelectionRange(input.value.length, input.value.length)
      })
    },
    [canSendMessage],
  )

  const readonlyFooterText = resolveReadonlyFooterText(canSendMessage, tab.source, mode)

  return (
    <section
      className={`workspace-view ${styles.watchView}`}
      aria-label={`子代理观察：${title}`}
      data-subagent-watch-tab={tab.id}
    >
      <SubagentWatchHeader
        title={title}
        identityId={effectiveChildSessionId ?? conversationId}
        status={status}
        isRunning={isRunning}
        modelLabel={modelLabel}
        engineLabel={tab.engineLabel}
        agentType={agentType}
        workspaceMode={workspaceMode}
        elapsedText={formatJobElapsed(startedAt, endedAt, now)}
        toolCount={nativeStream.liveToolCount}
        showRefresh={Boolean(effectiveChildSessionId)}
        refreshing={nativeStream.loading}
        canStop={canStop}
        onRefresh={() => {
          void nativeStream.refresh()
        }}
        onRequestStop={() => setConfirmingStop(true)}
      />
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
      <SubagentWatchMainBody
        tab={tab}
        resolved={resolved}
        isRunning={isRunning}
        canSendMessage={canSendMessage}
        acpInteractions={acpInteractions}
        openFile={openFile}
        onQuoteMessage={handleQuoteMessage}
      />
      {canSendMessage ? (
        <SubagentComposer
          draft={draft}
          onDraftChange={setDraft}
          textareaRef={composerRef}
          isRunning={isRunning}
          sending={nativeStream.sending}
          canStop={canStop}
          error={nativeStream.sendError}
          onClearError={nativeStream.clearSendError}
          onRequestStop={() => setConfirmingStop(true)}
          onSend={nativeStream.sendMessage}
        />
      ) : (
        readonlyFooterText && <footer className={styles.footerNotice}>{readonlyFooterText}</footer>
      )}
    </section>
  )
}
