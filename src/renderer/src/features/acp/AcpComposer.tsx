/**
 * ACP 统一底部输入区：直接复用原生 `.composer-dock` / `.composer-card` 与 `ComposerDivider`，
 * 支持空态草稿直接选择权限模式、ACP 引擎与远端模型并首条消息直发建会话；外围 MCP 能力统一归口到插件管理页。
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import { useElementWidthAtLeast } from '../../hooks/useElementWidth.ts'
import { useWorkspaceSelector } from '../../hooks/useWorkspaceSelector.ts'
import { shallowEqual } from '../../hooks/useWorkspaceSelector.ts'
import { ComposerDivider } from '../../pages/workspace/components/PanelDividers.tsx'
import { SessionPresetPicker } from '../../pages/workspace/components/rightpanel/chat-rightpanel/SessionPresetPicker.tsx'
import { CommandPalette } from '../composer/CommandPalette.tsx'
import { ComposerWorkspaceBar } from '../composer/ComposerWorkspaceBar.tsx'
import { useComposerDockShellFlags } from '../composer/useComposerDockShellFlags.ts'
import {
  AcpComposerDockHeader,
  AcpComposerQuotaReadings,
  useAcpQueueRecall,
  type AcpDraftSetter,
} from './AcpComposerDockParts.tsx'
import { AcpComposerAttachmentsList, AcpComposerFooter } from './AcpComposerParts.tsx'
import { useAcp } from './AcpProvider.tsx'
import { resolveAcpCommands } from './acp-commands.ts'
import type { AcpPlanItem } from './acp-plan-utils.ts'
import type {
  AcpPermissionRequest,
  AcpQueuedPromptItem,
  AcpSessionSummary,
  AcpUserInteractionRequest,
} from './acp-types.ts'
import { useAcpCommandPalette } from './useAcpCommandPalette.ts'
import { useAcpComposerAttachments } from './useAcpComposerAttachments.ts'
import {
  useAcpDraftProjectSwitch,
  useAcpPromptSubmit,
  useAcpSessionMentionPalette,
} from './useAcpSessionMentionPalette.ts'
import { formatAcpSessionRefId } from '../../../../shared/session-handoff.ts'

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

interface AcpComposerProps {
  readonly sessionId: string | null
  readonly projectId?: string | null | undefined
  readonly summary?: AcpSessionSummary | undefined
  readonly projectReady?: boolean | undefined
  readonly visible?: boolean | undefined
  readonly activePlan?: AcpPlanItem | null | undefined
  readonly pendingPermissions?: readonly AcpPermissionRequest[] | undefined
  readonly pendingInteractions?: readonly AcpUserInteractionRequest[] | undefined
  readonly queuedPrompts?: readonly AcpQueuedPromptItem[] | undefined
  readonly quoteRequest?: { readonly text: string; readonly token: number } | null | undefined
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

function usePersistedAcpDraft(key: string): readonly [string, AcpDraftSetter] {
  const [draft, setDraftState] = useState(() => acpDraftMemory.get(key) ?? '')
  useEffect(() => {
    setDraftState(acpDraftMemory.get(key) ?? '')
  }, [key])
  const setDraft = useCallback<AcpDraftSetter>(
    next => {
      setDraftState(current => {
        const resolved = typeof next === 'function' ? next(current) : next
        if (resolved) acpDraftMemory.set(key, resolved)
        else acpDraftMemory.delete(key)
        return resolved
      })
    },
    [key],
  )
  return [draft, setDraft] as const
}

function migrateAcpDraftText(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return
  const currentText = acpDraftMemory.get(fromKey)
  if (!currentText) return
  const existingTarget = acpDraftMemory.get(toKey)
  acpDraftMemory.set(toKey, existingTarget ? `${currentText}\n${existingTarget}` : currentText)
  acpDraftMemory.delete(fromKey)
}

function AcpComposerPalettes({
  composerAnchor,
  pickerButtonRef,
  commandPalette,
  mentionPalette,
}: {
  readonly composerAnchor: HTMLElement | null
  readonly pickerButtonRef: { readonly current: HTMLButtonElement | null }
  readonly commandPalette: ReturnType<typeof useAcpCommandPalette>
  readonly mentionPalette: ReturnType<typeof useAcpSessionMentionPalette>
}) {
  return (
    <>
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
      {mentionPalette.open && (
        <CommandPalette
          mode="file-reference"
          anchor={composerAnchor}
          items={mentionPalette.items}
          query={mentionPalette.query}
          activeIndex={mentionPalette.activeIndex}
          loading={mentionPalette.loading}
          emptyText="没有匹配的会话"
          ariaLabel="ACP 会话引用候选"
          onSelect={mentionPalette.selectItem}
          onActiveIndexChange={mentionPalette.setActiveIndex}
          onDismiss={mentionPalette.dismiss}
        />
      )}
    </>
  )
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
  readonly bindCardRef: (node: HTMLElement | null) => void
  readonly composerAnchor: HTMLElement | null
  readonly textareaRef: { readonly current: HTMLTextAreaElement | null }
  readonly pickerButtonRef: { readonly current: HTMLButtonElement | null }
  readonly plusMenuOpen: boolean
  readonly onPlusMenuOpenChange: (open: boolean) => void
  readonly commandPalette: ReturnType<typeof useAcpCommandPalette>
  readonly mentionPalette: ReturnType<typeof useAcpSessionMentionPalette>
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
    bindCardRef,
    composerAnchor,
    textareaRef,
    pickerButtonRef,
    plusMenuOpen,
    onPlusMenuOpenChange,
    commandPalette,
    mentionPalette,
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
      <AcpComposerPalettes
        composerAnchor={composerAnchor}
        pickerButtonRef={pickerButtonRef}
        commandPalette={commandPalette}
        mentionPalette={mentionPalette}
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
          mentionPalette.handleDraftInput(
            event.currentTarget.value,
            event.currentTarget.selectionStart,
          )
        }}
        onClick={event => {
          commandPalette.setCaret(event.currentTarget.selectionStart)
          mentionPalette.setCaret(event.currentTarget.selectionStart)
        }}
        onSelect={event => {
          commandPalette.setCaret(event.currentTarget.selectionStart)
          mentionPalette.setCaret(event.currentTarget.selectionStart)
        }}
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

/** 与原生 ChatComposer 对齐的读数条最小保留宽度，避免极窄窗口下图标挤压溢出。 */
const READINGS_DOCK_MIN_WIDTH = 180

