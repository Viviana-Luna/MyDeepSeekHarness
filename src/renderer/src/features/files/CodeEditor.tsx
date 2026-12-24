import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from '@codemirror/language'
import { Compartment, EditorState, Transaction } from '@codemirror/state'
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from '@codemirror/view'
import { Clipboard, Copy, CornerDownRight, Scissors, TextSelect } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  resolveContextMenuPoint,
  useContextMenu,
  type ContextMenuEntry,
} from '../../shared/ui/AppContextMenu.tsx'
import { runDesktopEditAction } from '../../shared/ui/text-context-menu.ts'
import type { OutlineItem, ProjectTextFile } from '../project-workspace/project-types.ts'
import {
  detectLineSeparator,
  type FileNavigationTarget,
} from '../project-workspace/workspace-project.ts'
import { loadCodeLanguage } from './code-editor-language.ts'
import { codeEditorTheme } from './code-editor-theme.ts'
import { outlineFromEditorState } from './code-outline.ts'

interface CodeEditorProps {
  file: ProjectTextFile
  content: string
  selectedLine?: number | null
  navigationTarget?: FileNavigationTarget | null
  externalSyncToken?: number
  saving: boolean
  onChange(content: string): void
  onSave(): void
  onOutlineChange(items: readonly OutlineItem[]): void
  onActiveLineChange(line: number): void
  onCursorChange?(cursor: { line: number; column: number }): void
  onGoToDefinition?(target: { readonly line: number; readonly column: number }): void
}

/** 按编辑器配置的原始行尾序列（LF/CRLF）导出完整文档文本，避免破坏 Windows 文件换行符。 */
export function serializeEditorDocument(state: EditorState): string {
  return state.doc.sliceString(0, state.doc.length, state.lineBreak)
}

function clampCursorOffset(
  doc: EditorView['state']['doc'],
  targetLineNumber: number,
  targetColumnOffset: number,
): number {
  if (doc.lines === 0) return 0
  const lineNumber = Math.min(Math.max(targetLineNumber, 1), doc.lines)
  const line = doc.line(lineNumber)
  return Math.min(line.from + Math.max(0, targetColumnOffset), line.to)
}

