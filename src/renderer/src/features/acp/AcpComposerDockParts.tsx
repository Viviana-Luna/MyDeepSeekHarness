/**
 * ACP 输入区停靠栏辅助部件：封装排队消息撤回编辑、队列停靠区、顶部提示/审批头区及底部读数条装配，
 * 保持 `AcpComposer` 主体精简清晰。运行在 renderer；无独立持久化状态。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import {
  AcpCommandJobsPill,
  extractAcpTerminalTasks,
} from '../command-watch/AcpCommandJobsPill.tsx'
import { useOptionalCommandWatch } from '../command-watch/CommandWatchProvider.tsx'
import { SubagentJobsPill, useAcpSubagentSummaries } from '../subagent-watch/SubagentJobsPill.tsx'
import { useOptionalSubagentWatch } from '../subagent-watch/SubagentWatchProvider.tsx'
import { QueueDock } from '../conversation/QueueDock.tsx'
import { AcpComposerReadings } from './AcpComposerControls.tsx'
import { AcpApprovalStack, AcpComposerDockAlerts } from './AcpComposerParts.tsx'
import { AcpPlanDock } from './AcpPlanDock.tsx'
import { useAcp, useOptionalAcpSession } from './AcpProvider.tsx'
import { resolveAcpCommands } from './acp-commands.ts'
import type { AcpPlanItem } from './acp-plan-utils.ts'
import { buildAcpDesktopQueueSnapshot, toAcpQueueActionPayload } from './acp-queue-adapter.ts'
import type {
  AcpFileAttachment,
  AcpFolderAttachment,
  AcpImageAttachment,
  AcpOptionItem,
  AcpPermissionRequest,
  AcpQueuedPromptItem,
  AcpSessionSummary,
  AcpTimelineItem,
  AcpUserInteractionRequest,
} from './acp-types.ts'
import type { useAcpComposerAttachments } from './useAcpComposerAttachments.ts'

function mergeRecalledDraft(recalledText: string, currentDraft: string): string {
  if (!recalledText) return currentDraft
  if (!currentDraft) return recalledText
  return `${recalledText}\n${currentDraft}`
}

/** 汇总 ACP 输入区所需的引擎名称、模型/推理强度/权限模式与斜杠命令展示态；重连无快照时临时借用引擎目录防闪空。 */
export function resolveAcpComposerSelections(
  acp: ReturnType<typeof useAcp>,
  summary: AcpSessionSummary | undefined,
) {
  const activeProfileId = summary?.profileId ?? acp.selectedProfileId
  const activeProfile = acp.profiles.find(item => item.id === activeProfileId) ?? acp.profiles[0]
  const catalog = activeProfile ? acp.catalogs[activeProfile.id] : undefined
  const startingWithoutCatalog =
    summary !== undefined && summary.status === 'starting' && summary.availableModels.length === 0
  const availableModes =
    summary && !startingWithoutCatalog ? summary.availableModes : (catalog?.availableModes ?? [])
  const currentModeId = summary
    ? summary.currentModeId
    : (acp.draftModeId ?? catalog?.defaultModeId ?? null)
  const availableModels =
    summary && !startingWithoutCatalog ? summary.availableModels : (catalog?.availableModels ?? [])
  const currentModelId = summary
    ? summary.currentModelId
    : (acp.draftModelId ?? catalog?.defaultModelId ?? null)
  const availableThoughtLevels =
    summary && !startingWithoutCatalog
      ? (summary.availableThoughtLevels ?? [])
      : (catalog?.availableThoughtLevels ?? [])
  const currentThoughtLevelId = summary
    ? (summary.currentThoughtLevelId ?? null)
    : (acp.draftThoughtLevelId ?? catalog?.defaultThoughtLevelId ?? null)
  const defaultThoughtLevelId = catalog?.defaultThoughtLevelId ?? currentThoughtLevelId
  const turbo = summary ? Boolean(summary.turbo) : acp.draftTurbo
  const { commands: availableCommands, source: commandSource } = resolveAcpCommands({
    profile: activeProfile,
    summary,
    catalog,
  })
  return {
    engineName: activeProfile?.name ?? 'ACP 引擎',
    availableModes,
    currentModeId,
    availableModels,
    currentModelId,
    availableThoughtLevels,
    currentThoughtLevelId,
    defaultThoughtLevelId,
    availableCommands,
    commandSource,
    turbo,
  }
}