function useAcpComposerRefs(visible: boolean) {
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
  const showReadings = useElementWidthAtLeast(dockRef, READINGS_DOCK_MIN_WIDTH)
  const restoreTextareaFocus = useCallback(() => {
    textareaRef.current?.focus()
  }, [])
  return {
    dockRef,
    textareaRef,
    cardRef,
    pickerButtonRef,
    composerAnchor,
    bindCardRef,
    showReadings,
    restoreTextareaFocus,
  }
}

function useAcpComposerModel(props: AcpComposerProps) {
  const { sessionId, projectId = null, summary, projectReady = true, visible = true } = props
  const acp = useAcp()
  const { hostReady, composerHeight, isBottomPreset } = useWorkspaceSelector(
    state => ({
      hostReady: state.hostStatus?.kind === 'ready',
      composerHeight: state.composerHeight,
      isBottomPreset: state.settings?.emptyConversationPosition === 'bottom',
    }),
    shallowEqual,
  )
  const sessionKey = sessionId ?? `draft:${projectId ?? 'default'}`
  const [draft, setDraft] = usePersistedAcpDraft(sessionKey)
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const refs = useAcpComposerRefs(visible)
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
  const lastQuoteTokenRef = useRef(0)
  useEffect(() => {
    const request = props.quoteRequest
    if (!request || request.token === lastQuoteTokenRef.current) return
    lastQuoteTokenRef.current = request.token
    setDraft(current =>
      current.trim() === '' ? request.text : `${current.trimEnd()}\n\n${request.text}`,
    )
    requestAnimationFrame(() => {
      const input = refs.textareaRef.current
      if (input) {
        input.focus()
        input.setSelectionRange(input.value.length, input.value.length)
      }
    })
  }, [props.quoteRequest, refs.textareaRef, setDraft])
  const excludeRefId = summary
    ? formatAcpSessionRefId({
        profileId: summary.profileId,
        remoteSessionId: summary.remoteSessionId,
        liveSessionId: summary.id,
      })
    : null
  const commandPalette = useAcpCommandPalette({
    sessionKey,
    draft,
    disabled: inputDisabled,
    visible,
    commands: selections.availableCommands,
    commandSource: selections.commandSource,
    textareaRef: refs.textareaRef,
    onDraftChange: setDraft,
  })
  const mentionPalette = useAcpSessionMentionPalette({
    sessionKey,
    excludeRefId,
    currentCwd: summary?.cwd ?? null,
    draft,
    disabled: inputDisabled,
    visible,
    slashPaletteOpen: commandPalette.open,
    textareaRef: refs.textareaRef,
    onDraftChange: setDraft,
  })
  return {
    acp,
    hostReady,
    composerHeight,
    isBottomPreset,
    sessionKey,
    draft,
    setDraft,
    plusMenuOpen,
    setPlusMenuOpen,
    refs,
    isDraft,
    isRunning,
    isClosed,
    selections,
    isInstalling,
    inputDisabled,
    commandPalette,
    mentionPalette,
  }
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
  const model = useAcpComposerModel(props)
  const {
    acp,
    refs,
    selections,
    draft,
    setDraft,
    inputDisabled,
    isDraft,
    isRunning,
    isClosed,
    commandPalette,
    mentionPalette,
  } = model
  const attachments = useAcpComposerAttachments({
    sessionKey: sessionId ?? 'draft',
    canAttach: !inputDisabled,
    visible,
    cardRef: refs.cardRef,
  })
  const canSend =
    !inputDisabled && !attachments.busy && (draft.trim().length > 0 || attachments.items.length > 0)
  useAutoResizeAcpTextarea({
    textareaRef: refs.textareaRef,
    draft,
    attachmentCount: attachments.items.length,
    composerHeight: model.composerHeight,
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
  const { setPlusMenuOpen } = model
  const handlePlusMenuOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen && commandPalette.open) commandPalette.dismiss()
      setPlusMenuOpen(nextOpen)
    },
    [commandPalette, setPlusMenuOpen],
  )
  const handleSelectDraftProject = useAcpDraftProjectSwitch({
    sessionKey: model.sessionKey,
    projectId,
    acp,
    migrateDraft: migrateAcpDraftText,
  })
  const handleRecallQueuedItem = useAcpQueueRecall({
    sessionId,
    acp,
    attachments,
    setDraft,
    textareaRef: refs.textareaRef,
  })
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (commandPalette.handleKeyDown(event)) return
    if (mentionPalette.handleKeyDown(event)) return
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      submitPrompt(event.metaKey || event.ctrlKey)
    }
  }

  return (
    <div ref={refs.dockRef} className="composer-dock">
      {isDraft && model.isBottomPreset && (
        <ComposerWorkspaceBar
          overrideProjectId={projectId}
          onSelectProject={handleSelectDraftProject}
          trailing={<SessionPresetPicker variant="compact" acpDraft projectId={projectId} />}
        />
      )}
      <AcpComposerDockHeader
        sessionId={sessionId}
        profileId={summary?.profileId ?? acp.selectedProfileId}
        isRunning={isRunning}
        dragging={attachments.dragging}
        alertMessage={attachments.error ?? acp.error}
        activePlan={props.activePlan ?? null}
        pendingPermissions={pendingPermissions}
        pendingInteractions={pendingInteractions}
        queuedPrompts={queuedPrompts}
        onDismissAlert={() => {
          attachments.clearError()
          acp.clearError()
        }}
        onRecallQueuedItem={handleRecallQueuedItem}
      />
      <div className="composer-dock__body">
        <AcpComposerInputCard
          sessionId={sessionId}
          summary={summary}
          selections={selections}
          hostReady={model.hostReady}
          isClosed={isClosed}
          isDraft={isDraft}
          isInstalling={model.isInstalling}
          isRunning={isRunning}
          projectReady={projectReady}
          inputDisabled={inputDisabled}
          draft={draft}
          canSend={canSend}
          bindCardRef={refs.bindCardRef}
          composerAnchor={refs.composerAnchor}
          textareaRef={refs.textareaRef}
          pickerButtonRef={refs.pickerButtonRef}
          plusMenuOpen={model.plusMenuOpen}
          onPlusMenuOpenChange={handlePlusMenuOpenChange}
          commandPalette={commandPalette}
          mentionPalette={mentionPalette}
          attachments={attachments}
          onKeyDown={onKeyDown}
          onSubmit={() => submitPrompt(false)}
        />
        {refs.showReadings && (
          <AcpComposerQuotaReadings
            sessionKey={model.sessionKey}
            summary={summary}
            availableModels={selections.availableModels}
            currentModelId={selections.currentModelId}
            acp={acp}
            onRestoreFocus={refs.restoreTextareaFocus}
          />
        )}
        <ComposerDivider />
      </div>
    </div>
  )
})
