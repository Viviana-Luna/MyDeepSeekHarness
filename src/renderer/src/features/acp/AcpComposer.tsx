/**
 * ACP 统一底部输入区：直接复用原生 `.composer-dock` / `.composer-card` 与 `ComposerDivider`，
 * 支持空态草稿直接选择权限模式、ACP 引擎与远端模型并首条消息直发建会话；外围 MCP 能力统一归口到插件管理页。
 */
import { ArrowUp, LoaderCircle, Paperclip, Square, X } from 'lucide-react'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { shallowEqual, useWorkspaceSelector } from '../../hooks/useWorkspaceSelector.ts'
import { ComposerDivider } from '../../pages/workspace/components/PanelDividers.tsx'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { ElasticPress } from '../../shared/ui/ElasticPress.tsx'
import { useComposerDockShellFlags } from '../composer/useComposerDockShellFlags.ts'
import { QueueDock } from '../conversation/QueueDock.tsx'
import { AcpComposerReadings, AcpModeSelector, AcpModelSelector } from './AcpComposerControls.tsx'
import { AcpInteractionCard, AcpPermissionCard } from './AcpPermissionCard.tsx'
import { useAcp } from './AcpProvider.tsx'
import { buildAcpDesktopQueueSnapshot, toAcpQueueActionPayload } from './acp-queue-adapter.ts'
import type {
  AcpImageAttachment,
  AcpPermissionRequest,
  AcpQueuedPromptItem,
  AcpSessionSummary,
  AcpUserInteractionRequest,
} from './acp-types.ts'
import { formatAcpAttachmentSize, useAcpComposerAttachments } from './useAcpComposerAttachments.ts'

function resolvePlaceholder(input: {
  readonly hostReady: boolean
  readonly isClosed: boolean
  readonly isDraft: boolean
  readonly isRunning: boolean
  readonly projectReady: boolean
  readonly engineName: string
}): string {
  if (!input.hostReady) return '正在恢复运行核心…'
  if (input.isClosed) return '该 ACP 会话已结束，请在左侧新建或恢复其他会话'
  if (input.isDraft && !input.projectReady) return '请先在左上角打开或选择一个项目工作区…'
  if (input.isRunning) {
    return document.documentElement.dataset.platform === 'darwin'
      ? 'Enter 加入队列，⌘ Enter 插队发送…'
      : 'Enter 加入队列，Ctrl+Enter 插队发送…'
  }
  return `给 ${input.engineName} 发送消息，Shift + Enter 换行…`
}

function AcpApprovalStack(props: {
  readonly sessionId: string
  readonly pendingPermissions: readonly AcpPermissionRequest[]
  readonly pendingInteractions: readonly AcpUserInteractionRequest[]
}) {
  const { sessionId, pendingPermissions, pendingInteractions } = props
  const acp = useAcp()
  if (pendingPermissions.length === 0 && pendingInteractions.length === 0) return null
  return (
    <div className="acp-approval-stack">
      {pendingPermissions.map(request => (
        <AcpPermissionCard
          key={request.requestId}
          request={request}
          onRespond={optionId => acp.answerPermission(sessionId, request.requestId, optionId)}
        />
      ))}
      {pendingInteractions.map(request => (
        <AcpInteractionCard
          key={request.interactionId}
          request={request}
          onSubmit={(cancelled, answers) =>
            acp.answerInteraction({
              sessionId,
              interactionId: request.interactionId,
              cancelled,
              answers,
            })
          }
        />
      ))}
    </div>
  )
}

function AcpComposerSubmitButton(props: {
  readonly isRunning: boolean
  readonly sessionId: string | null
  readonly hostReady: boolean
  readonly canSend: boolean
  readonly creating: boolean
  readonly onCancel: (sessionId: string) => void
  readonly onSubmit: () => void
}) {
  const { isRunning, sessionId, hostReady, canSend, creating, onCancel, onSubmit } = props
  if (isRunning && sessionId !== null) {
    return (
      <>
        {canSend && (
          <ElasticPress hoverSwell>
            <button
              className="send-button"
              type="button"
              aria-label="加入待发队列"
              title="加入待发队列（Enter）"
              onClick={onSubmit}
            >
              <ArrowUp size={19} aria-hidden="true" />
            </button>
          </ElasticPress>
        )}
        <ElasticPress hoverSwell>
          <button
            className="stop-button"
            type="button"
            aria-label="停止当前 ACP 轮次"
            title="停止运行"
            disabled={!hostReady}
            onClick={() => onCancel(sessionId)}
          >
            <Square size={11} fill="currentColor" aria-hidden="true" />
          </button>
        </ElasticPress>
      </>
    )
  }
  return (
    <ElasticPress hoverSwell>
      <button
        className="send-button"
        type="button"
        aria-label="发送给 ACP 引擎"
        title="发送"
        disabled={!canSend}
        onClick={onSubmit}
      >
        {creating ? (
          <LoaderCircle className="spin" size={17} aria-hidden="true" />
        ) : (
          <ArrowUp size={19} aria-hidden="true" />
        )}
      </button>
    </ElasticPress>
  )
}