/** ACP 输入框草稿写入器，支持直接赋新值或基于最新草稿的函数式合并更新。 */
export type AcpDraftSetter = (next: string | ((current: string) => string)) => void

async function fetchAcpRecallPayload(
  acp: ReturnType<typeof useAcp>,
  sessionId: string,
  item: AcpQueuedPromptItem,
): Promise<{
  readonly text: string
  readonly images: readonly AcpImageAttachment[]
  readonly files: readonly AcpFileAttachment[]
  readonly folders: readonly AcpFolderAttachment[]
} | null> {
  if (item.imageCount === 0 && (item.fileCount ?? 0) === 0 && (item.folderCount ?? 0) === 0) {
    return { text: item.text, images: [], files: [], folders: [] }
  }
  if (!acp.readQueueItem) return null
  const payload = await acp.readQueueItem({ sessionId, itemId: item.id })
  if (!payload) return null
  return {
    text: payload.text,
    images: payload.images,
    files: payload.files ?? [],
    folders: payload.folders ?? [],
  }
}

/** 构造 ACP 队列条目的回填编辑回调：按需拉取图片与文件、串行校验容量与会话一致后再撤回并合并回输入框。 */
export function useAcpQueueRecall(input: {
  readonly sessionId: string | null
  readonly acp: ReturnType<typeof useAcp>
  readonly attachments: ReturnType<typeof useAcpComposerAttachments>
  readonly setDraft: AcpDraftSetter
  readonly textareaRef: { readonly current: HTMLTextAreaElement | null }
}) {
  const { sessionId, acp, attachments, setDraft, textareaRef } = input
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const recallingRef = useRef(false)
  return useCallback(
    async (item: AcpQueuedPromptItem): Promise<boolean> => {
      if (sessionId === null || recallingRef.current) return false
      const targetSessionId = sessionId
      recallingRef.current = true
      try {
        const payload = await fetchAcpRecallPayload(acp, targetSessionId, item)
        if (payload === null || sessionIdRef.current !== targetSessionId) return false
        const hasAttachments =
          payload.images.length > 0 || payload.files.length > 0 || payload.folders.length > 0
        if (
          hasAttachments &&
          attachments.validateRestore(payload.images, payload.files, payload.folders) !== null
        ) {
          attachments.restore(payload.images, payload.files, payload.folders)
          return false
        }
        const removed = await acp.updateQueue({
          sessionId: targetSessionId,
          itemId: item.id,
          action: 'remove',
        })
        if (!removed || sessionIdRef.current !== targetSessionId) return false
        if (hasAttachments) attachments.restore(payload.images, payload.files, payload.folders)
        setDraft(current => mergeRecalledDraft(payload.text, current))
        requestAnimationFrame(() => {
          if (sessionIdRef.current !== targetSessionId) return
          const textarea = textareaRef.current
          if (!textarea) return
          textarea.focus()
          textarea.setSelectionRange(textarea.value.length, textarea.value.length)
        })
        return true
      } finally {
        recallingRef.current = false
      }
    },
    [acp, attachments, sessionId, setDraft, textareaRef],
  )
}

