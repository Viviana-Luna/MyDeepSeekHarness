/**
 * 输入区命令面板与 `@` 引用面板状态协调 Hook：聚合斜杠命令/Skill 分类浏览、
 * 项目文件与跨会话引用防抖检索、候选插入、外部点击关闭及 textarea 键盘拦截。
 * 运行在 renderer；持有文件引用防抖定时器与文档 pointerdown 监听，关闭或卸载时清理。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import {
  activeFileReferenceToken,
  formatDesktopFileMention,
  type DesktopActiveFileReferenceToken,
  type DesktopFileReferenceCandidate,
} from '../../../../shared/file-references.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { SessionCommandDirectoryState } from '../../models/workspace/store.ts'
import { useSessionReferenceSuggestions } from '../session-handoff/useSessionReferenceSuggestions.ts'
import type { CommandPaletteItem } from './CommandPalette.tsx'
import { getCommandPaletteKeyAction, parseLeadingSlashCommand } from './command-palette.ts'
import {
  buildCatalogItems,
  buildReferenceItems,
  buildTextareaAria,
  computeCommandInsertion,
  computeReferenceInsertion,
  filterCatalogByCategory,
  type CommandPickerState,
  type PaletteCategory,
  type SessionReferenceOption,
} from './composer-palette-model.ts'

export { resolveCommandPaletteTitle } from './composer-palette-model.ts'
export type {
  CommandPickerState,
  ComposerTextareaAria,
  PaletteCategory,
} from './composer-palette-model.ts'

interface FileReferenceFetchState {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly candidates: readonly DesktopFileReferenceCandidate[]
  readonly error: string | null
}

/** `useComposerPalettes` 入参约束。 */
export interface UseComposerPalettesOptions {
  readonly sessionId: string | undefined
  readonly sessionCwd: string | null
  readonly newSessionProjectId: string | null
  readonly composerFocused: boolean
  readonly composerAnchor: HTMLElement | null
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>
  readonly text: string
  readonly directoryState: SessionCommandDirectoryState
  readonly updateDraft: (nextValue: string) => void
  readonly onSend: (accelerated: boolean) => Promise<void>
  readonly onDropError: (message: string | null) => void
}

const FILE_REFERENCE_DEBOUNCE_MS = 100
const PLAIN_NAV_KEYS = new Set(['Enter', 'Tab', 'ArrowDown', 'ArrowUp'])

const IDLE_FILE_REF_STATE: FileReferenceFetchState = {
  status: 'idle',
  candidates: [],
  error: null,
}

function focusTextareaAt(textareaRef: RefObject<HTMLTextAreaElement | null>, offset: number): void {
  queueMicrotask(() => {
    textareaRef.current?.focus()
    textareaRef.current?.setSelectionRange(offset, offset)
  })
}

function useFileReferenceLookup(
  open: boolean,
  token: DesktopActiveFileReferenceToken | null,
  sessionId: string | undefined,
): FileReferenceFetchState {
  const store = useWorkspaceStore()
  const [state, setState] = useState<FileReferenceFetchState>(IDLE_FILE_REF_STATE)
  const query = token?.query

  useEffect(() => {
    if (!open || query === undefined || sessionId === undefined) {
      setState(previous => (previous.status === 'idle' ? previous : IDLE_FILE_REF_STATE))
      return
    }
    let active = true
    const timerId = window.setTimeout(() => {
      setState({ status: 'loading', candidates: [], error: null })
      void store.listFileReferences(sessionId, query).then(
        candidates => {
          if (active) setState({ status: 'ready', candidates, error: null })
        },
        error => {
          if (!active) return
          const message = error instanceof Error ? error.message : '文件引用暂时不可用'
          setState({ status: 'error', candidates: [], error: message })
        },
      )
    }, FILE_REFERENCE_DEBOUNCE_MS)

    return () => {
      active = false
      window.clearTimeout(timerId)
    }
  }, [open, query, sessionId, store])

  return state
}