function resolveComposerSelections(
  acp: ReturnType<typeof useAcp>,
  summary: AcpSessionSummary | undefined,
) {
  const activeProfileId = summary?.profileId ?? acp.selectedProfileId
  const activeProfile = acp.profiles.find(item => item.id === activeProfileId) ?? acp.profiles[0]
  const catalog = activeProfile ? acp.catalogs[activeProfile.id] : undefined
  const availableModes = summary ? summary.availableModes : (catalog?.availableModes ?? [])
  const currentModeId = summary
    ? summary.currentModeId
    : (acp.draftModeId ?? catalog?.defaultModeId ?? null)
  const availableModels = summary ? summary.availableModels : (catalog?.availableModels ?? [])
  const currentModelId = summary
    ? summary.currentModelId
    : (acp.draftModelId ?? catalog?.defaultModelId ?? null)
  const availableThoughtLevels = summary
    ? (summary.availableThoughtLevels ?? [])
    : (catalog?.availableThoughtLevels ?? [])
  const currentThoughtLevelId = summary
    ? (summary.currentThoughtLevelId ?? null)
    : (acp.draftThoughtLevelId ?? catalog?.defaultThoughtLevelId ?? null)
  const defaultThoughtLevelId = catalog?.defaultThoughtLevelId ?? currentThoughtLevelId
  const turbo = summary ? Boolean(summary.turbo) : acp.draftTurbo
  return {
    engineName: activeProfile?.name ?? 'ACP 引擎',
    availableModes,
    currentModeId,
    availableModels,
    currentModelId,
    availableThoughtLevels,
    currentThoughtLevelId,
    defaultThoughtLevelId,
    turbo,
  }
}

function AcpComposerAttachmentsList(props: {
  readonly items: readonly AcpImageAttachment[]
  readonly onRemove: (index: number) => void
}) {
  const { items, onRemove } = props
  if (items.length === 0) return null
  return (
    <ul className="composer-attachments" aria-label="待发送图片">
      {items.map((attachment, index) => (
        <li
          key={`${attachment.name}:${String(index)}`}
          title={`${attachment.name} · ${formatAcpAttachmentSize(attachment.bytes)}`}
        >
          <img
            src={`data:${attachment.mediaType};base64,${attachment.base64}`}
            alt={attachment.name}
          />
          <button
            type="button"
            aria-label={`移除附件 ${attachment.name}`}
            title="移除图片"
            onClick={() => onRemove(index)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  )
}

function AcpComposerFooter(props: {
  readonly sessionId: string | null
  readonly summary: AcpSessionSummary | undefined
  readonly selections: ReturnType<typeof resolveComposerSelections>
  readonly hostReady: boolean
  readonly isClosed: boolean
  readonly isDraft: boolean
  readonly isStarting: boolean
  readonly isRunning: boolean
  readonly canAttach: boolean
  readonly attaching: boolean
  readonly canSend: boolean
  readonly queuedCount: number
  readonly onChooseImages: () => void
  readonly onSubmit: () => void
}) {
  const {
    sessionId,
    summary,
    selections,
    hostReady,
    isClosed,
    isDraft,
    isStarting,
    isRunning,
    canAttach,
    attaching,
    canSend,
    queuedCount,
    onChooseImages,
    onSubmit,
  } = props
  const acp = useAcp()
  const controlsDisabled = !hostReady || isClosed || (isDraft && acp.busy)
  return (
    <footer>
      <div className="composer-tools">
        <ElasticPress>
          <button
            className="composer-attachment-button"
            type="button"
            disabled={!canAttach || attaching}
            aria-label="附加图片"
            title="附加图片（支持直接粘贴截图或拖入 PNG、JPEG、WebP、GIF）"
            onClick={onChooseImages}
          >
            {attaching ? (
              <LoaderCircle className="spin" size={16} aria-hidden="true" />
            ) : (
              <Paperclip size={16} aria-hidden="true" />
            )}
          </button>
        </ElasticPress>
        <AcpModeSelector
          sessionKey={sessionId ?? 'draft'}
          currentModeId={selections.currentModeId}
          modes={selections.availableModes}
          turbo={selections.turbo}
          disabled={controlsDisabled}
          onSelectMode={modeId => {
            if (summary) {
              void acp.changeMode(summary.id, modeId)
            } else {
              acp.setDraftTurbo(false)
              acp.setDraftModeId(modeId)
            }
          }}
          onToggleTurbo={enabled => {
            if (summary) void acp.changeTurbo(summary.id, enabled)
            else acp.setDraftTurbo(enabled)
          }}
        />
        {queuedCount > 0 && <span>{String(queuedCount)} 条待处理</span>}
      </div>
      <div className="composer-actions">
        <AcpModelSelector
          currentModelId={selections.currentModelId}
          models={selections.availableModels}
          currentThoughtLevelId={selections.currentThoughtLevelId}
          defaultThoughtLevelId={selections.defaultThoughtLevelId}
          thoughtLevels={selections.availableThoughtLevels}
          disabled={controlsDisabled}
          onSelect={(modelId, thoughtLevelId) => {
            if (summary) {
              void acp.changeModelSelection(summary.id, modelId, thoughtLevelId)
            } else {
              acp.setDraftModelId(modelId)
              acp.setDraftThoughtLevelId(thoughtLevelId)
            }
          }}
        />
        <AcpComposerSubmitButton
          isRunning={isRunning}
          sessionId={sessionId}
          hostReady={hostReady}
          canSend={canSend}
          creating={isStarting || (isDraft && acp.busy)}
          onCancel={id => {
            void acp.cancelTurn(id)
          }}
          onSubmit={onSubmit}
        />
      </div>
    </footer>
  )
}

const EMPTY_PERMISSIONS: readonly AcpPermissionRequest[] = []
const EMPTY_INTERACTIONS: readonly AcpUserInteractionRequest[] = []
const EMPTY_QUEUED_PROMPTS: readonly AcpQueuedPromptItem[] = []

function AcpComposerQueueSection(props: {
  readonly sessionId: string | null
  readonly running: boolean
  readonly queuedPrompts: readonly AcpQueuedPromptItem[]
}) {
  const { sessionId, running, queuedPrompts } = props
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
        })
      } finally {
        setUpdatingIds(prev => prev.filter(id => id !== itemId))
      }
    },
    [acp, sessionId],
  )
  if (sessionId === null || snapshot.totalCount === 0) return null
  return (
    <QueueDock
      queue={snapshot}
      running={running}
      updatingIds={updatingIds}
      allowPromoteWhenIdle={!running}
      onUpdate={handleUpdate}
    />
  )
}

