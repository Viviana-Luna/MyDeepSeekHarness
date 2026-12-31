/**
 * 代码编辑器主题与语义高亮配置：运行在 renderer。
 * 将 Lezer 语法标签映射为稳定的 `tok-*` CSS 类名，并基于全局 CSS 变量构造 CodeMirror 视图样式。
 * 本模块仅导出不可变扩展常量，不持有运行时资源。
 */
import { HighlightStyle, syntaxHighlighting, type TagStyle } from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { tags } from '@lezer/highlight'

const SEMANTIC_HIGHLIGHT_SPECS: readonly TagStyle[] = [
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    class: 'tok-comment',
  },
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.operatorKeyword,
    ],
    class: 'tok-keyword',
  },
  {
    tag: [
      tags.string,
      tags.docString,
      tags.character,
      tags.attributeValue,
      tags.regexp,
      tags.escape,
    ],
    class: 'tok-string',
  },
  {
    tag: [tags.number, tags.integer, tags.float, tags.bool, tags.null, tags.atom, tags.unit],
    class: 'tok-literal',
  },
  {
    tag: [tags.typeName, tags.className, tags.namespace],
    class: 'tok-type',
  },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    class: 'tok-function',
  },
  {
    tag: [tags.constant(tags.variableName), tags.macroName, tags.annotation, tags.modifier],
    class: 'tok-constant',
  },
  {
    tag: [tags.tagName, tags.attributeName],
    class: 'tok-tag',
  },
  {
    tag: [tags.operator, tags.punctuation, tags.separator, tags.bracket],
    class: 'tok-operator',
  },
  {
    tag: [tags.heading, tags.strong],
    class: 'tok-heading',
  },
  {
    tag: [tags.link, tags.url],
    class: 'tok-link',
  },
  {
    tag: tags.monospace,
    class: 'tok-code',
  },
  {
    tag: tags.invalid,
    class: 'tok-invalid',
  },
]

const ROOT_AND_SCROLLER_RULES = {
  '&': {
    height: '100%',
    backgroundColor: 'var(--editor-background)',
    color: 'var(--editor-text)',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'var(--editor-font-family)',
    fontSize: 'var(--code-editor-font-size)',
    fontVariantLigatures: 'var(--code-editor-font-ligatures)',
    lineHeight: 'var(--code-editor-line-height)',
  },
}

const CONTENT_AND_CURSOR_RULES = {
  '.cm-content': {
    minWidth: 'max-content',
    padding:
      'var(--content-edge-blur-height, 40px) 24px calc(var(--content-edge-blur-height, 40px) + 12px) 0',
    caretColor: 'var(--editor-cursor)',
  },
  '.cm-content.cm-lineWrapping': {
    minWidth: '0',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--editor-cursor)',
    borderLeftWidth: '2px',
    marginLeft: '-1px',
  },
  '.cm-line': {
    padding: '0 0 0 12px',
  },
}

const GUTTER_AND_SELECTION_RULES = {
  '.cm-gutters': {
    borderRight: 'none',
    backgroundColor: 'var(--editor-gutter-background)',
    color: 'var(--editor-line-number)',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    minWidth: '48px',
    padding: '0 8px 0 12px',
  },
  '.cm-foldGutter .cm-gutterElement': {
    padding: '0 4px',
    cursor: 'pointer',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--editor-active-line)',
  },
  '.cm-activeLineGutter': {
    borderLeft: '2px solid var(--editor-accent)',
    backgroundColor: 'var(--editor-active-line)',
    color: 'var(--editor-active-line-number)',
    fontWeight: '500',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection':
    {
      backgroundColor: 'var(--editor-selection)',
    },
  '.cm-matchingBracket': {
    outline: '1px solid var(--editor-bracket-border)',
    backgroundColor: 'var(--editor-bracket-background)',
  },
}

/** 供代码编辑器与 Diff 高亮共用的语义高亮样式表。 */
export const codeHighlightStyle = HighlightStyle.define([...SEMANTIC_HIGHLIGHT_SPECS])

const baseEditorTheme = EditorView.theme({
  ...ROOT_AND_SCROLLER_RULES,
  ...CONTENT_AND_CURSOR_RULES,
  ...GUTTER_AND_SELECTION_RULES,
})

/** 代码编辑器完整主题扩展，包含布局颜色、行号沟槽与语义高亮规则。 */
export const codeEditorTheme: readonly Extension[] = Object.freeze([
  baseEditorTheme,
  syntaxHighlighting(codeHighlightStyle),
])
