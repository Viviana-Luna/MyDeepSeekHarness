/**
 * ACP 统一底部输入区：直接复用原生 `.composer-dock` / `.composer-card` 与 `ComposerDivider`，
 * 支持空态草稿直接选择权限模式、ACP 引擎与远端模型并首条消息直发建会话；外围 MCP 能力统一归口到插件管理页。
 */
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
import { shallowEqual, useWorkspaceSelector } from '../../hooks/useWorkspaceSelector.ts'
import { ComposerDivider } from '../../pages/workspace/components/PanelDividers.tsx'
import { CommandPalette } from '../composer/CommandPalette.tsx'
import { useComposerDockShellFlags } from '../composer/useComposerDockShellFlags.ts'
import { QueueDock } from '../conversation/QueueDock.tsx'
import { AcpComposerReadings } from './AcpComposerControls.tsx'
import {
  AcpApprovalStack,
  AcpComposerAttachmentsList,
  AcpComposerDockAlerts,
  AcpComposerFooter,
} from './AcpComposerParts.tsx'
import { useAcp } from './AcpProvider.tsx'
import { resolveAcpCommands } from './acp-commands.ts'
import { buildAcpDesktopQueueSnapshot, toAcpQueueActionPayload } from './acp-queue-adapter.ts'
import type {
  AcpPermissionRequest,
  AcpQueuedPromptItem,
  AcpSessionSummary,
  AcpUserInteractionRequest,
} from './acp-types.ts'
import { useAcpCommandPalette } from './useAcpCommandPalette.ts'
import { useAcpComposerAttachments } from './useAcpComposerAttachments.ts'

function resolvePlaceholder(input: {
  readonly hostReady: boolean
  readonly isClosed: boolean
  readonly isDraft: boolean
  readonly isInstalling: boolean
  readonly isRunning: boolean
  readonly projectReady: boolean
  readonly engineName: string
}): string {
  if (!input.hostReady) return '正在恢复运行核心…'
  if (input.isClosed) return '该 ACP 会话已结束，请在左侧新建或恢复其他会话'
  if (input.isInstalling) return `正在自动安装 ${input.engineName} CLI，请稍候…`
  if (input.isDraft && !input.projectReady) return '请先在左上角打开或选择一个项目工作区…'
  if (input.isRunning) {
    return document.documentElement.dataset.platform === 'darwin'
      ? 'Enter 加入队列，⌘ Enter 插队发送…'
      : 'Enter 加入队列，Ctrl+Enter 插队发送…'
  }
  return `给 ${input.engineName} 发送消息，输入 / 查看斜杠命令，Shift + Enter 换行…`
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

function useAcpPromptSubmit(input: {
  readonly sessionId: string | null
  readonly projectId: string | null
  readonly isDraft: boolean
  readonly isRunning: boolean
  readonly inputDisabled: boolean
  readonly draft: string
  readonly attachments: ReturnType<typeof useAcpComposerAttachments>
  readonly acp: ReturnType<typeof useAcp>
  readonly setDraft: (next: string) => void
}) {
  const {
    sessionId,
    projectId,
    isDraft,
    isRunning,
    inputDisabled,
    draft,
    attachments,
    acp,
    setDraft,
  } = input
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
      : acp.sendPrompt(sessionId!, text, images, isRunning && steer)
    void work.then(ok => {
      setSubmitting(false)
      if (!ok) return
      setDraft('')
      attachments.clear()
    })
  }
  return { submitPrompt }
}

function AcpComposerInputCard(props: {
  readonly sessionId: string | null
  readonly summary: AcpSessionSummary | undefined
  readonly selections: ReturnType<typeof resolveComposerSelections>
  readonly hostReady: boolean
  readonly isClosed: boolean
  readonly isDraft: boolean
  readonly isInstalling: boolean
  readonly isRunning: boolean
  readonly projectReady: boolean
  readonly inputDisabled: boolean
  readonly draft: string
  readonly canSend: boolean
  readonly queuedCount: number
  readonly bindCardRef: (node: HTMLElement | null) => void
  readonly composerAnchor: HTMLElement | null
  readonly textareaRef: { readonly current: HTMLTextAreaElement | null }
  readonly pickerButtonRef: { readonly current: HTMLButtonElement | null }
  readonly plusMenuOpen: boolean
  readonly onPlusMenuOpenChange: (open: boolean) => void
  readonly commandPalette: ReturnType<typeof useAcpCommandPalette>
  readonly attachments: ReturnType<typeof useAcpComposerAttachments>
  readonly onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void
  readonly onSubmit: () => void
}) {
  const {
    sessionId,
    summary,
    selections,
    hostReady,
    isClosed,
    isDraft,
    isInstalling,
    isRunning,
    projectReady,
    inputDisabled,
    draft,
    canSend,
    queuedCount,
    bindCardRef,
    composerAnchor,
    textareaRef,
    pickerButtonRef,
    plusMenuOpen,
    onPlusMenuOpenChange,
    commandPalette,
    attachments,
    onKeyDown,
    onSubmit,
  } = props
  return (
    <section
      ref={bindCardRef}
      className={`composer-card${attachments.dragging ? ' is-dragging-files' : ''}`}
      aria-label="ACP 输入区"
      data-acp-composer={sessionId ?? 'draft'}
      data-composer-ready={!isDraft || projectReady ? 'true' : 'false'}
      data-can-attach={!inputDisabled ? 'true' : 'false'}
    >
      <CommandPalette
        open={commandPalette.open}
        morphAnchor={commandPalette.openedFromButton ? pickerButtonRef.current : null}
        onExited={commandPalette.clearButtonOrigin}
        anchor={composerAnchor}
        items={commandPalette.filteredItems}
        query={commandPalette.query}
        title="斜杠命令"
        emptyText={commandPalette.emptyText}
        ariaLabel="ACP 斜杠命令候选"
        focusSearch={commandPalette.focusSearch}
        onQueryChange={commandPalette.setPickerQuery}
        activeIndex={commandPalette.activeIndex}
        onSelect={commandPalette.selectItem}
        onActiveIndexChange={commandPalette.setActiveIndex}
        onDismiss={commandPalette.dismiss}
      />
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
          isInstalling,
          isRunning,
          projectReady,
          engineName: selections.engineName,
        })}
        aria-label="ACP 会话输入框"
        onChange={event => {
          onPlusMenuOpenChange(false)
          commandPalette.handleDraftInput(
            event.currentTarget.value,
            event.currentTarget.selectionStart,
          )
        }}
        onClick={event => commandPalette.setCaret(event.currentTarget.selectionStart)}
        onSelect={event => commandPalette.setCaret(event.currentTarget.selectionStart)}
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
        isStarting={summary?.status === 'starting'}
        isRunning={isRunning}
        canAttach={!inputDisabled}
        attaching={attachments.busy}
        canSend={canSend}
        queuedCount={queuedCount}
        plusMenuOpen={plusMenuOpen}
        pickerButtonRef={pickerButtonRef}
        onPlusMenuOpenChange={onPlusMenuOpenChange}
        onOpenPalette={commandPalette.openFromButton}
        onChooseImages={() => {
          void attachments.chooseImages()
        }}
        onSubmit={onSubmit}
      />
    </section>
  )
}

