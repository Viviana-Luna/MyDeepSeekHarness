/**
 * 代码编辑器主题、语言高亮与行尾/撤销栈一致性单元测试（运行在 Vitest Node 进程）：
 * 验证 CodeMirror 光标样式规则、动态语言解析与语法标记输出，
 * 以及 CRLF 行尾保真和外部重载重置撤销历史后的回退隔离。
 * 本测试文件仅构造纯内存编辑器状态，不持有外部资源。
 */
import { history, undo } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import { Compartment, EditorState, Transaction } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { highlightTree } from '@lezer/highlight'
import { describe, expect, it } from 'vitest'
import { serializeEditorDocument } from '../src/renderer/src/features/files/CodeEditor.tsx'
import {
  codeLanguageKey,
  loadCodeLanguage,
} from '../src/renderer/src/features/files/code-editor-language.ts'
import {
  codeEditorTheme,
  codeHighlightStyle,
} from '../src/renderer/src/features/files/code-editor-theme.ts'
import { detectLineSeparator } from '../src/renderer/src/features/project-workspace/workspace-project.ts'

describe('代码编辑器主题与语法高亮', () => {
  it('光标与拖放光标规则绑定主题变量并保持 2px 宽度居中偏移', () => {
    const state = EditorState.create({ extensions: [codeEditorTheme] })
    const stylesheet = state
      .facet(EditorView.styleModule)
      .map(mod => mod.getRules())
      .join('\n')
    const cursorDecl =
      stylesheet.match(/\.cm-cursor[^{}]*\.cm-dropCursor\s*\{([^}]*)\}/u)?.[1] ?? ''

    expect(cursorDecl).toMatch(/border-left-color:\s*var\(--editor-cursor\)/u)
    expect(cursorDecl).toMatch(/border-left-width:\s*2px/u)
    expect(cursorDecl).toMatch(/margin-left:\s*-1px/u)
  })

  it('按规范化语言标识按需加载解析器并产出标准高亮类名', async () => {
    expect(codeLanguageKey('TypeScriptReact')).toBe('typescriptreact')
    expect(await loadCodeLanguage('text')).toEqual([])

    const javaExtension = await loadCodeLanguage('java')
    const editorState = EditorState.create({
      doc: '// 中文注释\npublic final class Demo { private String value = "ready"; }',
      extensions: [javaExtension],
    })

    const collectedTokens = new Set<string>()
    highlightTree(syntaxTree(editorState), codeHighlightStyle, (_from, _to, classes) => {
      for (const tokenClass of classes.split(' ')) {
        collectedTokens.add(tokenClass)
      }
    })

    expect([...collectedTokens]).toEqual(
      expect.arrayContaining(['tok-comment', 'tok-keyword', 'tok-string', 'tok-type']),
    )
  })

  it('保持 CRLF 序列化一致并在外部覆盖重置历史后阻止撤销回旧草稿', () => {
    const initialCrlf = 'line1\r\nline2\r\n'
    expect(detectLineSeparator(initialCrlf)).toBe('\r\n')
    expect(detectLineSeparator('line1\nline2\n')).toBe('\n')

    const historyCompartment = new Compartment()
    let currentState = EditorState.create({
      doc: initialCrlf,
      extensions: [
        EditorState.lineSeparator.of(detectLineSeparator(initialCrlf)),
        historyCompartment.of(history()),
      ],
    })
    expect(serializeEditorDocument(currentState)).toBe(initialCrlf)

    currentState = currentState.update({ changes: { from: 0, to: 0, insert: 'X' } }).state
    expect(serializeEditorDocument(currentState)).toBe('Xline1\r\nline2\r\n')

    const appliedUndo = undo({
      state: currentState,
      dispatch: tr => {
        currentState = tr.state
      },
    })
    expect(appliedUndo).toBe(true)
    expect(serializeEditorDocument(currentState)).toBe(initialCrlf)

    currentState = currentState.update({ changes: { from: 0, to: 0, insert: 'dirty' } }).state
    currentState = currentState.update({
      changes: { from: 0, to: currentState.doc.length, insert: 'external\r\nupdated\r\n' },
      effects: historyCompartment.reconfigure(history()),
      annotations: Transaction.addToHistory.of(false),
    }).state
    expect(serializeEditorDocument(currentState)).toBe('external\r\nupdated\r\n')

    const undoAfterReset = undo({
      state: currentState,
      dispatch: tr => {
        currentState = tr.state
      },
    })
    expect(undoAfterReset).toBe(false)
    expect(serializeEditorDocument(currentState)).toBe('external\r\nupdated\r\n')
  })
})
