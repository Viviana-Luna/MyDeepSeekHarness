/**
 * 原生会话消息输入区组件：装配附件预览、斜杠命令与 `@` 引用面板、多行自适应输入框、
 * 快捷加号菜单、权限/模式/模型控制胶囊、发送与停止按钮，以及卡片下方的会话读数条。
 * 运行在 renderer；草稿同步、面板检索与全局拖放监听分别委托给同级专用 Hook 并在卸载时清理。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import {
  parseHubContext,
  parseHubContextBreakdown,
  parseHubStats,
  parseHubTokenUsage,
} from '../../domain/session-hub.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type {
  SessionCommandDirectoryState,
  WorkspaceSnapshot,
} from '../../models/workspace/store.ts'
import { AppAlert } from '../../shared/ui/AppAlert.tsx'
import { useWorkspaceTabs } from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import { CommandPalette } from './CommandPalette.tsx'
import { ComposerAttachmentBar } from './ComposerAttachmentBar.tsx'
import { buildComposerPlusMenuItems, ComposerFooter } from './ComposerFooter.tsx'
import { ComposerStatus } from './ComposerStatus.tsx'
import { useComposerAttachmentHandlers } from './composer-attachments.ts'
import { resolveComposerPlaceholder, useComposerDraft } from './useComposerDraft.ts'
import { resolveCommandPaletteTitle, useComposerPalettes } from './useComposerPalettes.ts'

const EMPTY_DIRECTORY_STATE: SessionCommandDirectoryState = {
  status: 'idle',
  value: null,
  error: null,
  commandError: null,
  skillError: null,
}

type PalettesResult = ReturnType<typeof useComposerPalettes>
type ComposerSessionCtx = ReturnType<typeof useComposerSessionContext>

function useComposerSessionContext(snapshot: WorkspaceSnapshot) {
  const store = useWorkspaceStore()
  const workTabs = useWorkspaceTabs()
  const session = snapshot.sessions.find(item => item.sessionId === snapshot.selectedSessionId)
  const sessionId = session?.sessionId
  const latest = store.getSnapshot()
  const isSplitSession = sessionId !== undefined && workTabs?.split?.includes(sessionId) === true
  const composerFocused = isSplitSession
    ? workTabs?.focusedTabId === sessionId
    : latest.selectedSessionId === (sessionId ?? null) &&
      ['conversation', 'trajectory'].includes(latest.activeView)

  const hubValues = useMemo(
    () => session?.projections?.values ?? {},
    [session?.projections?.values],
  )
  const hubUsage = useMemo(() => parseHubTokenUsage(hubValues.tokenUsage), [hubValues])
  const hubContext = useMemo(() => parseHubContext(hubValues.contextPressure), [hubValues])
  const hubStats = useMemo(() => parseHubStats(hubValues.sessionStats), [hubValues])
  const rawPlan = hubValues.plan as { active?: boolean; pending?: boolean } | undefined
  const planActive = rawPlan?.pending ? !rawPlan.active : rawPlan?.active === true

  const newSessionProjectId = snapshot.newSessionProjectId ?? null
  const newSessionDraftActive = session === undefined && newSessionProjectId !== null
  const composerReady = session !== undefined || newSessionDraftActive
  const attachments =
    sessionId === undefined ? [] : (snapshot.sessionAttachments?.[sessionId] ?? [])
  const fileAttachments = sessionId === undefined ? [] : (snapshot.sessionFiles?.[sessionId] ?? [])
  const folderAttachments =
    sessionId === undefined ? [] : (snapshot.sessionFolders?.[sessionId] ?? [])
  const filesPending = fileAttachments.some(file => file.status !== 'ready')
  const choosingAttachments = snapshot.choosingAttachments ?? false
  const hostReady = snapshot.hostStatus?.kind === 'ready'
  const awaitingResponse =
    session !== undefined && snapshot.awaitingResponseSessionIds.includes(session.sessionId)
  const replyActive = session?.running === true || awaitingResponse
  const commandExecution = snapshot.sessionCommandExecution ?? null
  const commandActive =
    commandExecution?.phase === 'submitting' || commandExecution?.phase === 'running'
  const directoryState = snapshot.sessionCommandDirectory ?? EMPTY_DIRECTORY_STATE
  const canAttach = session !== undefined && hostReady && !choosingAttachments
  const modelRoutable = session === undefined || snapshot.sessionModels?.routable !== false
  const planCommandAvailable =
    directoryState.value === null
      ? directoryState.status !== 'ready'
      : directoryState.value.commands.some(command => command.name === 'plan')

  return {
    session,
    sessionId,
    composerFocused,
    hubValues,
    hubUsage,
    hubContext,
    hubStats,
    planActive,
    newSessionProjectId,
    newSessionDraftActive,
    composerReady,
    attachments,
    fileAttachments,
    folderAttachments,
    filesPending,
    choosingAttachments,
    hostReady,
    replyActive,
    commandExecution,
    commandActive,
    directoryState,
    canAttach,
    modelRoutable,
    planCommandAvailable,
  }
}

function useComposerSideEffects(options: {
  readonly ctx: ComposerSessionCtx
  readonly hostStatusKind: string | undefined
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>
  readonly setPlusMenuOpen: (open: boolean) => void
  readonly setDropError: (error: string | null) => void
}): void {
  const { ctx, hostStatusKind, textareaRef, setPlusMenuOpen, setDropError } = options
  const store = useWorkspaceStore()

  useEffect(() => {
    if (ctx.session === undefined || hostStatusKind !== 'ready' || !ctx.composerFocused) return
    void store.loadSessionModels(false, ctx.session.sessionId)
    void store.loadPermissionCatalog()
  }, [ctx.composerFocused, ctx.session?.sessionId, hostStatusKind, store])

  useEffect(() => {
    setPlusMenuOpen(false)
    setDropError(null)
  }, [ctx.newSessionProjectId, ctx.sessionId, setDropError, setPlusMenuOpen])

  useEffect(() => {
    if (!ctx.composerFocused || ctx.session === undefined || !ctx.hostReady) setPlusMenuOpen(false)
  }, [ctx.composerFocused, ctx.hostReady, ctx.session, setPlusMenuOpen])

  useEffect(() => {
    if (ctx.newSessionDraftActive) textareaRef.current?.focus()
  }, [ctx.newSessionDraftActive, ctx.newSessionProjectId, textareaRef])
}

function useComposerPlusMenu(options: {
  readonly ctx: ComposerSessionCtx
  readonly palettes: PalettesResult
  readonly fileInputRef: RefObject<HTMLInputElement | null>
  readonly setPlusMenuOpen: (open: boolean) => void
  readonly setDropError: (error: string | null) => void
}) {
  const { ctx, palettes, fileInputRef, setPlusMenuOpen, setDropError } = options
  const store = useWorkspaceStore()

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        palettes.dismissPickerForPlusMenu()
        const status = ctx.directoryState.status
        if (ctx.sessionId !== undefined && ['idle', 'stale', 'error'].includes(status)) {
          void store.loadSessionCommandDirectory?.(ctx.sessionId, status === 'error')
        }
      }
      setPlusMenuOpen(nextOpen)
    },
    [
      ctx.directoryState.status,
      ctx.sessionId,
      palettes.dismissPickerForPlusMenu,
      setPlusMenuOpen,
      store,
    ],
  )

  const items = useMemo(
    () =>
      buildComposerPlusMenuItems({
        sessionId: ctx.sessionId,
        choosingAttachments: ctx.choosingAttachments,
        commandActive: ctx.commandActive,
        planActive: ctx.planActive,
        planCommandAvailable: ctx.planCommandAvailable,
        fileInputRef,
        onClearDropError: () => setDropError(null),
        onChooseImages: () => {
          void store.chooseSessionAttachments(ctx.sessionId)
        },
        onChooseFolders: () => {
          void store.chooseSessionFolders(ctx.sessionId)
        },
        onTriggerFileReference: palettes.triggerFileReference,
        onTogglePlanMode: () => {
          if (ctx.sessionId === undefined || ctx.commandActive) return
          void store.executeSessionCommand(ctx.planActive ? '/plan off' : '/plan', ctx.sessionId)
        },
        onOpenCommandCategory: palettes.openCommandCategory,
      }),
    [
      ctx.choosingAttachments,
      ctx.commandActive,
      ctx.planActive,
      ctx.planCommandAvailable,
      ctx.sessionId,
      fileInputRef,
      palettes.openCommandCategory,
      palettes.triggerFileReference,
      setDropError,
      store,
    ],
  )

  return { items, handleOpenChange }
}

function ComposerPalettePortals({
  composerAnchor,
  pickerButtonRef,
  directoryState,
  palettes,
}: {
  readonly composerAnchor: HTMLElement | null
  readonly pickerButtonRef: RefObject<HTMLButtonElement | null>
  readonly directoryState: SessionCommandDirectoryState
  readonly palettes: PalettesResult
}) {
  const commandLoading =
    directoryState.status === 'idle' ||
    directoryState.status === 'loading' ||
    directoryState.status === 'stale'
  const fileRefLoading =
    palettes.fileRefState.status === 'loading' || palettes.fileRefState.status === 'idle'

  return (
    <>
      <CommandPalette
        open={palettes.paletteOpen}
        morphAnchor={palettes.paletteFromButton ? pickerButtonRef.current : null}
        onExited={palettes.clearPaletteOrigin}
        anchor={composerAnchor}
        items={palettes.filteredCommandItems}
        query={palettes.paletteQuery}
        title={resolveCommandPaletteTitle(palettes.paletteCategory)}
        emptyText={
          palettes.paletteCategory === 'skill' ? '没有匹配的 Skill' : '没有匹配的命令或 Skill'
        }
        focusSearch={palettes.picker !== null}
        onQueryChange={query => {
          palettes.setPicker({ category: palettes.paletteCategory, query })
        }}
        {...(palettes.paletteCategory === 'home'
          ? {}
          : {
              onBack: () => {
                palettes.setPicker({ category: 'home', query: '' })
              },
            })}
        activeIndex={palettes.activeCommandIndex}
        loading={commandLoading}
        error={directoryState.status === 'error' ? directoryState.error : null}
        onSelect={palettes.selectCommand}
        onActiveIndexChange={palettes.setActiveCommandIndex}
        onDismiss={palettes.closeCommandPalette}
      />
      {palettes.fileRefOpen && palettes.fileRefToken !== null && (
        <CommandPalette
          mode="file-reference"
          anchor={composerAnchor}
          items={palettes.fileRefItems}
          query={palettes.fileRefToken.query}
          activeIndex={palettes.activeFileRefIndex}
          loading={fileRefLoading}
          error={palettes.fileRefState.status === 'error' ? palettes.fileRefState.error : null}
          emptyText="没有匹配的项目文件"
          ariaLabel="文件与文件夹候选"
          onSelect={palettes.selectFileReference}
          onActiveIndexChange={palettes.setActiveFileRefIndex}
          onDismiss={palettes.closeFileRefPalette}
        />
      )}
    </>
  )
}

function ComposerInputBox({
  ctx,
  snapshot,
  textareaRef,
  text,
  palettes,
  onUpdateDraft,
  onClosePlusMenu,
  onPaste,
}: {
  readonly ctx: ComposerSessionCtx
  readonly snapshot: WorkspaceSnapshot
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>
  readonly text: string
  readonly palettes: PalettesResult
  readonly onUpdateDraft: (value: string) => void
  readonly onClosePlusMenu: () => void
  readonly onPaste: ReturnType<typeof useComposerAttachmentHandlers>['handlePaste']
}) {
  return (
    <textarea
      id={ctx.composerFocused ? 'composer' : `composer-${ctx.sessionId ?? 'draft'}`}
      role="combobox"
      ref={textareaRef}
      rows={1}
      value={text}
      aria-autocomplete="list"
      aria-controls={palettes.textareaAria.controls}
      aria-expanded={palettes.textareaAria.expanded}
      aria-activedescendant={palettes.textareaAria.activeDescendant}
      disabled={
        !ctx.composerReady || !ctx.hostReady || snapshot.creatingSession || !ctx.modelRoutable
      }
      placeholder={resolveComposerPlaceholder({
        composerReady: ctx.composerReady,
        hostReady: ctx.hostReady,
        newSessionDraftActive: ctx.newSessionDraftActive,
        modelRoutable: ctx.modelRoutable,
        sessionRunning: ctx.session?.running === true,
        busyEnter: snapshot.busyEnter,
        planActive: ctx.planActive,
      })}
      onChange={event => {
        onUpdateDraft(event.currentTarget.value)
        palettes.resetOnDraftChange(event.currentTarget.selectionStart)
        onClosePlusMenu()
      }}
      onClick={event => {
        palettes.setCaret(event.currentTarget.selectionStart)
      }}
      onSelect={event => {
        palettes.setCaret(event.currentTarget.selectionStart)
      }}
      onKeyDown={palettes.handleTextareaKeyDown}
      onPaste={onPaste}
    />
  )
}

function isSendButtonDisabled(
  ctx: ComposerSessionCtx,
  snapshot: WorkspaceSnapshot,
  text: string,
): boolean {
  const hasPayload =
    text.trim() !== '' ||
    ctx.attachments.length > 0 ||
    ctx.fileAttachments.length > 0 ||
    ctx.folderAttachments.length > 0
  return (
    !hasPayload ||
    ctx.filesPending ||
    !ctx.composerReady ||
    !ctx.hostReady ||
    snapshot.creatingSession ||
    snapshot.sendingMessage ||
    ctx.commandActive ||
    !ctx.modelRoutable
  )
}

function ComposerAlertsAndDropOverlay({
  draggingFiles,
  activeError,
  composerFocused,
  onDismissError,
}: {
  readonly draggingFiles: boolean
  readonly activeError: string | null
  readonly composerFocused: boolean
  readonly onDismissError: () => void
}) {
  return (
    <>
      {draggingFiles &&
        createPortal(
          <div className="composer-drop-target" role="status">
            松开以附加文件、图片或文件夹
          </div>,
          document.body,
        )}
      {activeError !== null && composerFocused && (
        <AppAlert
          tone="error"
          title="操作未完成"
          floating
          dismissAfterMs={8_000}
          onClose={onDismissError}
        >
          {activeError}
        </AppAlert>
      )}
    </>
  )
}

function useComposerController(options: {
  readonly ctx: ComposerSessionCtx
  readonly snapshot: WorkspaceSnapshot
  readonly composerAnchor: HTMLElement | null
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>
  readonly fileInputRef: RefObject<HTMLInputElement | null>
  readonly setPlusMenuOpen: (open: boolean) => void
  readonly setDropError: (error: string | null) => void
}) {
  const {
    ctx,
    snapshot,
    composerAnchor,
    textareaRef,
    fileInputRef,
    setPlusMenuOpen,
    setDropError,
  } = options
  const resetPalettesRef = useRef<() => void>(() => undefined)

  const draft = useComposerDraft({
    sessionId: ctx.sessionId,
    newSessionDraftActive: ctx.newSessionDraftActive,
    sessionDrafts: snapshot.sessionDrafts,
    newSessionDraft: snapshot.newSessionDraft,
    attachments: ctx.attachments,
    fileCount: ctx.fileAttachments.length,
    folderCount: ctx.folderAttachments.length,
    composerHeight: snapshot.composerHeight,
    composerReady: ctx.composerReady,
    commandActive: ctx.commandActive,
    filesPending: ctx.filesPending,
    sessionRunning: ctx.session?.running === true,
    busyEnter: snapshot.busyEnter,
    textareaRef,
    onResetAfterSubmit: useCallback(() => {
      resetPalettesRef.current()
    }, []),
  })

  const palettes = useComposerPalettes({
    sessionId: ctx.sessionId,
    sessionCwd: ctx.session?.cwd ?? null,
    newSessionProjectId: ctx.newSessionProjectId,
    composerFocused: ctx.composerFocused,
    composerAnchor,
    textareaRef,
    text: draft.text,
    directoryState: ctx.directoryState,
    updateDraft: draft.updateDraft,
    onSend: draft.send,
    onDropError: setDropError,
  })
  resetPalettesRef.current = palettes.resetOnSubmit

  const attachments = useComposerAttachmentHandlers({
    sessionId: ctx.sessionId,
    newSessionProjectId: ctx.newSessionProjectId,
    canAttach: ctx.canAttach,
    composerFocused: ctx.composerFocused,
    onDropError: setDropError,
  })

  useComposerSideEffects({
    ctx,
    hostStatusKind: snapshot.hostStatus?.kind,
    textareaRef,
    setPlusMenuOpen,
    setDropError,
  })

  const plusMenu = useComposerPlusMenu({
    ctx,
    palettes,
    fileInputRef,
    setPlusMenuOpen,
    setDropError,
  })

  return { draft, palettes, attachments, plusMenu }
}

/**
 * 渲染原生会话输入卡片及其下方的会话读数条。
 * 外壳根据输入区宽度控制 `showReadings`；没有任何读数时由 `ComposerStatus` 自身隐藏。
 */
