/**
 * 输入区草稿、自动撑高与乐观提交 Hook：镜像维护本地草稿文本与工作区存储同步，
 * 在普通消息提交瞬间即刻清空输入区并隐藏待发图片，提交被拒时自动回滚草稿。
 * 运行在 renderer；仅操作本地 React 状态与 textarea 内联高度，不持有异步订阅。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { DesktopImageAttachment } from '../../../../shared/image-attachments.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'

const SINGLE_LINE_HEIGHT_PX = 36
const MAX_TEXTAREA_HEIGHT_PX = 180
const SHORT_SINGLE_LINE_LIMIT = 40

/** 输入框占位文案计算所需的只读上下文。 */
export interface ComposerPlaceholderContext {
  readonly composerReady: boolean
  readonly hostReady: boolean
  readonly newSessionDraftActive: boolean
  readonly modelRoutable: boolean
  readonly sessionRunning: boolean
  readonly busyEnter: 'queue' | 'steer'
  readonly planActive: boolean
}

/** `useComposerDraft` 入参约束。 */
export interface UseComposerDraftOptions {
  readonly sessionId: string | undefined
  readonly newSessionDraftActive: boolean
  readonly sessionDrafts: Readonly<Record<string, string>> | undefined
  readonly newSessionDraft: string | undefined
  readonly attachments: readonly DesktopImageAttachment[]
  readonly fileCount: number
  readonly folderCount: number
  readonly composerHeight: number | null | undefined
  readonly composerReady: boolean
  readonly commandActive: boolean
  readonly filesPending: boolean
  readonly sessionRunning: boolean
  readonly busyEnter: 'queue' | 'steer'
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>
  readonly onResetAfterSubmit: () => void
}

/** `useComposerDraft` 返回的状态与提交方法。 */
export interface ComposerDraftController {
  readonly text: string
  readonly visibleAttachments: readonly DesktopImageAttachment[]
  readonly updateDraft: (nextValue: string) => void
  readonly send: (accelerated?: boolean) => Promise<void>
}

/** 按当前会话就绪度、模型可路由性、运行态与 Plan 模式生成输入框占位提示。 */
export function resolveComposerPlaceholder(context: ComposerPlaceholderContext): string {
  if (!context.composerReady) return '先选择或创建一个聊天'
  if (!context.hostReady) return '正在恢复运行核心…'
  if (context.newSessionDraftActive) return '输入第一条消息以创建会话…'
  if (!context.modelRoutable) return '当前提供商不可用，请先选择其他模型'
  if (context.sessionRunning) {
    return context.busyEnter === 'steer'
      ? 'Enter 插话发送，Cmd/Ctrl + Enter 加入队列…'
      : 'Enter 加入队列，Cmd/Ctrl + Enter 插话发送…'
  }
  if (context.planActive) return '描述你的任务以生成计划…'
  return '给 MyDSH 发送消息，Shift + Enter 换行…'
}

function resolveSubmitMode(
  sessionRunning: boolean,
  busyEnter: 'queue' | 'steer',
  accelerated: boolean,
): 'queue' | 'steer' {
  if (!sessionRunning) return 'queue'
  if (!accelerated) return busyEnter
  return busyEnter === 'queue' ? 'steer' : 'queue'
}

function readStoreDraft(
  sessionId: string | undefined,
  newSessionDraftActive: boolean,
  sessionDrafts: Readonly<Record<string, string>> | undefined,
  newSessionDraft: string | undefined,
): string {
  if (sessionId !== undefined) return sessionDrafts?.[sessionId] ?? ''
  return newSessionDraftActive ? (newSessionDraft ?? '') : ''
}

function useTextareaAutoHeight(options: {
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>
  readonly text: string
  readonly imageCount: number
  readonly fileCount: number
  readonly folderCount: number
  readonly composerHeight: number | null | undefined
}): void {
  const { textareaRef, text, imageCount, fileCount, folderCount, composerHeight } = options

  useLayoutEffect(() => {
    const element = textareaRef.current
    if (element === null) return
    // 短单行且已处于基线高度时跳过重置，避免每次按键触发同步重排。
    if (
      !text.includes('\n') &&
      text.length < SHORT_SINGLE_LINE_LIMIT &&
      element.style.height === `${String(SINGLE_LINE_HEIGHT_PX)}px`
    ) {
      return
    }
    // 测量前先退出弹性填充，避免把卡片剩余空间误算为文本高度。
    element.style.flex = 'none'
    element.style.height = '0px'
    const measured = Math.min(
      MAX_TEXTAREA_HEIGHT_PX,
      Math.max(SINGLE_LINE_HEIGHT_PX, element.scrollHeight),
    )
    element.style.height = `${String(measured)}px`
    element.style.removeProperty('flex')
  }, [imageCount, fileCount, folderCount, composerHeight, text, textareaRef])
}

interface SubmitCallbackOptions {
  readonly sessionId: string | undefined
  readonly ownerKey: string
  readonly localText: string
  readonly attachments: readonly DesktopImageAttachment[]
  readonly composerReady: boolean
  readonly commandActive: boolean
  readonly filesPending: boolean
  readonly sessionRunning: boolean
  readonly busyEnter: 'queue' | 'steer'
  readonly syncedRef: RefObject<{ key: string; value: string }>
  readonly setLocalText: React.Dispatch<React.SetStateAction<string>>
  readonly setHiddenAttachments: React.Dispatch<
    React.SetStateAction<readonly DesktopImageAttachment[] | null>
  >
  readonly onResetAfterSubmit: () => void
}

