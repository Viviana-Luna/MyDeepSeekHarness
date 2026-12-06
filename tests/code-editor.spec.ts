import { history, undo } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import { Compartment, EditorState, Transaction } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { highlightTree } from '@lezer/highlight'
import { describe, expect, it } from 'vitest'

import {
  codeLanguageKey,
  loadCodeLanguage,
} from '../src/renderer/src/features/files/code-editor-language.ts'
import {
  codeEditorTheme,
  codeHighlightStyle,
} from '../src/renderer/src/features/files/code-editor-theme.ts'
import { serializeEditorDocument } from '../src/renderer/src/features/files/CodeEditor.tsx'
import { detectLineSeparator } from '../src/renderer/src/features/project-workspace/workspace-project.ts'

describe('代码编辑器主题', () => {
  it('自绘光标和拖放光标使用主题颜色并适当加粗', () => {
    const state = EditorState.create({ extensions: [codeEditorTheme] })
    const rules = state
      .facet(EditorView.styleModule)
      .map(module => module.getRules())
      .join('\n')
    const cursorRule = rules.match(/\.cm-cursor[^{}]*\.cm-dropCursor\s*\{([^}]*)\}/u)?.[1] ?? ''
    expect(cursorRule).toMatch(/border-left-color:\s*var\(--editor-cursor\)/u)
    expect(cursorRule).toMatch(/border-left-width:\s*2px/u)
    expect(cursorRule).toMatch(/margin-left:\s*-1px/u)
  })
})

describe('代码查看器语法高亮', () => {
  it('按项目服务语言标识动态加载解析器，并输出稳定的语义样式', async () => {
    expect(codeLanguageKey('TypeScriptReact')).toBe('typescriptreact')
    expect(await loadCodeLanguage('text')).toEqual([])

    const support = await loadCodeLanguage('java')
    const state = EditorState.create({
      doc: '// 中文注释\npublic final class Demo { private String value = "ready"; }',
      extensions: [support],
    })
    const classes = new Set<string>()
    highlightTree(syntaxTree(state), codeHighlightStyle, (_from, _to, value) => {
      for (const name of value.split(' ')) classes.add(name)
    })

    expect([...classes]).toEqual(
      expect.arrayContaining(['tok-comment', 'tok-keyword', 'tok-string', 'tok-type']),
    )
  })

  it('按文件原始换行符保真维护 CRLF，并在外部同步重置撤销栈后避免撤销还原废草稿', () => {
    const crlfSource = 'line1\r\nline2\r\n'
    expect(detectLineSeparator(crlfSource)).toBe('\r\n')
    expect(detectLineSeparator('line1\nline2\n')).toBe('\n')

    const historySlot = new Compartment()
    let state = EditorState.create({
      doc: crlfSource,
      extensions: [
        EditorState.lineSeparator.of(detectLineSeparator(crlfSource)),
        historySlot.of(history()),
      ],
    })
    expect(serializeEditorDocument(state)).toBe(crlfSource)

    // 模拟用户输入后撤回，文档必须严格回到原始 CRLF 字符串。
    state = state.update({ changes: { from: 0, to: 0, insert: 'X' } }).state
    expect(serializeEditorDocument(state)).toBe('Xline1\r\nline2\r\n')
    const undone = undo({
      state,
      dispatch: tr => {
        state = tr.state
      },
    })
    expect(undone).toBe(true)
    expect(serializeEditorDocument(state)).toBe(crlfSource)

    // 模拟外部重载替换内容并重置历史，撤销不能把旧内容撤回来。
    state = state.update({ changes: { from: 0, to: 0, insert: 'dirty' } }).state
    state = state.update({
      changes: { from: 0, to: state.doc.length, insert: 'external\r\nupdated\r\n' },
      effects: historySlot.reconfigure(history()),
      annotations: Transaction.addToHistory.of(false),
    }).state
    expect(serializeEditorDocument(state)).toBe('external\r\nupdated\r\n')
    const undoAfterSync = undo({
      state,
      dispatch: tr => {
        state = tr.state
      },
    })
    expect(undoAfterSync).toBe(false)
    expect(serializeEditorDocument(state)).toBe('external\r\nupdated\r\n')
  })
})
