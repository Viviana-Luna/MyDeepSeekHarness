/**
 * 紧凑行内代码差异查看器：复用仓库既有 `diff-model`（行内字符级变化配对）与异步
 * `diff-highlight` 语法着色，在展开的工具卡片中呈现带行号与红绿对比的 Unified Diff。
 * 运行在 renderer；异步语法高亮在组件卸载时通过取消标记回收。
 */
import { FileCode2 } from 'lucide-react'
import { memo, useEffect, useMemo, useState } from 'react'
import type { DiffToken } from '../../source-control/diff-highlight.ts'
import {
  pairDiffRows,
  parseUnifiedDiff,
  type DiffPair,
  type DiffRow,
} from '../../source-control/diff-model.ts'
import type { ToolCardDiffItem } from './tool-view-model.ts'
import styles from './ToolCard.module.css'

function flattenUnifiedRows(pairs: readonly DiffPair[]): DiffRow[] {
  const rows: DiffRow[] = []
  let index = 0
  while (index < pairs.length) {
    const current = pairs[index]!
    if (current.info !== undefined) {
      rows.push(current.info)
      index += 1
      continue
    }
    if (current.left === current.right && current.left !== null) {
      rows.push(current.left)
      index += 1
      continue
    }
    const deletions: DiffRow[] = []
    const additions: DiffRow[] = []
    while (index < pairs.length) {
      const candidate = pairs[index]!
      if (candidate.info !== undefined || candidate.left === candidate.right) break
      if (candidate.left !== null) deletions.push(candidate.left)
      if (candidate.right !== null) additions.push(candidate.right)
      index += 1
    }
    rows.push(...deletions, ...additions)
  }
  return rows
}

const MAX_HIGHLIGHT_LINE_LENGTH = 2_000
const MAX_HIGHLIGHT_LINE_TOKENS = 400
const MAX_HIGHLIGHT_TOTAL_CHARS = 40_000

function HighlightedDiffLine({
  row,
  tokens,
}: {
  readonly row: DiffRow
  readonly tokens: readonly DiffToken[]
}) {
  if (
    row.text === '' ||
    row.text.length > MAX_HIGHLIGHT_LINE_LENGTH ||
    tokens.length > MAX_HIGHLIGHT_LINE_TOKENS
  ) {
    return <code className={styles.diffCode}>{row.text || ' '}</code>
  }
  const bounds = [
    ...new Set([
      0,
      row.text.length,
      ...tokens.flatMap(token => [token.from, token.to]),
      ...(row.changed ?? []),
    ]),
  ].toSorted((left, right) => left - right)
  let tokenCursor = 0
  return (
    <code className={styles.diffCode}>
      {bounds.slice(0, -1).map((from, index) => {
        const to = bounds[index + 1]!
        while (tokenCursor < tokens.length && tokens[tokenCursor]!.to <= from) {
          tokenCursor += 1
        }
        const candidate = tokens[tokenCursor]
        const token =
          candidate !== undefined && candidate.from <= from && candidate.to >= to
            ? candidate
            : undefined
        const isChanged =
          row.changed !== undefined && from >= row.changed[0] && to <= row.changed[1]
        const className = [token?.className, isChanged ? styles.diffInlineChange : '']
          .filter(Boolean)
          .join(' ')
        return (
          <span key={from} className={className || undefined}>
            {row.text.slice(from, to)}
          </span>
        )
      })}
    </code>
  )
}

function diffRowSign(kind: DiffRow['kind']): string {
  if (kind === 'addition') return '+'
  if (kind === 'deletion') return '−'
  return ' '
}

