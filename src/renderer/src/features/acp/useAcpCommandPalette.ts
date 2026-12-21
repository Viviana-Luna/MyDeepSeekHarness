/**
 * ACP 输入区斜杠命令面板交互 Hook：复用原生 `CommandPalette` 的行首 `/` 解析、模糊过滤、
 * 按钮液态展开与键盘导航逻辑，并将选中结果插回草稿输入区。
 * 运行在 renderer；仅管理单输入框的局部交互态，无持久化副作用。
 */
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import { type CommandPaletteItem } from '../composer/CommandPalette.tsx'
import {
  filterCommandPaletteItems,
  getCommandPaletteKeyAction,
  parseLeadingSlashCommand,
  type SlashCommandToken,
} from '../composer/command-palette.ts'
import {
  applySelectedAcpCommand,
  buildAcpCommandPaletteItems,
  type AcpCommandSource,
} from './acp-commands.ts'
import type { AcpAvailableCommand } from './acp-types.ts'

/** 初始化 ACP 输入区斜杠命令面板所需的外部输入。 */
export interface UseAcpCommandPaletteInput {
  readonly sessionKey: string
  readonly draft: string
  readonly disabled: boolean
  readonly visible: boolean
  readonly commands: readonly AcpAvailableCommand[]
  readonly commandSource: AcpCommandSource
  readonly textareaRef: { readonly current: HTMLTextAreaElement | null }
  readonly onDraftChange: (next: string) => void
}

function useAcpPaletteSelection(input: {
  readonly draft: string
  readonly caret: number
  readonly slashToken: SlashCommandToken | null
  readonly textareaRef: { readonly current: HTMLTextAreaElement | null }
  readonly onDraftChange: (next: string) => void
  readonly setCaret: (next: number) => void
  readonly setDismissed: (next: boolean) => void
  readonly setPickerQuery: (next: string | null) => void
}) {
  const {
    draft,
    caret,
    slashToken,
    textareaRef,
    onDraftChange,
    setCaret,
    setDismissed,
    setPickerQuery,
  } = input
  return useCallback(
    (item: CommandPaletteItem) => {
      if (item.disabled || !item.id.startsWith('command:')) return
      const commandName = item.id.slice('command:'.length)
      if (!commandName) return
      const { nextDraft, nextCaret } = applySelectedAcpCommand({
        draft,
        caret,
        slashToken,
        commandName,
      })
      onDraftChange(nextDraft)
      setCaret(nextCaret)
      setDismissed(true)
      setPickerQuery(null)
      queueMicrotask(() => {
        textareaRef.current?.focus()
        textareaRef.current?.setSelectionRange(nextCaret, nextCaret)
      })
    },
    [caret, draft, onDraftChange, setCaret, setDismissed, setPickerQuery, slashToken, textareaRef],
  )
}

function useAcpPaletteKeyHandler(input: {
  readonly open: boolean
  readonly slashToken: SlashCommandToken | null
  readonly filteredItems: readonly CommandPaletteItem[]
  readonly activeIndex: number
  readonly setActiveIndex: (next: number) => void
  readonly selectItem: (item: CommandPaletteItem) => void
  readonly dismiss: () => void
}) {
  const { open, slashToken, filteredItems, activeIndex, setActiveIndex, selectItem, dismiss } =
    input
  return useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (event.nativeEvent.isComposing || !open || slashToken === null) return false
      if (event.key === 'Enter' && event.shiftKey) return false
      const action = getCommandPaletteKeyAction(event.key, filteredItems, activeIndex)
      if (action === null) return false
      event.preventDefault()
      if (action.kind === 'active') setActiveIndex(action.index)
      else if (action.kind === 'select') {
        const picked = filteredItems[action.index]
        if (picked) selectItem(picked)
      } else if (action.kind === 'dismiss') {
        dismiss()
      }
      return true
    },
    [activeIndex, dismiss, filteredItems, open, selectItem, setActiveIndex, slashToken],
  )
}