export function Composer({ showReadings = true }: { readonly showReadings?: boolean }) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const ctx = useComposerSessionContext(snapshot)

  const [stoppingSessionId, setStoppingSessionId] = useState<string | null>(null)
  const [composerAnchor, setComposerAnchor] = useState<HTMLElement | null>(null)
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const [dropError, setDropError] = useState<string | null>(null)

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const pickerButtonRef = useRef<HTMLButtonElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const { draft, palettes, attachments, plusMenu } = useComposerController({
    ctx,
    snapshot,
    composerAnchor,
    textareaRef,
    fileInputRef,
    setPlusMenuOpen,
    setDropError,
  })

  const dismissError = useCallback(() => {
    setDropError(null)
    store.clearError(snapshot.error)
  }, [snapshot.error, store])

  return (
    <>
      <section
        ref={setComposerAnchor}
        className={attachments.draggingFiles ? 'composer-card is-dragging-files' : 'composer-card'}
        aria-label="消息输入"
        data-session-id={ctx.sessionId}
        data-plan-active={ctx.planActive ? 'true' : undefined}
        data-composer-ready={ctx.composerReady ? 'true' : 'false'}
        data-can-attach={ctx.canAttach ? 'true' : 'false'}
      >
        <ComposerAlertsAndDropOverlay
          draggingFiles={attachments.draggingFiles}
          activeError={dropError ?? snapshot.error}
          composerFocused={ctx.composerFocused}
          onDismissError={dismissError}
        />
        <ComposerPalettePortals
          composerAnchor={composerAnchor}
          pickerButtonRef={pickerButtonRef}
          directoryState={ctx.directoryState}
          palettes={palettes}
        />
        <ComposerAttachmentBar
          sessionId={ctx.sessionId}
          images={draft.visibleAttachments}
          folders={ctx.folderAttachments}
          files={ctx.fileAttachments}
          onRemoveImage={index => {
            if (ctx.sessionId !== undefined) store.removeSessionAttachment(ctx.sessionId, index)
          }}
          onRemoveFolder={folderId => {
            if (ctx.sessionId !== undefined) store.removeSessionFolder(ctx.sessionId, folderId)
          }}
          onRemoveFile={fileId => {
            if (ctx.sessionId !== undefined) store.removeSessionFile(ctx.sessionId, fileId)
          }}
          onRetryFile={fileId => {
            if (ctx.sessionId !== undefined) void store.retrySessionFile(ctx.sessionId, fileId)
          }}
        />
        <ComposerInputBox
          ctx={ctx}
          snapshot={snapshot}
          textareaRef={textareaRef}
          text={draft.text}
          palettes={palettes}
          onUpdateDraft={draft.updateDraft}
          onClosePlusMenu={() => setPlusMenuOpen(false)}
          onPaste={attachments.handlePaste}
        />
        <ComposerFooter
          sessionId={ctx.sessionId}
          newSessionProjectId={ctx.newSessionProjectId}
          hasSession={ctx.session !== undefined}
          composerReady={ctx.composerReady}
          hostReady={ctx.hostReady}
          choosingAttachments={ctx.choosingAttachments}
          plusMenuOpen={plusMenuOpen}
          pickerButtonRef={pickerButtonRef}
          fileInputRef={fileInputRef}
          plusMenuItems={plusMenu.items}
          commandActive={ctx.commandActive}
          commandName={ctx.commandExecution?.name ?? null}
          replyActive={ctx.replyActive}
          stoppingSessionId={stoppingSessionId}
          sendDisabled={isSendButtonDisabled(ctx, snapshot, draft.text)}
          sendingBusy={snapshot.creatingSession || snapshot.sendingMessage}
          onPlusMenuOpenChange={plusMenu.handleOpenChange}
          onImportFiles={attachments.importFiles}
          onStop={() => {
            if (ctx.sessionId === undefined) return
            const targetId = ctx.sessionId
            setStoppingSessionId(targetId)
            void store.cancelSession(targetId).finally(() => {
              setStoppingSessionId(current => (current === targetId ? null : current))
            })
          }}
          onSend={() => {
            void draft.send(false)
          }}
        />
      </section>
      {showReadings && (
        <ComposerStatus
          key={ctx.sessionId ?? 'no-session'}
          sessionId={ctx.sessionId}
          usage={ctx.hubUsage}
          context={ctx.hubContext}
          breakdown={parseHubContextBreakdown(ctx.hubValues.contextBreakdown)}
          stats={ctx.hubStats}
          running={ctx.replyActive}
          onRestoreFocus={() => {
            textareaRef.current?.focus()
          }}
        />
      )}
    </>
  )
}