function AcpComposerQueueSection(props: {
  readonly sessionId: string | null
  readonly running: boolean
  readonly queuedPrompts: readonly AcpQueuedPromptItem[]
  readonly onRecallItem: (item: AcpQueuedPromptItem) => Promise<boolean>
}) {
  const { sessionId, running, queuedPrompts, onRecallItem } = props
  const acp = useAcp()
  const [updatingIds, setUpdatingIds] = useState<readonly string[]>([])
  const snapshot = useMemo(() => buildAcpDesktopQueueSnapshot(queuedPrompts), [queuedPrompts])
  const handleUpdate = useCallback(
    async (
      itemId: string,
      action: Parameters<Parameters<typeof QueueDock>[0]['onUpdate']>[1],
    ): Promise<boolean> => {
      if (sessionId === null) return false
      const payload = toAcpQueueActionPayload(action)
      if (!payload) return false
      setUpdatingIds(prev => (prev.includes(itemId) ? prev : [...prev, itemId]))
      try {
        return await acp.updateQueue({
          sessionId,
          itemId,
          action: payload.action,
          ...(payload.text !== undefined ? { text: payload.text } : {}),
          ...(payload.targetIndex !== undefined ? { targetIndex: payload.targetIndex } : {}),
        })
      } finally {
        setUpdatingIds(prev => prev.filter(id => id !== itemId))
      }
    },
    [acp, sessionId],
  )
  const handleRecall = useCallback(
    async (itemId: string): Promise<boolean> => {
      const target = queuedPrompts.find(item => item.id === itemId)
      if (!target) return false
      setUpdatingIds(prev => (prev.includes(itemId) ? prev : [...prev, itemId]))
      try {
        return await onRecallItem(target)
      } finally {
        setUpdatingIds(prev => prev.filter(id => id !== itemId))
      }
    },
    [onRecallItem, queuedPrompts],
  )
  if (sessionId === null || snapshot.totalCount === 0) return null
  return (
    <QueueDock
      queue={snapshot}
      running={running}
      updatingIds={updatingIds}
      allowPromoteWhenIdle={!running}
      onUpdate={handleUpdate}
      onRecallToComposer={handleRecall}
    />
  )
}

/** 渲染 ACP 输入区上方的拖入提示、错误条、待发消息队列、执行计划停靠条与审批/提问卡片栈。 */
export function AcpComposerDockHeader(props: {
  readonly sessionId: string | null
  readonly profileId: string
  readonly isRunning: boolean
  readonly dragging: boolean
  readonly alertMessage: string | null
  readonly activePlan?: AcpPlanItem | null | undefined
  readonly pendingPermissions: readonly AcpPermissionRequest[]
  readonly pendingInteractions: readonly AcpUserInteractionRequest[]
  readonly queuedPrompts: readonly AcpQueuedPromptItem[]
  readonly onDismissAlert: () => void
  readonly onRecallQueuedItem: (item: AcpQueuedPromptItem) => Promise<boolean>
}) {
  const {
    sessionId,
    profileId,
    isRunning,
    dragging,
    alertMessage,
    activePlan = null,
    pendingPermissions,
    pendingInteractions,
    queuedPrompts,
    onDismissAlert,
    onRecallQueuedItem,
  } = props
  return (
    <>
      <AcpComposerDockAlerts
        dragging={dragging}
        alertMessage={alertMessage}
        profileId={profileId}
        sessionId={sessionId}
        onDismiss={onDismissAlert}
      />
      {activePlan !== null && activePlan.entries.length > 0 && (
        <AcpPlanDock
          key={`${sessionId ?? 'draft'}:${activePlan.id}`}
          plan={activePlan}
          running={isRunning}
        />
      )}
      <AcpComposerQueueSection
        sessionId={sessionId}
        running={isRunning}
        queuedPrompts={queuedPrompts}
        onRecallItem={onRecallQueuedItem}
      />
      {sessionId !== null && (
        <AcpApprovalStack
          sessionId={sessionId}
          pendingPermissions={pendingPermissions}
          pendingInteractions={pendingInteractions}
        />
      )}
    </>
  )
}