export default function CodeEditor({
  file,
  content,
  selectedLine = null,
  navigationTarget = null,
  externalSyncToken = 0,
  saving,
  onChange,
  onSave,
  onOutlineChange,
  onActiveLineChange,
  onCursorChange,
  onGoToDefinition,
}: CodeEditorProps) {
  const { openContextMenu, contextMenuNode } = useContextMenu()
  const parentRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const onChangeRef = useRef(onChange)
  const onSaveRef = useRef(onSave)
  const onOutlineChangeRef = useRef(onOutlineChange)
  const onActiveLineChangeRef = useRef(onActiveLineChange)
  const onCursorChangeRef = useRef(onCursorChange)
  const onGoToDefinitionRef = useRef(onGoToDefinition)
  onCursorChangeRef.current = onCursorChange
  onGoToDefinitionRef.current = onGoToDefinition
  const syncing = useRef(false)
  const lineSeparatorCompartment = useRef(new Compartment())
  const historyCompartment = useRef(new Compartment())
  const lastSyncTokenRef = useRef(externalSyncToken)
  const lastEmittedContentRef = useRef<string | null>(null)
  const lastNavigationTokenRef = useRef<number | null>(null)
  const [languageState, setLanguageState] = useState<'loading' | 'ready' | 'error'>('loading')
  onChangeRef.current = onChange
  onSaveRef.current = onSave
  onOutlineChangeRef.current = onOutlineChange
  onActiveLineChangeRef.current = onActiveLineChange

  useEffect(() => {
    const parent = parentRef.current
    if (parent === null) return
    const language = new Compartment()
    const separator = detectLineSeparator(file.content)
    setLanguageState('loading')
    lastSyncTokenRef.current = externalSyncToken
    lastEmittedContentRef.current = null
    lastNavigationTokenRef.current = null
    let outlineTimer: number | undefined
    const scheduleOutline = () => {
      if (outlineTimer !== undefined) window.clearTimeout(outlineTimer)
      outlineTimer = window.setTimeout(() => {
        outlineTimer = undefined
        if (viewRef.current !== null)
          onOutlineChangeRef.current(outlineFromEditorState(viewRef.current.state))
      }, 80)
    }
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: content,
        extensions: [
          lineSeparatorCompartment.current.of(EditorState.lineSeparator.of(separator)),
          EditorState.readOnly.of(false),
          ['markdown', 'text'].includes(file.language.toLowerCase()) ? EditorView.lineWrapping : [],
          EditorView.contentAttributes.of({
            'aria-label': `${file.relativePath} 的代码内容`,
            spellcheck: 'false',
          }),
          lineNumbers(),
          highlightSpecialChars(),
          drawSelection(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          bracketMatching(),
          foldGutter(),
          indentOnInput(),
          EditorState.tabSize.of(2),
          historyCompartment.current.of(history()),
          keymap.of([
            {
              key: 'Mod-s',
              preventDefault: true,
              run: () => {
                onSaveRef.current()
                return true
              },
            },
            {
              key: 'F12',
              preventDefault: true,
              run: editorView => {
                if (onGoToDefinitionRef.current === undefined) return false
                const head = editorView.state.selection.main.head
                const line = editorView.state.doc.lineAt(head)
                onGoToDefinitionRef.current({
                  line: line.number,
                  column: head - line.from + 1,
                })
                return true
              },
            },
            indentWithTab,
            ...foldKeymap,
            ...defaultKeymap,
            ...historyKeymap,
          ]),
          EditorView.domEventHandlers({
            mousedown: (event, editorView) => {
              if (onGoToDefinitionRef.current === undefined) return false
              if (event.button !== 0 || event.altKey || event.shiftKey) return false
              const isMac = /mac/iu.test(navigator.platform || navigator.userAgent)
              const modPressed = isMac
                ? event.metaKey && !event.ctrlKey
                : event.ctrlKey && !event.metaKey
              if (!modPressed) return false
              const pos = editorView.posAtCoords({ x: event.clientX, y: event.clientY })
              if (pos === null) return false
              event.preventDefault()
              const line = editorView.state.doc.lineAt(pos)
              editorView.dispatch({ selection: { anchor: pos } })
              onGoToDefinitionRef.current({
                line: line.number,
                column: pos - line.from + 1,
              })
              return true
            },
          }),
          EditorView.updateListener.of(update => {
            if (update.docChanged && !syncing.current) {
              const serialized = serializeEditorDocument(update.state)
              lastEmittedContentRef.current = serialized
              onChangeRef.current(serialized)
              scheduleOutline()
            }
            if (update.selectionSet && !syncing.current) {
              const head = update.state.selection.main.head
              const line = update.state.doc.lineAt(head)
              onActiveLineChangeRef.current(line.number)
              onCursorChangeRef.current?.({ line: line.number, column: head - line.from + 1 })
            }
          }),
          language.of([]),
          codeEditorTheme,
        ],
      }),
    })
    viewRef.current = view
    onCursorChangeRef.current?.({ line: 1, column: 1 })
    let active = true
    void loadCodeLanguage(file.language)
      .then(support => {
        if (!active) return
        view.dispatch({ effects: language.reconfigure(support) })
        setLanguageState('ready')
        scheduleOutline()
      })
      .catch(() => {
        if (!active) return
        setLanguageState('error')
      })
    return () => {
      active = false
      if (outlineTimer !== undefined) window.clearTimeout(outlineTimer)
      viewRef.current = null
      view.destroy()
      onOutlineChangeRef.current([])
    }
  }, [file.language, file.relativePath])

  useEffect(() => {
    const view = viewRef.current
    if (view === null) return
    const tokenChanged = externalSyncToken !== lastSyncTokenRef.current
    lastSyncTokenRef.current = externalSyncToken
    // 跳过刚由本编辑器回传给父状态的同值回流，避免每次击键重复把整篇文档再序列化一遍。
    if (!tokenChanged && lastEmittedContentRef.current === content) return
    lastEmittedContentRef.current = null
    const nextSeparator = detectLineSeparator(file.content)
    const currentText = serializeEditorDocument(view.state)
    if (!tokenChanged && currentText === content) return
    const previousHead = view.state.selection.main.head
    const previousLine = view.state.doc.lineAt(previousHead)
    const previousColumnOffset = previousHead - previousLine.from
    const scrollTop = view.scrollDOM.scrollTop
    const scrollLeft = view.scrollDOM.scrollLeft
    syncing.current = true
    try {
      const effects = [
        lineSeparatorCompartment.current.reconfigure(EditorState.lineSeparator.of(nextSeparator)),
        ...(tokenChanged ? [historyCompartment.current.reconfigure(history())] : []),
      ]
      view.dispatch({
        effects,
        ...(currentText === content
          ? {}
          : { changes: { from: 0, to: view.state.doc.length, insert: content } }),
        annotations: Transaction.addToHistory.of(false),
      })
      if (currentText !== content) {
        const nextAnchor = clampCursorOffset(
          view.state.doc,
          previousLine.number,
          previousColumnOffset,
        )
        view.dispatch({
          selection: { anchor: nextAnchor },
          annotations: Transaction.addToHistory.of(false),
        })
        const nextLine = view.state.doc.lineAt(nextAnchor)
        onCursorChangeRef.current?.({
          line: nextLine.number,
          column: nextAnchor - nextLine.from + 1,
        })
        requestAnimationFrame(() => {
          if (viewRef.current !== view) return
          view.scrollDOM.scrollTop = scrollTop
          view.scrollDOM.scrollLeft = scrollLeft
        })
      }
    } finally {
      syncing.current = false
    }
  }, [content, externalSyncToken, file.content])

  useEffect(() => {
    const view = viewRef.current
    if (view === null || view.state.doc.lines === 0) return
    let targetLineNumber: number | null = null
    if (navigationTarget !== null) {
      if (lastNavigationTokenRef.current === navigationTarget.token) return
      lastNavigationTokenRef.current = navigationTarget.token
      targetLineNumber = navigationTarget.line
    } else if (selectedLine !== null) {
      targetLineNumber = selectedLine
    }
    if (targetLineNumber === null) return
    const clampedLine = Math.min(Math.max(targetLineNumber, 1), view.state.doc.lines)
    if (
      navigationTarget === null &&
      view.state.doc.lineAt(view.state.selection.main.head).number === clampedLine
    ) {
      return
    }
    const line = view.state.doc.line(clampedLine)
    view.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
    })
  }, [file.relativePath, navigationTarget, selectedLine])

  const handleEditorContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const view = viewRef.current
    if (view === null) return
    event.preventDefault()
    event.stopPropagation()
    const selection = view.state.selection.main
    const hasSelection = !selection.empty
    const selectedText = hasSelection
      ? view.state.doc.sliceString(selection.from, selection.to)
      : ''
    const point = resolveContextMenuPoint(event)
    const clickedPos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? selection.head
    const clickedLine = view.state.doc.lineAt(clickedPos)
    const items: ContextMenuEntry[] = [
      {
        kind: 'item',
        id: 'cm-cut',
        label: '剪切',
        icon: <Scissors size={14} aria-hidden="true" />,
        disabled: !hasSelection,
        onSelect: () => runDesktopEditAction('cut', view.contentDOM),
      },
      {
        kind: 'item',
        id: 'cm-copy',
        label: '复制',
        icon: <Copy size={14} aria-hidden="true" />,
        disabled: !hasSelection,
        onSelect: () => runDesktopEditAction('copy', view.contentDOM, selectedText),
      },
      {
        kind: 'item',
        id: 'cm-paste',
        label: '粘贴',
        icon: <Clipboard size={14} aria-hidden="true" />,
        onSelect: () => runDesktopEditAction('paste', view.contentDOM),
      },
      { kind: 'separator', id: 'cm-sep-all' },
      {
        kind: 'item',
        id: 'cm-select-all',
        label: '全选',
        icon: <TextSelect size={14} aria-hidden="true" />,
        onSelect: () => {
          view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } })
          view.focus()
        },
      },
    ]
    if (onGoToDefinition !== undefined) {
      items.push(
        { kind: 'separator', id: 'cm-sep-nav' },
        {
          kind: 'item',
          id: 'cm-goto-def',
          label: '跳转定义',
          shortcut: 'F12',
          icon: <CornerDownRight size={14} aria-hidden="true" />,
          onSelect: () => {
            onGoToDefinition({
              line: clickedLine.number,
              column: clickedPos - clickedLine.from + 1,
            })
          },
        },
      )
    }
    openContextMenu({
      x: point.x,
      y: point.y,
      label: `${file.relativePath} 代码编辑菜单`,
      restoreFocusTo: view.contentDOM,
      restoreFocusBeforeAction: true,
      items,
    })
  }

  return (
    <div
      className="code-editor content-edge-blur"
      data-language={file.language}
      data-language-ready={languageState === 'ready' ? 'true' : languageState}
      data-saving={saving || undefined}
      aria-busy={languageState === 'loading' || saving}
      onContextMenu={handleEditorContextMenu}
    >
      <div className="code-editor__mount" ref={parentRef} />
      {languageState === 'error' && (
        <p className="code-editor__notice" role="status">
          语法高亮加载失败，已使用纯文本显示。
        </p>
      )}
      {contextMenuNode}
    </div>
  )
}