const SingleToolDiff = memo(function SingleToolDiff({
  diff,
  onOpenFile,
}: {
  readonly diff: ToolCardDiffItem
  readonly onOpenFile?: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
}) {
  const pairs = useMemo(() => pairDiffRows(parseUnifiedDiff(diff.patch)), [diff.patch])
  const rows = useMemo(() => flattenUnifiedRows(pairs), [pairs])
  const [highlight, setHighlight] = useState<{
    readonly pairs: readonly DiffPair[]
    readonly tokens: Map<DiffRow, DiffToken[]>
  } | null>(null)

  useEffect(() => {
    let cancelled = false
    if (pairs.length > 0 && pairs.length <= 240 && diff.patch.length <= MAX_HIGHLIGHT_TOTAL_CHARS) {
      void import('../../source-control/diff-highlight.ts')
        .then(module => module.highlightDiff(pairs, diff.path))
        .then(tokens => {
          if (!cancelled) setHighlight({ pairs, tokens })
        })
        .catch(() => undefined)
    }
    return () => {
      cancelled = true
    }
  }, [diff.patch.length, diff.path, pairs])

  const tokenMap = highlight?.pairs === pairs ? highlight.tokens : undefined
  const firstChangedRow = rows.find(row => row.kind === 'addition' || row.kind === 'deletion')
  const firstChangedLine = firstChangedRow?.newLine ?? firstChangedRow?.oldLine ?? undefined

  return (
    <section className={styles.diffCard} aria-label={`文件变更：${diff.displayPath}`}>
      <header className={styles.diffHeader}>
        <FileCode2 size={13} className={styles.diffHeaderIcon} aria-hidden="true" />
        {diff.relativePath !== undefined && onOpenFile !== undefined ? (
          <button
            type="button"
            className={styles.diffPathButton}
            title={diff.path}
            onClick={() => {
              if (firstChangedLine === undefined) void onOpenFile(diff.relativePath!)
              else void onOpenFile(diff.relativePath!, firstChangedLine)
            }}
          >
            {diff.displayPath}
          </button>
        ) : (
          <span className={styles.diffPathText} title={diff.path}>
            {diff.displayPath}
          </span>
        )}
        <span className={styles.diffStats}>
          {diff.isNewFile && <span className={styles.diffTagMuted}>新文件</span>}
          {diff.additions > 0 && (
            <span className={styles.diffStatAdd}>+{String(diff.additions)}</span>
          )}
          {diff.deletions > 0 && (
            <span className={styles.diffStatDel}>−{String(diff.deletions)}</span>
          )}
        </span>
      </header>
      {rows.length > 0 ? (
        <div className={styles.diffScroll} data-tool-scroll-viewport="true">
          <div className={styles.diffLines} role="presentation">
            {rows.map((row, index) => {
              if (row.kind === 'hunk' || row.kind === 'meta') {
                return (
                  <div key={`info-${String(index)}`} className={styles.diffHunkRow}>
                    {row.text}
                  </div>
                )
              }
              return (
                <div
                  key={`line-${String(index)}`}
                  className={styles.diffLine}
                  data-diff-kind={row.kind}
                >
                  <span className={styles.diffLineNum} aria-hidden="true">
                    {row.oldLine ?? ''}
                  </span>
                  <span className={styles.diffLineNum} aria-hidden="true">
                    {row.newLine ?? ''}
                  </span>
                  <span className={styles.diffSign} aria-hidden="true">
                    {diffRowSign(row.kind)}
                  </span>
                  <HighlightedDiffLine row={row} tokens={tokenMap?.get(row) ?? []} />
                </div>
              )
            })}
          </div>
        </div>
      ) : (
        <p className={styles.diffEmpty}>无文本行差异。</p>
      )}
      {diff.truncated && <div className={styles.diffTruncated}>变更较长，已展示前段核心差异。</div>}
    </section>
  )
})

/** 渲染单次工具调用携带的全部文件差异卡片列表。 */
export function ToolDiffView({
  diffs,
  onOpenFile,
}: {
  readonly diffs: readonly ToolCardDiffItem[]
  readonly onOpenFile?: ((relativePath: string, line?: number) => void | Promise<void>) | undefined
}) {
  if (diffs.length === 0) return null
  return (
    <div className={styles.diffList}>
      {diffs.map((diff, index) => (
        <SingleToolDiff key={`${diff.path}:${String(index)}`} diff={diff} onOpenFile={onOpenFile} />
      ))}
    </div>
  )
}