/** 装配 ACP 输入卡片下方的用量、上下文、账号/模型额度与终端任务读数胶囊组。 */
export function AcpComposerQuotaReadings({
  sessionKey,
  sessionId,
  summary,
  timeline,
  availableModels,
  currentModelId,
  acp,
  onRestoreFocus,
}: {
  readonly sessionKey: string
  readonly sessionId?: string | null | undefined
  readonly summary: AcpSessionSummary | undefined
  readonly timeline?: readonly AcpTimelineItem[] | undefined
  readonly availableModels: readonly AcpOptionItem[]
  readonly currentModelId: string | null
  readonly acp: ReturnType<typeof useAcp>
  readonly onRestoreFocus: () => void
}) {
  const commandWatch = useOptionalCommandWatch()
  const subagentWatch = useOptionalSubagentWatch()
  const profileId = summary?.profileId ?? acp.selectedProfileId
  const currentModelName =
    availableModels.find(item => item.id === currentModelId)?.name ?? currentModelId
  const refreshQuota = acp.refreshQuota
  const handleRefreshQuota = useCallback(() => {
    void refreshQuota?.(profileId, true)
  }, [profileId, refreshQuota])
  const resolvedSessionId = sessionId ?? summary?.id ?? null
  const liveAcpSession = useOptionalAcpSession(resolvedSessionId)
  const terminalTasks = useMemo(
    () => extractAcpTerminalTasks(timeline, summary?.cwd, liveAcpSession?.terminals),
    [liveAcpSession?.terminals, summary?.cwd, timeline],
  )
  const subagentItems = useAcpSubagentSummaries(resolvedSessionId, summary, timeline)
  const runningSubagents = useMemo(
    () => subagentItems.filter(item => item.status === 'running'),
    [subagentItems],
  )
  const handleCancelTurn = useCallback(() => {
    if (resolvedSessionId !== null) void acp.cancelTurn(resolvedSessionId)
  }, [acp, resolvedSessionId])
  const terminalPill =
    commandWatch !== null && resolvedSessionId !== null && terminalTasks.length > 0 ? (
      <AcpCommandJobsPill
        sessionId={resolvedSessionId}
        projectId={summary?.projectId}
        tasks={terminalTasks}
        canCancelTurn={summary?.status === 'running'}
        onCancelTurn={handleCancelTurn}
        onRestoreFocus={onRestoreFocus}
      />
    ) : null
  const subagentPill =
    subagentWatch !== null && resolvedSessionId !== null && runningSubagents.length > 0 ? (
      <SubagentJobsPill
        items={runningSubagents}
        projectId={summary?.projectId}
        canCancelTurn={summary?.status === 'running'}
        onCancelTurn={handleCancelTurn}
        onRestoreFocus={onRestoreFocus}
      />
    ) : null
  const trailing =
    terminalPill !== null || subagentPill !== null ? (
      <>
        {terminalPill}
        {subagentPill}
      </>
    ) : undefined

  return (
    <AcpComposerReadings
      key={sessionKey}
      usage={summary?.usage}
      quota={acp.quotas?.[profileId] ?? null}
      currentModelName={currentModelName}
      models={availableModels}
      quotaLoading={acp.loadingQuotaProfileId === profileId}
      trailing={trailing}
      onRefreshQuota={refreshQuota ? handleRefreshQuota : undefined}
      onRestoreFocus={onRestoreFocus}
    />
  )
}

/** 监听灯箱或聊天卡片的「引用到输入框」请求，将图片注入 ACP 附件并聚焦输入框。 */
export function useAcpInjectImageEffect(
  request: { readonly token: number; readonly image: DesktopImageAttachment } | null | undefined,
  appendVerifiedImages: (added: readonly DesktopImageAttachment[]) => void,
  textareaRef: { readonly current: HTMLTextAreaElement | null },
): void {
  const lastTokenRef = useRef(0)
  useEffect(() => {
    if (!request || request.token === lastTokenRef.current) return
    lastTokenRef.current = request.token
    appendVerifiedImages([request.image])
    requestAnimationFrame(() => {
      textareaRef.current?.focus()
    })
  }, [appendVerifiedImages, request, textareaRef])
}