function AcpComposerDockAlerts(props: {
  readonly dragging: boolean
  readonly alertMessage: string | null
  readonly onDismiss: () => void
}) {
  const { dragging, alertMessage, onDismiss } = props
  return (
    <>
      {dragging &&
        createPortal(
          <div className="composer-drop-target" role="status">
            松开以附加图片
          </div>,
          document.body,
        )}
      {alertMessage && (
        <div className="acp-dock-alert">
          <AppAlert tone="error" title="ACP 操作提示" onClose={onDismiss}>
            {alertMessage}
          </AppAlert>
        </div>
      )}
    </>
  )
}

interface AcpComposerProps {
  readonly sessionId: string | null
  readonly projectId?: string | null | undefined
  readonly summary?: AcpSessionSummary | undefined
  readonly projectReady?: boolean | undefined
  readonly visible?: boolean | undefined
  readonly pendingPermissions?: readonly AcpPermissionRequest[] | undefined
  readonly pendingInteractions?: readonly AcpUserInteractionRequest[] | undefined
  readonly queuedPrompts?: readonly AcpQueuedPromptItem[] | undefined
}

function useAutoResizeAcpTextarea(input: {
  readonly textareaRef: { readonly current: HTMLTextAreaElement | null }
  readonly draft: string
  readonly attachmentCount: number
  readonly composerHeight: number
}): void {
  const { textareaRef, draft, attachmentCount, composerHeight } = input
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    if (!draft.includes('\n') && draft.length < 40 && el.style.height === '36px') return
    // 与原生 Composer 保持一致：先撤掉弹性填充再测真实内容高度。
    el.style.flex = 'none'
    el.style.height = '0px'
    el.style.height = `${String(Math.min(180, Math.max(36, el.scrollHeight)))}px`
    el.style.removeProperty('flex')
  }, [textareaRef, attachmentCount, draft, composerHeight])
}

const acpDraftMemory = new Map<string, string>()

function usePersistedAcpDraft(key: string): readonly [string, (next: string) => void] {
  const [draft, setDraftState] = useState(() => acpDraftMemory.get(key) ?? '')
  useEffect(() => {
    setDraftState(acpDraftMemory.get(key) ?? '')
  }, [key])
  const setDraft = useCallback(
    (next: string) => {
      if (next) acpDraftMemory.set(key, next)
      else acpDraftMemory.delete(key)
      setDraftState(next)
    },
    [key],
  )
  return [draft, setDraft] as const
}