function AcpComposerQuotaReadings({
  summary,
  selections,
  acp,
}: {
  readonly summary: AcpSessionSummary | undefined
  readonly selections: ReturnType<typeof resolveComposerSelections>
  readonly acp: ReturnType<typeof useAcp>
}) {
  const profileId = summary?.profileId ?? acp.selectedProfileId
  const currentModelName =
    selections.availableModels.find(item => item.id === selections.currentModelId)?.name ??
    selections.currentModelId
  return (
    <AcpComposerReadings
      usage={summary?.usage}
      quota={acp.quotas?.[profileId] ?? null}
      currentModelName={currentModelName}
    />
  )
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
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const dockRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const cardRef = useRef<HTMLElement>(null)
  const pickerButtonRef = useRef<HTMLButtonElement>(null)
  const [composerAnchor, setComposerAnchor] = useState<HTMLElement | null>(null)
  const bindCardRef = useCallback((node: HTMLElement | null) => {
    cardRef.current = node
    setComposerAnchor(node)
  }, [])
  useComposerDockShellFlags(dockRef, visible)

  const isDraft = sessionId === null || summary === undefined
  const isRunning = summary?.status === 'running'
  const isClosed = summary?.status === 'closed'
  const selections = resolveComposerSelections(acp, summary)
  const isInstalling =
    isDraft && acp.installingProfileId === (summary?.profileId ?? acp.selectedProfileId)
  const inputDisabled =
    !hostReady || isClosed || (isDraft && (!projectReady || acp.busy || isInstalling))
  useEffect(() => {
    if (inputDisabled || !visible) setPlusMenuOpen(false)
  }, [inputDisabled, projectId, sessionId, visible])
  const commandPalette = useAcpCommandPalette({
    sessionKey: sessionId ?? `draft:${projectId ?? 'default'}`,
    draft,
    disabled: inputDisabled,
    visible,
    commands: selections.availableCommands,
    commandSource: selections.commandSource,
    textareaRef,
    onDraftChange: setDraft,
  })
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
  const { submitPrompt } = useAcpPromptSubmit({
    sessionId,
    projectId,
    isDraft,
    isRunning,
    inputDisabled,
    draft,
    attachments,
    acp,
    setDraft,
  })
  const handlePlusMenuOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen && commandPalette.open) commandPalette.dismiss()
      setPlusMenuOpen(nextOpen)
    },
    [commandPalette],
  )
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (commandPalette.handleKeyDown(event)) return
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
        profileId={summary?.profileId ?? acp.selectedProfileId}
        sessionId={sessionId}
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
        <AcpComposerInputCard
          sessionId={sessionId}
          summary={summary}
          selections={selections}
          hostReady={hostReady}
          isClosed={isClosed}
          isDraft={isDraft}
          isInstalling={isInstalling}
          isRunning={isRunning}
          projectReady={projectReady}
          inputDisabled={inputDisabled}
          draft={draft}
          canSend={canSend}
          queuedCount={queuedPrompts.length}
          bindCardRef={bindCardRef}
          composerAnchor={composerAnchor}
          textareaRef={textareaRef}
          pickerButtonRef={pickerButtonRef}
          plusMenuOpen={plusMenuOpen}
          onPlusMenuOpenChange={handlePlusMenuOpenChange}
          commandPalette={commandPalette}
          attachments={attachments}
          onKeyDown={onKeyDown}
          onSubmit={() => submitPrompt(false)}
        />
        <ComposerDivider />
      </div>
      <AcpComposerQuotaReadings summary={summary} selections={selections} acp={acp} />
    </div>
  )
})
