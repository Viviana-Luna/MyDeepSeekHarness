/**
 * ACP 输入框 `@` 会话引用联想面板与草稿/发送辅助 Hook：运行在 renderer。
 * 当用户在 ACP 输入框输入 `@` 时拉取原生与 ACP 会话候选列表，支持键盘上下选择并插入规范提及；
 * 同时托管 ACP 草稿跨项目迁移与带跨会话提及展开的消息提交逻辑，保持 `AcpComposer.tsx` 精炼。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { activeFileReferenceToken } from '../../../../shared/file-references.ts'
import type { DesktopSessionRefCandidate } from '../../../../shared/session-handoff.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { CommandPaletteItem } from '../composer/CommandPalette.tsx'
import { getCommandPaletteKeyAction } from '../composer/command-palette.ts'
import { useOptionalProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import {
  expandSessionReferencesForAcpPrompt,
  useSessionReferenceSuggestions,
} from '../session-handoff/useSessionReferenceSuggestions.ts'
import type { useAcp } from './AcpProvider.tsx'
import type { useAcpComposerAttachments } from './useAcpComposerAttachments.ts'

/** ACP 输入框 `@` 会话引用面板控制状态。 */
export interface AcpSessionMentionPaletteState {
  readonly open: boolean
  readonly query: string
  readonly loading: boolean
  readonly items: readonly CommandPaletteItem[]
  readonly activeIndex: number
  setActiveIndex(index: number): void
  setCaret(caret: number): void
  handleDraftInput(nextDraft: string, nextCaret: number): void
  selectItem(item: CommandPaletteItem): void
  handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean
  dismiss(): void
}

function buildMentionItems(
  candidates: readonly DesktopSessionRefCandidate[],
): readonly CommandPaletteItem[] {
  return candidates.map((candidate, index) => ({
    id: `acp-session-ref:${String(index)}`,
    label: `${candidate.kind === 'acp' ? (candidate.profileName ?? 'ACP') : '会话'} · ${candidate.title}`,
    description: candidate.subtitle ?? candidate.refId,
    group: '会话引用',
  }))
}

function insertSelectedMention(
  draft: string,
  token: { readonly start: number; readonly end: number },
  mention: string,
): { readonly next: string; readonly nextCaret: number } {
  const suffix = draft.slice(token.end)
  const separator = /^\s/u.test(suffix) ? '' : ' '
  return {
    next: `${draft.slice(0, token.start)}${mention}${separator}${suffix}`,
    nextCaret: token.start + mention.length + separator.length,
  }
}

interface AcpSessionMentionPaletteOptions {
  readonly sessionKey: string
  readonly excludeRefId: string | null
  readonly currentCwd: string | null
  readonly draft: string
  readonly disabled: boolean
  readonly visible: boolean
  readonly slashPaletteOpen: boolean
  readonly textareaRef: { readonly current: HTMLTextAreaElement | null }
  readonly onDraftChange: (next: string) => void
}

/** 管理 ACP 输入框中的 `@` 会话引用补全弹窗与键盘交互。 */
export function useAcpSessionMentionPalette(
  options: AcpSessionMentionPaletteOptions,
): AcpSessionMentionPaletteState {
  const [caret, setCaret] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  useEffect(() => {
    setDismissed(false)
    setActiveIndex(0)
  }, [options.sessionKey])

  const token = activeFileReferenceToken(options.draft, Math.min(caret, options.draft.length))
  const open =
    options.visible &&
    !options.disabled &&
    !options.slashPaletteOpen &&
    token !== null &&
    !dismissed
  const suggestions = useSessionReferenceSuggestions({
    open,
    query: token?.query ?? '',
    excludeRefId: options.excludeRefId,
    currentCwd: options.currentCwd,
  })
  const items = useMemo(() => buildMentionItems(suggestions.candidates), [suggestions.candidates])

  useEffect(() => {
    setActiveIndex(0)
  }, [items])

  const selectItem = useCallback(
    (item: CommandPaletteItem) => {
      if (token === null) return
      const candidate = suggestions.candidates[Number(item.id.slice('acp-session-ref:'.length))]
      if (candidate === undefined) return
      const { next, nextCaret } = insertSelectedMention(options.draft, token, candidate.mention)
      options.onDraftChange(next)
      setCaret(nextCaret)
      setDismissed(true)
      queueMicrotask(() => {
        options.textareaRef.current?.focus()
        options.textareaRef.current?.setSelectionRange(nextCaret, nextCaret)
      })
    },
    [options, suggestions.candidates, token],
  )

  const handleDraftInput = useCallback((_nextDraft: string, nextCaret: number) => {
    setCaret(nextCaret)
    setDismissed(false)
  }, [])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!open || token === null || (event.key === 'Enter' && event.shiftKey)) return false
      const action = getCommandPaletteKeyAction(event.key, items, activeIndex)
      if (action === null) return false
      event.preventDefault()
      if (action.kind === 'active') setActiveIndex(action.index)
      else if (action.kind === 'select') {
        const chosen = items[action.index]
        if (chosen !== undefined) selectItem(chosen)
      } else if (action.kind === 'dismiss') setDismissed(true)
      return true
    },
    [activeIndex, items, open, selectItem, token],
  )

  const dismiss = useCallback(() => setDismissed(true), [])

  return {
    open,
    query: token?.query ?? '',
    loading: suggestions.status === 'loading',
    items,
    activeIndex,
    setActiveIndex,
    setCaret,
    handleDraftInput,
    selectItem,
    handleKeyDown,
    dismiss,
  }
}

