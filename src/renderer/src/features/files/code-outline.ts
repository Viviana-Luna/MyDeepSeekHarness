/**
 * 代码与 Markdown 结构大纲提取器：运行在 renderer。
 * 遍历 CodeMirror 当前语法树，抽取类、接口、类型、函数、方法及 Markdown 标题，供大纲面板与符号跳转使用。
 * 纯函数实现，不持有任何状态或外部资源。
 */
import { syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { OutlineItem, OutlineItemKind } from '../project-workspace/project-types.ts'

interface SyntaxAncestorNode {
  readonly name: string
  readonly parent: SyntaxAncestorNode | null
}

const MAX_OUTLINE_ITEMS = 500
const MAX_OUTLINE_DEPTH = 6
const MAX_LABEL_CHARS = 120

const SYNTAX_NODE_KIND_MAP: Readonly<Record<string, OutlineItemKind>> = Object.freeze({
  ClassDeclaration: 'class',
  ClassDefinition: 'class',
  InterfaceDeclaration: 'interface',
  TraitItem: 'interface',
  FunctionDeclaration: 'function',
  FunctionDefinition: 'function',
  FunctionItem: 'function',
  MethodDeclaration: 'method',
  MethodDefinition: 'method',
  MethodItem: 'method',
  TypeDeclaration: 'type',
  TypeAliasDeclaration: 'type',
  StructItem: 'type',
  EnumItem: 'type',
  ATXHeading1: 'heading',
  ATXHeading2: 'heading',
  ATXHeading3: 'heading',
  ATXHeading4: 'heading',
  ATXHeading5: 'heading',
  ATXHeading6: 'heading',
  SetextHeading1: 'heading',
  SetextHeading2: 'heading',
})

const CONTAINER_SCOPE_NODES: ReadonlySet<string> = new Set([
  'ClassDeclaration',
  'ClassDefinition',
  'InterfaceDeclaration',
  'StructItem',
  'TraitItem',
])

const SYMBOL_NAME_PATTERNS: readonly RegExp[] = [
  /\b(?:class|interface|enum|trait|struct|type)\s+([\p{L}_$][\p{L}\p{N}_$]*)/u,
  /\b(?:async\s+)?(?:function|def|fn)\s+([\p{L}_$][\p{L}\p{N}_$]*)/u,
  /\bfunc\s+(?:\([^)]*\)\s*)?([\p{L}_$][\p{L}\p{N}_$]*)/u,
  /([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:<[^>]*>\s*)?\(/u,
]

function resolveHeadingDepth(nodeName: string): number {
  const match = /Heading([1-6])$/u.exec(nodeName)
  if (match === null) return 0
  return Math.max(0, Number(match[1]) - 1)
}

function resolveContainerDepth(node: SyntaxAncestorNode): number {
  let depth = 0
  let cursor = node.parent
  while (cursor !== null) {
    if (CONTAINER_SCOPE_NODES.has(cursor.name)) depth += 1
    cursor = cursor.parent
  }
  return Math.min(depth, MAX_OUTLINE_DEPTH)
}

function extractHeadingLabel(snippet: string): string | null {
  const normalized = snippet
    .replace(/^\s*#{1,6}\s*/u, '')
    .replace(/\s*#*\s*$/u, '')
    .trim()
  return normalized === '' ? null : normalized.slice(0, MAX_LABEL_CHARS)
}

function extractDeclarationLabel(snippet: string): string | null {
  for (const pattern of SYMBOL_NAME_PATTERNS) {
    const matched = pattern.exec(snippet)?.[1]
    if (matched !== undefined) return matched.slice(0, MAX_LABEL_CHARS)
  }
  return null
}

/**
 * 从 CodeMirror 编辑器状态中提取最多 500 条结构大纲条目。
 * 返回顺序与语法树前序遍历顺序一致。
 */
export function outlineFromEditorState(state: EditorState): readonly OutlineItem[] {
  const collected: OutlineItem[] = []
  syntaxTree(state).iterate({
    enter(cursor) {
      if (collected.length >= MAX_OUTLINE_ITEMS) return false
      const kind = SYNTAX_NODE_KIND_MAP[cursor.name]
      if (kind === undefined) return
      const snippet = state.doc.sliceString(cursor.from, cursor.to)
      const label =
        kind === 'heading' ? extractHeadingLabel(snippet) : extractDeclarationLabel(snippet)
      if (label === null) return
      const depth =
        kind === 'heading' ? resolveHeadingDepth(cursor.name) : resolveContainerDepth(cursor.node)
      collected.push({
        id: `${cursor.name}:${String(cursor.from)}:${label}`,
        label,
        kind,
        line: state.doc.lineAt(cursor.from).number,
        depth,
      })
    },
  })
  return collected
}