function useOutsidePaletteDismiss(options: {
  readonly active: boolean
  readonly composerAnchor: HTMLElement | null
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>
  readonly hasPicker: boolean
  readonly onDismissAll: () => void
}): void {
  const { active, composerAnchor, textareaRef, hasPicker, onDismissAll } = options
  useEffect(() => {
    if (!active || composerAnchor === null) return
    const handlePointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return
      if (event.target.closest('.composer-plus-button') !== null) return
      if (event.target === textareaRef.current && !hasPicker) return
      if (event.target.closest('[data-composer-palette="true"]') !== null) return
      onDismissAll()
    }
    document.addEventListener('pointerdown', handlePointerDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
    }
  }, [active, composerAnchor, hasPicker, onDismissAll, textareaRef])
}

function useDirectoryAutoLoad(
  open: boolean,
  status: SessionCommandDirectoryState['status'],
  sessionId: string | undefined,
): void {
  const store = useWorkspaceStore()
  useEffect(() => {
    if (!open) return
    if (status === 'idle' || status === 'stale' || status === 'error') {
      void store.loadSessionCommandDirectory(sessionId ?? null, status === 'error')
    }
  }, [open, sessionId, status, store])
}

function extractCommandName(itemId: string): string | null {
  const sep = itemId.indexOf(':')
  const name = sep === -1 ? '' : itemId.slice(sep + 1)
  return name === '' || name === 'unavailable' ? null : name
}

function useCommandPaletteSlice(
  options: UseComposerPalettesOptions,
  clampedCaret: number,
  setCaret: (offset: number) => void,
) {
  const [dismissed, setDismissed] = useState(false)
  const [fromButton, setFromButton] = useState(false)
  const [picker, setPicker] = useState<CommandPickerState | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)

  const slashToken = parseLeadingSlashCommand(options.text, clampedCaret)
  const open =
    options.composerFocused &&
    options.sessionId !== undefined &&
    (slashToken !== null || picker !== null) &&
    !dismissed
  const query = picker?.query ?? slashToken?.query ?? ''
  const category: PaletteCategory = picker?.category ?? 'home'

  const allItems = useMemo(
    () => buildCatalogItems(options.directoryState),
    [options.directoryState],
  )
  const filteredItems = useMemo(
    () => filterCatalogByCategory(allItems, category, query),
    [allItems, category, query],
  )
  const listboxVisible =
    open && options.directoryState.status === 'ready' && filteredItems.length > 0

  useEffect(() => {
    setDismissed(false)
    setPicker(null)
    setActiveIndex(0)
  }, [options.newSessionProjectId, options.sessionId])

  useDirectoryAutoLoad(open, options.directoryState.status, options.sessionId)

  useEffect(() => {
    const firstEnabled = filteredItems.findIndex(item => item.disabled !== true)
    setActiveIndex(firstEnabled === -1 ? 0 : firstEnabled)
  }, [filteredItems])

  const selectCommand = useCallback(
    (item: CommandPaletteItem) => {
      if (options.sessionId === undefined || item.disabled) return
      if (item.id === 'category:skill' || item.id === 'category:command') {
        setPicker({ category: item.id === 'category:skill' ? 'skill' : 'command', query: '' })
        return
      }
      const name = extractCommandName(item.id)
      if (name === null) return
      const insertion = computeCommandInsertion(name, options.text, clampedCaret, slashToken)
      options.updateDraft(insertion.nextText)
      setCaret(insertion.nextCaret)
      setDismissed(true)
      setPicker(null)
      focusTextareaAt(options.textareaRef, insertion.nextCaret)
    },
    [clampedCaret, options, setCaret, slashToken],
  )

  return {
    slashToken,
    open,
    fromButton,
    setFromButton,
    query,
    category,
    picker,
    setPicker,
    setDismissed,
    filteredItems,
    listboxVisible,
    activeIndex,
    setActiveIndex,
    selectCommand,
  }
}

