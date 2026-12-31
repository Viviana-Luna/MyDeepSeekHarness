/**
 * 单个活动 ACP 会话的完整交互视图：与原生对话保持一致的 `ConversationFrame`、顶部渐隐与悬浮底部输入区，
 * 移除冗余顶部路径栏以避免与 Windows 右上角悬浮胶囊冲突。
 * 运行在 renderer；可独立占据主区，也可作为 `WorkTabPanels` 双栏分屏的任意一侧窗格。
 */
import { memo, useCallback, useMemo, useRef, useState } from 'react'
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { useWorkspaceSelector } from '../../hooks/useWorkspaceSelector.ts'
import { ConversationFrame } from '../conversation/ConversationFrame.tsx'
import convStyles from '../conversation/ConversationView.module.css'
import { EmptyConversation } from '../conversation/EmptyConversation.tsx'
import { PixelMatrix } from '../conversation/PixelMatrix.tsx'
import { useOptionalProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import { AcpComposer } from './AcpComposer.tsx'
import { AcpMessageList } from './AcpMessageList.tsx'
import { findActiveDockPlan } from './acp-plan-utils.ts'
import { SubagentRunCards } from '../orchestration/SubagentRunCards.tsx'
import { resolveAcpSessionModelName } from '../subagent-watch/subagent-extractor.ts'
import { useAcpSession, useOptionalAcp } from './AcpProvider.tsx'
import './acp.css'

/** 渲染指定活动 ACP 会话的对话流、审批区与底部输入控件。 */
export const AcpSessionPane = memo(function AcpSessionPane({
  sessionId,
  visible,
}: {
  readonly sessionId: string
  readonly visible: boolean
}) {
  const store = useWorkspaceStore()
  const acp = useOptionalAcp()
  const conversationWidth = useWorkspaceSelector(snapshot => snapshot.conversationWidth)
  const projectWorkspace = useOptionalProjectWorkspace()
  const live = useAcpSession(sessionId, visible)
  const quoteTokenRef = useRef(0)
  const [quoteRequest, setQuoteRequest] = useState<{
    readonly text: string
    readonly token: number
  } | null>(null)
  const handleQuoteMessage = useCallback((quoted: string) => {
    quoteTokenRef.current += 1
    setQuoteRequest({ text: quoted, token: quoteTokenRef.current })
  }, [])
  const imageTokenRef = useRef(0)
  const [injectImageRequest, setInjectImageRequest] = useState<{
    readonly image: DesktopImageAttachment
    readonly token: number
  } | null>(null)
  const handleSendImageToComposer = useCallback((image: DesktopImageAttachment) => {
    imageTokenRef.current += 1
    setInjectImageRequest({ image, token: imageTokenRef.current })
  }, [])
  const handleWidthChange = useCallback(
    (width: number | null) => {
      store.setConversationWidth(width)
    },
    [store],
  )
  const openFile = projectWorkspace?.openFile
  const targetProjectId = live?.summary.projectId
  const handleOpenFile = useCallback(
    (relativePath: string, line?: number) => {
      if (!openFile) return
      if (targetProjectId && targetProjectId !== 'unassigned') {
        void openFile(relativePath, line, { projectId: targetProjectId })
        return
      }
      void openFile(relativePath, line)
    },
    [openFile, targetProjectId],
  )

  const liveTimeline = live?.timeline
  const activePlan = useMemo(
    () => (liveTimeline ? findActiveDockPlan(liveTimeline) : null),
    [liveTimeline],
  )
  const lastUserItem = useMemo(() => {
    if (!liveTimeline) return null
    for (let index = liveTimeline.length - 1; index >= 0; index -= 1) {
      const entry = liveTimeline[index]
      if (entry?.kind === 'user') return entry
    }
    return null
  }, [liveTimeline])
  const handleRetryLastTurn = useCallback(async (): Promise<boolean> => {
    if (!acp || !lastUserItem) return false
    const files = lastUserItem.files
    return acp.sendPrompt(
      sessionId,
      lastUserItem.text,
      lastUserItem.images,
      files && files.length > 0 ? { files } : undefined,
    )
  }, [acp, lastUserItem, sessionId])

  if (!live) {
    return (
      <section className="acp-pane acp-pane--empty" hidden={!visible}>
        <p>该 ACP 会话已关闭。</p>
      </section>
    )
  }

  const { summary, timeline, pendingPermissions, pendingInteractions, queuedPrompts } = live
  const isStarting = summary.status === 'starting'
  const isRunning = summary.status === 'running'
  const parentModelLabel = resolveAcpSessionModelName(summary)
  let content = (
    <AcpMessageList
      sessionKey={sessionId}
      profileId={summary.profileId}
      engineName={summary.profileName}
      parentModelLabel={parentModelLabel}
      projectId={summary.projectId}
      items={timeline}
      projectCwd={summary.cwd}
      running={isRunning}
      visible={visible}
      onOpenFile={openFile ? handleOpenFile : undefined}
      onSendImageToComposer={handleSendImageToComposer}
      onQuoteMessage={handleQuoteMessage}
      onRetryLastTurn={acp && lastUserItem ? handleRetryLastTurn : undefined}
    />
  )
  if (timeline.length === 0 && isStarting) {
    content = (
      <div className={`workspace-view ${convStyles.state}`} role="status" aria-busy="true">
        <PixelMatrix /> 正在恢复 ACP 会话历史…
      </div>
    )
  } else if (timeline.length === 0 && !isRunning) {
    content = (
      <EmptyConversation
        title={summary.profileName}
        description="已连接到外部 ACP 引擎，在下方输入任务即可开始协作。"
      />
    )
  }

  return (
    <section
      className="acp-pane"
      aria-label={`ACP 会话：${summary.title}`}
      data-acp-session={sessionId}
      data-acp-status={summary.status}
    >
      <ConversationFrame
        width={conversationWidth}
        onWidthChange={handleWidthChange}
        overlayComposer
      >
        {content}
        <SubagentRunCards parentSessionId={sessionId} />
        <AcpComposer
          sessionId={sessionId}
          summary={summary}
          timeline={timeline}
          visible={visible}
          activePlan={activePlan}
          pendingPermissions={pendingPermissions}
          pendingInteractions={pendingInteractions}
          queuedPrompts={queuedPrompts}
          quoteRequest={quoteRequest}
          injectImageRequest={injectImageRequest}
        />
      </ConversationFrame>
    </section>
  )
})