function useOptimisticSend(
  options: SubmitCallbackOptions,
): (accelerated?: boolean) => Promise<void> {
  const {
    sessionId,
    ownerKey,
    localText,
    attachments,
    composerReady,
    commandActive,
    filesPending,
    sessionRunning,
    busyEnter,
    syncedRef,
    setLocalText,
    setHiddenAttachments,
    onResetAfterSubmit,
  } = options
  const store = useWorkspaceStore()

  return useCallback(
    async (accelerated = false) => {
      if (!composerReady || commandActive || filesPending) return
      const submittedText = localText
      const submittedAttachments = attachments
      const mode = resolveSubmitMode(sessionRunning, busyEnter, accelerated)
      // 非斜杠消息即刻乐观清空并隐藏待发图，避免等待 RPC 往返造成输入卡顿；拒绝时自动恢复。
      const optimisticClear = !submittedText.trimStart().startsWith('/')
      if (optimisticClear) {
        setLocalText('')
        if (submittedAttachments.length > 0) setHiddenAttachments(submittedAttachments)
        onResetAfterSubmit()
      }
      try {
        const payloadAttachments =
          submittedAttachments.length === 0 ? undefined : submittedAttachments
        const accepted = await store.submitComposerInput(
          submittedText,
          mode,
          payloadAttachments,
          sessionId,
        )
        if (accepted) {
          if (sessionId !== undefined) store.clearSessionDraft(sessionId, submittedText)
          setLocalText(current => (current === submittedText ? '' : current))
          syncedRef.current = { key: ownerKey, value: '' }
          if (sessionId !== undefined && submittedAttachments.length > 0) {
            store.clearSessionAttachments(sessionId, submittedAttachments)
          }
          onResetAfterSubmit()
        } else if (optimisticClear) {
          setLocalText(current => (current === '' ? submittedText : current))
        }
      } finally {
        if (optimisticClear && submittedAttachments.length > 0) {
          setHiddenAttachments(current => (current === submittedAttachments ? null : current))
        }
      }
    },
    [
      attachments,
      busyEnter,
      commandActive,
      composerReady,
      filesPending,
      localText,
      onResetAfterSubmit,
      ownerKey,
      sessionId,
      sessionRunning,
      setHiddenAttachments,
      setLocalText,
      store,
      syncedRef,
    ],
  )
}

/** 协调本地输入草稿、textarea 自适应高度及消息提交与失败回滚。 */
export function useComposerDraft(options: UseComposerDraftOptions): ComposerDraftController {
  const {
    sessionId,
    newSessionDraftActive,
    sessionDrafts,
    newSessionDraft,
    attachments,
    fileCount,
    folderCount,
    composerHeight,
    textareaRef,
  } = options

  const store = useWorkspaceStore()
  const storeText = readStoreDraft(sessionId, newSessionDraftActive, sessionDrafts, newSessionDraft)
  const ownerKey = sessionId ?? (newSessionDraftActive ? '__new__' : '__none__')
  const [localText, setLocalText] = useState(storeText)
  const syncedRef = useRef({ key: ownerKey, value: storeText })

  if (syncedRef.current.key !== ownerKey || syncedRef.current.value !== storeText) {
    syncedRef.current = { key: ownerKey, value: storeText }
    if (localText !== storeText) setLocalText(storeText)
  }

  const [hiddenAttachments, setHiddenAttachments] = useState<
    readonly DesktopImageAttachment[] | null
  >(null)
  const visibleAttachments = hiddenAttachments === attachments ? [] : attachments

  useEffect(() => {
    setHiddenAttachments(null)
  }, [sessionId])

  useTextareaAutoHeight({
    textareaRef,
    text: localText,
    imageCount: visibleAttachments.length,
    fileCount,
    folderCount,
    composerHeight,
  })

  const updateDraft = useCallback(
    (nextValue: string) => {
      setLocalText(nextValue)
      syncedRef.current = { key: ownerKey, value: nextValue }
      if (sessionId === undefined) {
        if (!newSessionDraftActive) return
        if (typeof store.setNewSessionDraftQuiet === 'function') {
          store.setNewSessionDraftQuiet(nextValue)
        } else {
          store.setNewSessionDraft(nextValue)
        }
        return
      }
      if (typeof store.setSessionDraftQuiet === 'function') {
        store.setSessionDraftQuiet(sessionId, nextValue)
      } else {
        store.setSessionDraft(sessionId, nextValue)
      }
    },
    [newSessionDraftActive, ownerKey, sessionId, store],
  )

  const send = useOptimisticSend({
    sessionId,
    ownerKey,
    localText,
    attachments,
    composerReady: options.composerReady,
    commandActive: options.commandActive,
    filesPending: options.filesPending,
    sessionRunning: options.sessionRunning,
    busyEnter: options.busyEnter,
    syncedRef,
    setLocalText,
    setHiddenAttachments,
    onResetAfterSubmit: options.onResetAfterSubmit,
  })

  return { text: localText, visibleAttachments, updateDraft, send }
}