/** 渲染与原生聊天一致的底部输入区（作为 `ConversationFrame` 的直接 `.composer-dock` 子元素）。 */
export const AcpComposer = memo(function AcpComposer(props: AcpComposerProps) {
  const {
    sessionId,
    projectId = null,
    summary,
    projectReady = true,
    visible = true,
    pendingPermissions = EMPTY_PERMISSIONS,
    pendingInteractions = EMPTY_INTERACTIONS,
    queuedPrompts = EMPTY_QUEUED_PROMPTS,
  } = props
  const acp = useAcp()
  const { hostReady, composerHeight } = useWorkspaceSelector(
    state => ({
      hostReady: state.hostStatus?.kind === 'ready',
      composerHeight: state.composerHeight,
    }),
    shallowEqual,
  )
  const [draft, setDraft] = usePersistedAcpDraft(sessionId ?? `draft:${projectId ?? 'default'}`)
  const dockRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const cardRef = useRef<HTMLElement>(null)
  useComposerDockShellFlags(dockRef, visible)

  const isDraft = sessionId === null || summary === undefined
  const isStarting = summary?.status === 'starting'
  const isRunning = summary?.status === 'running'
  const isClosed = summary?.status === 'closed'
  const selections = resolveComposerSelections(acp, summary)
  const inputDisabled = !hostReady || isClosed || (isDraft && (!projectReady || acp.busy))
  const attachments = useAcpComposerAttachments({
    sessionKey: sessionId ?? 'draft',
    canAttach: !inputDisabled,
    visible,
    cardRef,
  })
  const canSend =
    !inputDisabled && !attachments.busy && (draft.trim().length > 0 || attachments.items.length > 0)

  useAutoResizeAcpTextarea({
    textareaRef,
    draft,
    attachmentCount: attachments.items.length,
    composerHeight,
  })

  const [submitting, setSubmitting] = useState(false)
  const submitPrompt = (steer = false): void => {
    const text = draft.trim()
    const images = attachments.items
    if ((!text && images.length === 0) || inputDisabled || attachments.busy || submitting) return
    setSubmitting(true)
    const work = isDraft
      ? acp.startNewSession({
          ...(projectId ? { projectId } : {}),
          ...(text ? { initialPrompt: text } : {}),
          ...(images.length > 0 ? { initialImages: images } : {}),
        })
      : acp.sendPrompt(sessionId, text, images, isRunning && steer)
    void work.then(ok => {
      setSubmitting(false)
      if (!ok) return
      setDraft('')
      attachments.clear()
    })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      submitPrompt(event.metaKey || event.ctrlKey)
    }
  }

  return (
    <div ref={dockRef} className="composer-dock">
      <AcpComposerDockAlerts
        dragging={attachments.dragging}
        alertMessage={attachments.error ?? acp.error}
        onDismiss={() => {
          attachments.clearError()
          acp.clearError()
        }}
      />
      <AcpComposerQueueSection
        sessionId={sessionId}
        running={isRunning}
        queuedPrompts={queuedPrompts}
      />
      {sessionId !== null && (
        <AcpApprovalStack
          sessionId={sessionId}
          pendingPermissions={pendingPermissions}
          pendingInteractions={pendingInteractions}
        />
      )}
      <div className="composer-dock__body">
        <section
          ref={cardRef}
          className={`composer-card${attachments.dragging ? ' is-dragging-files' : ''}`}
          aria-label="ACP 输入区"
          data-acp-composer={sessionId ?? 'draft'}
          data-composer-ready={!isDraft || projectReady ? 'true' : 'false'}
          data-can-attach={!inputDisabled ? 'true' : 'false'}
        >
          <AcpComposerAttachmentsList items={attachments.items} onRemove={attachments.removeAt} />
          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            disabled={inputDisabled}
            placeholder={resolvePlaceholder({
              hostReady,
              isClosed,
              isDraft,
              isRunning,
              projectReady,
              engineName: selections.engineName,
            })}
            aria-label="ACP 会话输入框"
            onChange={event => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            onPaste={attachments.onPaste}
          />
          <AcpComposerFooter
            sessionId={sessionId}
            summary={summary}
            selections={selections}
            hostReady={hostReady}
            isClosed={isClosed}
            isDraft={isDraft}
            isStarting={isStarting}
            isRunning={isRunning}
            canAttach={!inputDisabled}
            attaching={attachments.busy}
            canSend={canSend}
            queuedCount={queuedPrompts.length}
            onChooseImages={() => {
              void attachments.chooseImages()
            }}
            onSubmit={() => submitPrompt(false)}
          />
        </section>
        <ComposerDivider />
      </div>
      <AcpComposerReadings usage={summary?.usage} />
    </div>
  )
})