function useAcpPaletteState(input: {
  readonly sessionKey: string
  readonly draft: string
  readonly disabled: boolean
  readonly visible: boolean
  readonly commands: readonly AcpAvailableCommand[]
  readonly commandSource: AcpCommandSource
}) {
  const { sessionKey, draft, disabled, visible, commands, commandSource } = input
  const [caret, setCaret] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [pickerQuery, setPickerQuery] = useState<string | null>(null)
  const [openedFromButton, setOpenedFromButton] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  useEffect(() => {
    setDismissed(false)
    setPickerQuery(null)
    setOpenedFromButton(false)
    setActiveIndex(0)
  }, [sessionKey])

  const slashToken = useMemo(() => parseLeadingSlashCommand(draft, caret), [caret, draft])
  const open = visible && !disabled && (pickerQuery !== null || (slashToken !== null && !dismissed))
  const query = pickerQuery ?? slashToken?.query ?? ''
  const allItems = useMemo(
    () => buildAcpCommandPaletteItems(commands, commandSource),
    [commandSource, commands],
  )
  const filteredItems = useMemo(() => filterCommandPaletteItems(allItems, query), [allItems, query])

  useEffect(() => {
    if (disabled || !visible) {
      setPickerQuery(null)
      setDismissed(false)
    }
  }, [disabled, visible])

  useEffect(() => {
    setActiveIndex(current =>
      filteredItems.length > 0 && current < filteredItems.length ? current : 0,
    )
  }, [filteredItems.length, query])

  return {
    caret,
    setCaret,
    setDismissed,
    pickerQuery,
    setPickerQuery,
    openedFromButton,
    setOpenedFromButton,
    activeIndex,
    setActiveIndex,
    slashToken,
    open,
    query,
    allItems,
    filteredItems,
  }
}

function useAcpPaletteControls(input: {
  readonly disabled: boolean
  readonly open: boolean
  readonly pickerQuery: string | null
  readonly textareaRef: { readonly current: HTMLTextAreaElement | null }
  readonly setDismissed: (next: boolean) => void
  readonly setPickerQuery: (next: string | null) => void
  readonly setOpenedFromButton: (next: boolean) => void
  readonly setActiveIndex: (next: number) => void
}) {
  const {
    disabled,
    open,
    pickerQuery,
    textareaRef,
    setDismissed,
    setPickerQuery,
    setOpenedFromButton,
    setActiveIndex,
  } = input
  const clearButtonOrigin = useCallback(() => setOpenedFromButton(false), [setOpenedFromButton])
  const dismiss = useCallback(() => {
    setDismissed(true)
    setPickerQuery(null)
    textareaRef.current?.focus()
  }, [setDismissed, setPickerQuery, textareaRef])
  const openFromButton = useCallback(() => {
    if (disabled) return
    setOpenedFromButton(true)
    setDismissed(false)
    setPickerQuery('')
    setActiveIndex(0)
  }, [disabled, setActiveIndex, setDismissed, setOpenedFromButton, setPickerQuery])
  const toggleFromButton = useCallback(() => {
    if (disabled) return
    if (open && pickerQuery !== null) {
      setPickerQuery(null)
      setDismissed(true)
      return
    }
    openFromButton()
  }, [disabled, open, openFromButton, pickerQuery, setDismissed, setPickerQuery])
  return { clearButtonOrigin, dismiss, openFromButton, toggleFromButton }
}

/** 管理单个 ACP 输入框的 `/` 斜杠命令面板显隐、过滤、键盘选择与按钮切换状态。 */
export function useAcpCommandPalette(input: UseAcpCommandPaletteInput) {
  const { draft, disabled, textareaRef, onDraftChange } = input
  const state = useAcpPaletteState(input)
  const {
    setCaret,
    setDismissed,
    setPickerQuery,
    setOpenedFromButton,
    setActiveIndex,
    open,
    pickerQuery,
  } = state
  const controls = useAcpPaletteControls({
    disabled,
    open,
    pickerQuery,
    textareaRef,
    setDismissed,
    setPickerQuery,
    setOpenedFromButton,
    setActiveIndex,
  })
  const selectItem = useAcpPaletteSelection({
    draft,
    caret: state.caret,
    slashToken: state.slashToken,
    textareaRef,
    onDraftChange,
    setCaret,
    setDismissed,
    setPickerQuery,
  })
  const handleDraftInput = useCallback(
    (nextValue: string, nextCaret: number) => {
      onDraftChange(nextValue)
      setCaret(nextCaret)
      if (!open) setOpenedFromButton(false)
      setPickerQuery(null)
      setDismissed(false)
    },
    [onDraftChange, open, setCaret, setDismissed, setOpenedFromButton, setPickerQuery],
  )
  const handleKeyDown = useAcpPaletteKeyHandler({
    open,
    slashToken: state.slashToken,
    filteredItems: state.filteredItems,
    activeIndex: state.activeIndex,
    setActiveIndex,
    selectItem,
    dismiss: controls.dismiss,
  })

  return {
    open,
    query: state.query,
    focusSearch: pickerQuery !== null,
    openedFromButton: state.openedFromButton,
    activeIndex: state.activeIndex,
    filteredItems: state.filteredItems,
    emptyText:
      state.allItems.length === 0
        ? '当前 ACP 引擎尚未下发斜杠命令，仍可直接输入 / 命令发送'
        : '没有匹配的斜杠命令',
    setCaret,
    setActiveIndex,
    setPickerQuery,
    ...controls,
    selectItem,
    handleDraftInput,
    handleKeyDown,
  }
}