function resolveReferenceSelection(options: {
  readonly item: CommandPaletteItem
  readonly text: string
  readonly token: DesktopActiveFileReferenceToken
  readonly fileCandidates: readonly DesktopFileReferenceCandidate[]
  readonly sessionCandidates: readonly SessionReferenceOption[]
}):
  | { readonly nextText: string; readonly nextCaret: number; readonly dismiss: boolean }
  | 'invalid'
  | null {
  const { item, text, token, fileCandidates, sessionCandidates } = options
  if (item.id.startsWith('session-reference:')) {
    const candidate = sessionCandidates[Number(item.id.slice('session-reference:'.length))]
    if (candidate === undefined) return null
    const insertion = computeReferenceInsertion(text, token, candidate.mention, true)
    return { ...insertion, dismiss: true }
  }
  const candidate = fileCandidates[Number(item.id.slice('file-reference:'.length))]
  if (candidate === undefined) return null
  const mention = formatDesktopFileMention(candidate, token.quoted)
  if (mention === null) return 'invalid'
  const insertion = computeReferenceInsertion(text, token, mention, candidate.kind === 'file')
  return { ...insertion, dismiss: candidate.kind === 'file' }
}

function useFileReferenceSlice(options: {
  readonly root: UseComposerPalettesOptions
  readonly clampedCaret: number
  readonly setCaret: (offset: number) => void
  readonly commandPaletteOpen: boolean
  readonly hasSlashToken: boolean
}) {
  const { root, clampedCaret, setCaret, commandPaletteOpen, hasSlashToken } = options
  const [dismissed, setDismissed] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  const token = activeFileReferenceToken(root.text, clampedCaret)
  const open =
    root.composerFocused &&
    root.sessionId !== undefined &&
    token !== null &&
    !hasSlashToken &&
    !commandPaletteOpen &&
    !dismissed

  const fileState = useFileReferenceLookup(open, token, root.sessionId)
  const sessionState = useSessionReferenceSuggestions({
    open,
    query: token?.query ?? '',
    excludeRefId: root.sessionId ?? null,
    currentCwd: root.sessionCwd,
  })
  const items = useMemo(
    () =>
      buildReferenceItems(fileState.candidates, sessionState.candidates, token?.quoted === true),
    [fileState.candidates, sessionState.candidates, token?.quoted],
  )
  const listboxVisible =
    open && (fileState.status === 'ready' || sessionState.status === 'ready') && items.length > 0

  useEffect(() => {
    setDismissed(false)
    setActiveIndex(0)
  }, [root.newSessionProjectId, root.sessionId])

  useEffect(() => {
    setActiveIndex(0)
  }, [items])

  const selectFileReference = useCallback(
    (item: CommandPaletteItem) => {
      if (root.sessionId === undefined || token === null || item.disabled) return
      const resolved = resolveReferenceSelection({
        item,
        text: root.text,
        token,
        fileCandidates: fileState.candidates,
        sessionCandidates: sessionState.candidates,
      })
      if (resolved === null) return
      if (resolved === 'invalid') {
        root.onDropError('这个路径无法用 @file 语法表示')
        return
      }
      root.updateDraft(resolved.nextText)
      setCaret(resolved.nextCaret)
      setDismissed(resolved.dismiss)
      focusTextareaAt(root.textareaRef, resolved.nextCaret)
    },
    [fileState.candidates, root, sessionState.candidates, setCaret, token],
  )

  return {
    token,
    open,
    setDismissed,
    fileState,
    items,
    listboxVisible,
    activeIndex,
    setActiveIndex,
    selectFileReference,
  }
}

type CommandSlice = ReturnType<typeof useCommandPaletteSlice>
type FileRefSlice = ReturnType<typeof useFileReferenceSlice>