/** 切换 ACP 空态草稿目标项目并同步迁移未发送的草稿内容。 */
export function useAcpDraftProjectSwitch(input: {
  readonly sessionKey: string
  readonly projectId: string | null
  readonly acp: ReturnType<typeof useAcp>
  readonly migrateDraft: (fromKey: string, toKey: string) => void
}) {
  const { sessionKey, projectId, acp, migrateDraft } = input
  const store = useWorkspaceStore()
  const projectWorkspace = useOptionalProjectWorkspace()
  return useCallback(
    (targetProjectId: string) => {
      if (targetProjectId === projectId) return
      const switchDraft = () => {
        migrateDraft(sessionKey, `draft:${targetProjectId}`)
        acp.openNewDraft(targetProjectId)
      }
      if (projectWorkspace !== null) {
        projectWorkspace.navigateProjectTab(targetProjectId, switchDraft)
        return
      }
      if (store.getSnapshot().selectedProjectId !== null) {
        store.selectProject(targetProjectId)
      }
      switchDraft()
    },
    [acp, migrateDraft, projectId, projectWorkspace, sessionKey, store],
  )
}

async function dispatchAcpPromptSubmission(input: {
  readonly acp: ReturnType<typeof useAcp>
  readonly originTarget: {
    readonly sessionId: string | null
    readonly projectId: string | null
    readonly isDraft: boolean
  }
  readonly text: string
  readonly attachments: ReturnType<typeof useAcpComposerAttachments>
  readonly steer: boolean
}): Promise<boolean> {
  const { acp, originTarget, text, attachments, steer } = input
  const images = attachments.items
  const files = attachments.readyFiles
  const folders = attachments.folders
  const preparedText = text ? await expandSessionReferencesForAcpPrompt(text) : ''
  if (originTarget.isDraft) {
    return acp.startNewSession({
      ...(originTarget.projectId ? { projectId: originTarget.projectId } : {}),
      ...(preparedText ? { initialPrompt: preparedText } : {}),
      ...(images.length > 0 ? { initialImages: images } : {}),
      ...(files.length > 0 ? { initialFiles: files } : {}),
      ...(folders.length > 0 ? { initialFolders: folders } : {}),
    })
  }
  if (files.length > 0 || folders.length > 0) {
    return acp.sendPrompt(originTarget.sessionId!, preparedText, images, {
      steer,
      ...(files.length > 0 ? { files } : {}),
      ...(folders.length > 0 ? { folders } : {}),
    })
  }
  return acp.sendPrompt(originTarget.sessionId!, preparedText, images, steer)
}

/** 提交 ACP 输入区草稿，并在发送前自动展开显式 `@` 会话提及或裸贴 Session ID 的只读快照。 */
export function useAcpPromptSubmit(input: {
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
  const submittingRef = useRef(false)
  const activeTargetRef = useRef({ sessionId, projectId, isDraft })
  activeTargetRef.current = { sessionId, projectId, isDraft }

  const submitPrompt = (steer = false): void => {
    const text = draft.trim()
    const hasAttachments =
      attachments.items.length > 0 ||
      attachments.readyFiles.length > 0 ||
      attachments.folders.length > 0
    if (
      (!text && !hasAttachments) ||
      inputDisabled ||
      attachments.busy ||
      attachments.filesPending ||
      submitting ||
      submittingRef.current
    ) {
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    const originTarget = { sessionId, projectId, isDraft }
    void (async () => {
      try {
        const ok = await dispatchAcpPromptSubmission({
          acp,
          originTarget,
          text,
          attachments,
          steer: isRunning && steer,
        })
        if (!ok) return
        const current = activeTargetRef.current
        const sameTarget =
          current.isDraft === originTarget.isDraft &&
          (originTarget.isDraft
            ? current.projectId === originTarget.projectId
            : current.sessionId === originTarget.sessionId)
        if (!sameTarget) return
        setDraft('')
        attachments.clear()
      } catch {
        // 展开会话提及或发送失败时保留当前草稿与附件，并确保解除提交锁。
      } finally {
        submittingRef.current = false
        setSubmitting(false)
      }
    })()
  }
  return { submitPrompt }
}
