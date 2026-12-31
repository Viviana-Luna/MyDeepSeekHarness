/**
 * 代码差异语法高亮引擎：运行在 renderer。
 * 按文件扩展名按需加载 CodeMirror 语言解析器，将并排差异两侧文本解析为行内样式区间；
 * 本模块仅使用内存中的短生命周期 EditorState，不持有持久化资源。
 */
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import { EditorState, type Extension } from '@codemirror/state'
import { highlightTree } from '@lezer/highlight'
import { languageFromPath } from '../../../../shared/file-language.ts'
import { loadCodeLanguage } from '../files/code-editor-language.ts'
import { codeHighlightStyle } from '../files/code-editor-theme.ts'
import type { DiffPair, DiffRow } from './diff-model.ts'

/** 单个差异行内某一段字符区间对应的语法高亮类名。 */
export type DiffToken = { from: number; to: number; className: string }

/** 单侧语法树解析的时间预算（毫秒），超时后降级使用已解析的部分语法树以避免阻塞帧渲染。 */
const PARSE_TIME_BUDGET_MS = 40

function collectSideRows(pairs: readonly DiffPair[], side: 'left' | 'right'): DiffRow[] {
  const rows: DiffRow[] = []
  for (const pair of pairs) {
    const row = pair[side]
    if (row !== null) rows.push(row)
  }
  return rows
}

function appendTokensForSpan(options: {
  readonly state: EditorState
  readonly rows: readonly DiffRow[]
  readonly tokenMap: Map<DiffRow, DiffToken[]>
  readonly from: number
  readonly to: number
  readonly className: string
}): void {
  const { state, rows, tokenMap, from, to, className } = options
  let line = state.doc.lineAt(from)
  while (line.from < to) {
    const row = rows[line.number - 1]
    if (row !== undefined && line.to > from) {
      tokenMap.get(row)?.push({
        from: Math.max(from, line.from) - line.from,
        to: Math.min(to, line.to) - line.from,
        className,
      })
    }
    if (line.number === state.doc.lines) break
    line = state.doc.line(line.number + 1)
  }
}

function highlightSideRows(
  rows: readonly DiffRow[],
  language: Extension,
  tokenMap: Map<DiffRow, DiffToken[]>,
): void {
  if (rows.length === 0) return
  const state = EditorState.create({
    doc: rows.map(row => row.text).join('\n'),
    extensions: [language],
  })
  const tree = ensureSyntaxTree(state, state.doc.length, PARSE_TIME_BUDGET_MS) ?? syntaxTree(state)
  for (const row of rows) tokenMap.set(row, [])
  highlightTree(tree, codeHighlightStyle, (from, to, className) => {
    appendTokensForSpan({ state, rows, tokenMap, from, to, className })
  })
}

/**
 * 异步加载目标路径对应的语言解析器，并为并排差异中的左右两侧代码行计算高亮区间映射。
 * 当调用方组件卸载或文档切换时，应忽略较早发起的 Promise 结果。
 */
export async function highlightDiff(
  pairs: readonly DiffPair[],
  path: string,
): Promise<Map<DiffRow, DiffToken[]>> {
  const language = await loadCodeLanguage(languageFromPath(path))
  const tokenMap = new Map<DiffRow, DiffToken[]>()
  highlightSideRows(collectSideRows(pairs, 'left'), language, tokenMap)
  highlightSideRows(collectSideRows(pairs, 'right'), language, tokenMap)
  return tokenMap
}