function interceptPaletteKey(options: {
  readonly event: KeyboardEvent<HTMLTextAreaElement>
  readonly items: readonly CommandPaletteItem[]
  readonly activeIndex: number
  readonly onActive: (index: number) => void
  readonly onSelect: (item: CommandPaletteItem) => void
  readonly onDismiss: () => void
  readonly onEnterFallback?: () => void
}): boolean {
  const { event, items, activeIndex, onActive, onSelect, onDismiss, onEnterFallback } = options
  const action = getCommandPaletteKeyAction(event.key, items, activeIndex)
  if (action !== null) {
    event.preventDefault()
    if (action.kind === 'active') onActive(action.index)
    else if (action.kind === 'select') {
      const target = items[action.index]
      if (target !== undefined) onSelect(target)
    } else onDismiss()
    return true
  }
  if (!PLAIN_NAV_KEYS.has(event.key)) return false
  event.preventDefault()
  if (event.key === 'Enter') onEnterFallback?.()
  return true
}

function usePaletteKeyboardHandler(
  cmd: CommandSlice,
  ref: FileRefSlice,
  onSend: (accelerated: boolean) => Promise<void>,
) {
  return useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing) return
      const isShiftEnter = event.key === 'Enter' && event.shiftKey
      if (ref.open && ref.token !== null && !isShiftEnter) {
        const handled = interceptPaletteKey({
          event,
          items: ref.listboxVisible ? ref.items : [],
          activeIndex: ref.activeIndex,
          onActive: ref.setActiveIndex,
          onSelect: ref.selectFileReference,
          onDismiss: () => ref.setDismissed(true),
        })
        if (handled) return
      }
      if (cmd.open && cmd.slashToken !== null && !isShiftEnter) {
        const handled = interceptPaletteKey({
          event,
          items: cmd.listboxVisible ? cmd.filteredItems : [],
          activeIndex: cmd.activeIndex,
          onActive: cmd.setActiveIndex,
          onSelect: cmd.selectCommand,
          onDismiss: () => cmd.setDismissed(true),
          onEnterFallback: () => {
            void onSend(event.metaKey || event.ctrlKey)
          },
        })
        if (handled) return
      }
      if (event.key !== 'Enter' || event.shiftKey) return
      event.preventDefault()
      void onSend(event.metaKey || event.ctrlKey)
    },
    [cmd, onSend, ref],
  )
}

function usePaletteControlCallbacks(options: {
  readonly root: UseComposerPalettesOptions
  readonly clampedCaret: number
  readonly setCaret: (offset: number) => void
  readonly cmd: CommandSlice
  readonly ref: FileRefSlice
}) {
  const { root, clampedCaret, setCaret, cmd, ref } = options

  const openCommandCategory = useCallback(
    (category: 'command' | 'skill') => {
      cmd.setFromButton(true)
      cmd.setPicker({ category, query: '' })
      cmd.setDismissed(false)
      ref.setDismissed(true)
    },
    [cmd.setDismissed, cmd.setFromButton, cmd.setPicker, ref.setDismissed],
  )

  const triggerFileReference = useCallback(() => {
    if (root.sessionId === undefined) return
    cmd.setPicker(null)
    cmd.setDismissed(true)
    ref.setDismissed(false)
    if (activeFileReferenceToken(root.text, clampedCaret) !== null) {
      focusTextareaAt(root.textareaRef, clampedCaret)
      return
    }
    const before = root.text.slice(0, clampedCaret)
    const prefix = before.length > 0 && !/\s$/u.test(before) ? ' @' : '@'
    const nextCaret = clampedCaret + prefix.length
    root.updateDraft(`${before}${prefix}${root.text.slice(clampedCaret)}`)
    setCaret(nextCaret)
    focusTextareaAt(root.textareaRef, nextCaret)
  }, [clampedCaret, cmd.setDismissed, cmd.setPicker, ref.setDismissed, root, setCaret])

  const resetOnDraftChange = useCallback(
    (nextSelectionStart: number) => {
      setCaret(nextSelectionStart)
      if (!cmd.open) cmd.setFromButton(false)
      cmd.setPicker(null)
      cmd.setDismissed(false)
      ref.setDismissed(false)
    },
    [cmd.open, cmd.setDismissed, cmd.setFromButton, cmd.setPicker, ref.setDismissed, setCaret],
  )

  const resetOnSubmit = useCallback(() => {
    setCaret(0)
    cmd.setDismissed(false)
    cmd.setPicker(null)
  }, [cmd.setDismissed, cmd.setPicker, setCaret])

  const closeCommandPalette = useCallback(() => {
    cmd.setDismissed(true)
    cmd.setPicker(null)
    root.textareaRef.current?.focus()
  }, [cmd.setDismissed, cmd.setPicker, root.textareaRef])

  const closeFileRefPalette = useCallback(() => {
    ref.setDismissed(true)
    root.textareaRef.current?.focus()
  }, [ref.setDismissed, root.textareaRef])

  const clearPaletteOrigin = useCallback(() => {
    cmd.setFromButton(false)
  }, [cmd.setFromButton])

  const dismissPickerForPlusMenu = useCallback(() => {
    if (cmd.open && cmd.picker !== null) {
      cmd.setPicker(null)
      cmd.setDismissed(true)
    }
  }, [cmd.open, cmd.picker, cmd.setDismissed, cmd.setPicker])

  return {
    openCommandCategory,
    triggerFileReference,
    resetOnDraftChange,
    resetOnSubmit,
    closeCommandPalette,
    closeFileRefPalette,
    clearPaletteOrigin,
    dismissPickerForPlusMenu,
  }
}

/** 管理输入区命令/Skill 面板与 `@` 文件/会话引用面板的全部状态与交互。 */
export function useComposerPalettes(options: UseComposerPalettesOptions) {
  const [caret, setCaret] = useState(0)
  const clampedCaret = Math.min(caret, options.text.length)

  const cmd = useCommandPaletteSlice(options, clampedCaret, setCaret)
  const ref = useFileReferenceSlice({
    root: options,
    clampedCaret,
    setCaret,
    commandPaletteOpen: cmd.open,
    hasSlashToken: cmd.slashToken !== null,
  })

  const dismissAll = useCallback(() => {
    cmd.setDismissed(true)
    cmd.setPicker(null)
    ref.setDismissed(true)
  }, [cmd.setDismissed, cmd.setPicker, ref.setDismissed])

  useOutsidePaletteDismiss({
    active: cmd.open || ref.open,
    composerAnchor: options.composerAnchor,
    textareaRef: options.textareaRef,
    hasPicker: cmd.picker !== null,
    onDismissAll: dismissAll,
  })

  const handleTextareaKeyDown = usePaletteKeyboardHandler(cmd, ref, options.onSend)
  const controls = usePaletteControlCallbacks({ root: options, clampedCaret, setCaret, cmd, ref })
  const textareaAria = buildTextareaAria({
    commandListboxVisible: cmd.listboxVisible,
    pickerActive: cmd.picker !== null,
    commandOpen: cmd.open,
    activeCommand: cmd.listboxVisible ? cmd.filteredItems[cmd.activeIndex] : undefined,
    fileRefListboxVisible: ref.listboxVisible,
    fileRefOpen: ref.open,
    activeFileRef: ref.listboxVisible ? ref.items[ref.activeIndex] : undefined,
  })

  return {
    paletteOpen: cmd.open,
    paletteFromButton: cmd.fromButton,
    paletteQuery: cmd.query,
    paletteCategory: cmd.category,
    picker: cmd.picker,
    setPicker: cmd.setPicker,
    filteredCommandItems: cmd.filteredItems,
    activeCommandIndex: cmd.activeIndex,
    setActiveCommandIndex: cmd.setActiveIndex,
    fileRefOpen: ref.open,
    fileRefToken: ref.token,
    fileRefState: ref.fileState,
    fileRefItems: ref.items,
    activeFileRefIndex: ref.activeIndex,
    setActiveFileRefIndex: ref.setActiveIndex,
    textareaAria,
    setCaret,
    selectCommand: cmd.selectCommand,
    selectFileReference: ref.selectFileReference,
    handleTextareaKeyDown,
    ...controls,
  }
}
