/**
 * Git 差异主查看器：运行在 renderer。
 * 渲染工作区、暂存区、历史提交与分支评审的并排或行内代码差异，按需异步加载语法高亮，
 * 正文复用工作台统一的上下渐隐壳层，卸载或切换文档时自动忽略过期异步高亮结果。
 */
import { Columns2, GitCompareArrows, Rows3 } from 'lucide-react'
import { memo, useEffect, useMemo, useState } from 'react'
import type { IslandPresentationProps } from '../../plugins/registry.ts'
import type { DiffToken } from './diff-highlight.ts'
import { pairDiffRows, parseUnifiedDiff, type DiffPair, type DiffRow } from './diff-model.ts'
import { useSourceControl } from './SourceControlProvider.tsx'
import type { GitCommitDetail, GitDiff, GitSummary } from './source-control-types.ts'
import './source-control.css'

type DiffLayout = 'split' | 'inline'

const SIGN_PRESENTATION: Partial<
  Record<DiffRow['kind'], { readonly glyph: string; readonly label: string }>
> = {
  addition: { glyph: '+', label: '新增' },
  deletion: { glyph: '−', label: '删除' },
}

function NoNewlineMarker({ visible }: { readonly visible: boolean | undefined }) {
  if (!visible) return null
  return (
    <span className="diff-no-newline" title="文件末尾无换行" aria-label="文件末尾无换行">
      ↵
    </span>
  )
}

function collectLineBounds(
  textLength: number,
  tokens: readonly DiffToken[],
  changed: readonly [number, number] | undefined,
): number[] {
  const unique = new Set<number>([0, textLength])
  for (const token of tokens) {
    unique.add(token.from)
    unique.add(token.to)
  }
  if (changed !== undefined) {
    unique.add(changed[0])
    unique.add(changed[1])
  }
  return [...unique].toSorted((a, b) => a - b)
}

const DiffCode = memo(function DiffCode({
  row,
  tokens = [],
}: {
  readonly row: DiffRow
  readonly tokens?: readonly DiffToken[] | undefined
}) {
  if (row.text === '') {
    return (
      <code>
        {' '}
        <NoNewlineMarker visible={row.noNewline} />
      </code>
    )
  }
  if (tokens.length === 0 && row.changed === undefined) {
    return (
      <code>
        {row.text}
        <NoNewlineMarker visible={row.noNewline} />
      </code>
    )
  }
  const bounds = collectLineBounds(row.text.length, tokens, row.changed)
  // highlightTree 按起始偏移升序输出 token，单调游标线性扫描可将每行高亮开销保持在 O(N)。
  let tokenCursor = 0
  return (
    <code>
      {bounds.slice(0, -1).map((from, index) => {
        const to = bounds[index + 1]!
        while (tokenCursor < tokens.length && tokens[tokenCursor]!.to <= from) tokenCursor += 1
        const candidate = tokens[tokenCursor]
        const matchedToken =
          candidate !== undefined && candidate.from <= from && candidate.to >= to
            ? candidate
            : undefined
        const isChanged =
          row.changed !== undefined && from >= row.changed[0] && to <= row.changed[1]
        const className = [matchedToken?.className, isChanged ? 'diff-text-change' : '']
          .filter(Boolean)
          .join(' ')
        return (
          <span className={className} key={from}>
            {row.text.slice(from, to)}
          </span>
        )
      })}
      <NoNewlineMarker visible={row.noNewline} />
    </code>
  )
})

function DiffSign({ row }: { readonly row: DiffRow | null }) {
  const presentation = row === null ? undefined : SIGN_PRESENTATION[row.kind]
  return (
    <span className="diff-sign" aria-label={presentation?.label}>
      {presentation?.glyph ?? ''}
    </span>
  )
}

function resolveDiffSources(
  diff: GitDiff | null,
  commit: GitCommitDetail | null,
  isNewFile: boolean,
  isDeletedFile: boolean,
): [string, string] {
  let oldSource = '暂存区'
  let newSource = '工作区'
  if (diff?.mode === 'review') {
    oldSource = diff.sources?.[0] ?? '比较起点'
    newSource = diff.sources?.[1] ?? '比较终点'
  } else if (diff?.mode === 'commit') {
    oldSource = commit?.parents[0]?.slice(0, 7) ?? '空文件'
    newSource = commit?.shortHash ?? diff.commitHash?.slice(0, 7) ?? '当前提交'
  } else if (diff?.mode === 'staged') {
    oldSource = 'HEAD'
    newSource = '暂存区'
  }
  if (isNewFile) oldSource = '空文件'
  if (isDeletedFile) newSource = '文件已删除'
  return [oldSource, newSource]
}

function resolveUnchangedText(isNewFile: boolean, isDeletedFile: boolean): string {
  if (isNewFile) return '新文件为空。'
  if (isDeletedFile) return '已删除空文件。'
  return '文件内容未变化。'
}

function DiffPairRow({
  pair,
  index,
  layout,
  tokens,
}: {
  readonly pair: DiffPair
  readonly index: number
  readonly layout: DiffLayout
  readonly tokens: ReadonlyMap<DiffRow, DiffToken[]> | undefined
}) {
  if (pair.info !== undefined) {
    return (
      <div className={`diff-row diff-row--${pair.info.kind} diff-row--wide`}>{pair.info.text}</div>
    )
  }
  if (layout === 'inline') {
    const rows = pair.left === pair.right ? [pair.left] : [pair.left, pair.right]
    return (
      <>
        {rows.map((row, side) => {
          if (row === null) return null
          return (
            <div
              className={`diff-row diff-row--${row.kind}`}
              key={`${String(index)}-${String(side)}`}
            >
              <span>{row.oldLine ?? ''}</span>
              <span>{row.newLine ?? ''}</span>
              <DiffSign row={row} />
              <DiffCode row={row} tokens={tokens?.get(row)} />
            </div>
          )
        })}
      </>
    )
  }
  const sides = [pair.left, pair.right] as const
  return (
    <div className="diff-pair">
      {sides.map((row, side) => {
        const sideClass =
          row === null ? 'diff-side diff-side--empty' : `diff-side diff-row--${row.kind}`
        const lineNumber = side === 0 ? row?.oldLine : row?.newLine
        return (
          <div className={sideClass} key={side}>
            <span>{lineNumber ?? ''}</span>
            <DiffSign row={row} />
            {row === null ? <code /> : <DiffCode row={row} tokens={tokens?.get(row)} />}
          </div>
        )
      })}
    </div>
  )
}

function SourceControlOverview({ summary }: { readonly summary: GitSummary | null }) {
  return (
    <section className="workspace-view scm-overview" aria-label="源代码管理">
      <div className="scm-overview__hero">
        <GitCompareArrows size={26} />
        <h2>{summary?.branch ?? 'Git 工作区'}</h2>
        <p>从变更列表选择工作区或暂存区文件，查看未提交的差异。</p>
        <dl>
          <div>
            <dt>变更文件</dt>
            <dd>{summary?.files.length ?? 0}</dd>
          </div>
          <div>
            <dt>已跟踪文件新增</dt>
            <dd className="positive">+{summary?.additions ?? 0}</dd>
          </div>
          <div>
            <dt>已跟踪文件删除</dt>
            <dd className="negative">−{summary?.deletions ?? 0}</dd>
          </div>
          <div>
            <dt>同步</dt>
            <dd>
              ↑ {summary?.ahead ?? 0} · ↓ {summary?.behind ?? 0}
            </dd>
          </div>
        </dl>
      </div>
    </section>
  )
}

function DiffToolbar({
  layout,
  sources,
  onLayoutChange,
}: {
  readonly layout: DiffLayout
  readonly sources: readonly [string, string]
  readonly onLayoutChange: (layout: DiffLayout) => void
}) {
  return (
    <footer className="view-statusbar diff-toolbar" aria-label="差异视图操作" data-layout={layout}>
      <div className="diff-sources" role="group" aria-label="比较来源">
        <span title={`旧版 · ${sources[0]}`}>旧版 · {sources[0]}</span>
        <span title={`新版 · ${sources[1]}`}>新版 · {sources[1]}</span>
      </div>
      <div className="diff-layout-toggle" role="group" aria-label="Diff 布局">
        <button
          aria-pressed={layout === 'split'}
          className="view-tool-button"
          type="button"
          title="并排 Diff"
          onClick={() => onLayoutChange('split')}
        >
          <Columns2 size={14} aria-hidden="true" />
          并排
        </button>
        <button
          aria-pressed={layout === 'inline'}
          className="view-tool-button"
          type="button"
          title="行内 Diff"
          onClick={() => onLayoutChange('inline')}
        >
          <Rows3 size={14} aria-hidden="true" />
          行内
        </button>
      </div>
    </footer>
  )
}

function useDiffHighlightTokens(
  pairs: readonly DiffPair[],
  path: string,
): Map<DiffRow, DiffToken[]> | undefined {
  const [highlight, setHighlight] = useState<{
    readonly pairs: readonly DiffPair[]
    readonly path: string
    readonly tokens: Map<DiffRow, DiffToken[]>
  } | null>(null)

  useEffect(() => {
    if (pairs.length === 0) return
    let cancelled = false
    void import('./diff-highlight.ts')
      .then(module => module.highlightDiff(pairs, path))
      .then(tokens => {
        if (!cancelled) setHighlight({ pairs, path, tokens })
      })
      .catch(() => {
        // 语言语法解析器加载失败时静默退回纯文本与字符级增删高亮。
      })
    return () => {
      cancelled = true
    }
  }, [pairs, path])

  if (highlight !== null && highlight.pairs === pairs && highlight.path === path) {
    return highlight.tokens
  }
  return undefined
}

/** 渲染 Git 工作区概览或单文件并排／行内差异视图与底部操作栏。 */
export function SourceControlView({
  document,
}: Partial<IslandPresentationProps> & { document?: GitDiff } = {}) {
  const workspace = useSourceControl()
  const [layout, setLayout] = useState<DiffLayout>('split')
  const summary = workspace.gitSummary
  const diff = document ?? workspace.selectedDiff
  const commit =
    document !== undefined && workspace.selectedCommit?.hash !== document.commitHash
      ? null
      : workspace.selectedCommit
  const patch = diff?.patch ?? ''
  const path = diff?.relativePath ?? ''

  const pairs = useMemo(
    // 必须先按原始分块完成行配对再滤除 hunk 标题，避免跨分块的增删行被错误拼对。
    () => pairDiffRows(parseUnifiedDiff(patch)).filter(pair => pair.info?.kind !== 'hunk'),
    [patch],
  )
  const tokens = useDiffHighlightTokens(pairs, path)

  if (summary?.available === false) {
    return (
      <section className="workspace-view viewer-state">
        <GitCompareArrows size={24} />
        <strong>当前项目不是 Git 工作区</strong>
        <span>{summary.message}</span>
      </section>
    )
  }
  if (diff === null && commit === null) {
    return <SourceControlOverview summary={summary} />
  }
  if (diff !== null && diff.presentation !== 'text') {
    return (
      <section className="workspace-view viewer-state" aria-label="Git Diff">
        <GitCompareArrows size={24} />
        <strong>{diff.message ?? '这个文件没有可显示的文本 Diff'}</strong>
        <span>{diff.relativePath}</span>
      </section>
    )
  }

  const isCommitFileSelected =
    diff?.mode === 'commit' && (document !== undefined || diff.commitHash === commit?.hash)
  const hasCode = pairs.some(pair => pair.info === undefined)
  const isNewFile = pairs.some(pair => pair.info?.text === '新文件')
  const isDeletedFile = pairs.some(pair => pair.info?.text === '文件已删除')
  const sources = resolveDiffSources(diff, commit, isNewFile, isDeletedFile)
  const showCommitPrompt = commit !== null && !isCommitFileSelected

  return (
    <section className="workspace-view diff-viewer" aria-label="Git Diff">
      {path !== '' && (
        <header className="diff-path-bar" aria-label="差异文件路径" title={path}>
          <GitCompareArrows size={14} aria-hidden="true" />
          <span>{path}</span>
        </header>
      )}
      <div className="diff-content-shell content-edge-blur">
        <div className="diff-content">
          {showCommitPrompt && (
            <div className="viewer-state commit-file-prompt">
              <GitCompareArrows size={24} />
              <strong>从右侧提交列表选择一个文件</strong>
              <span>查看这个文件在当前提交中的变更。</span>
            </div>
          )}
          {!showCommitPrompt && pairs.length === 0 && (
            <div className="viewer-state">
              <strong>这个文件没有可显示的文本差异</strong>
            </div>
          )}
          {!showCommitPrompt && pairs.length > 0 && (
            <div className={layout === 'inline' ? 'diff-inline' : 'diff-split'}>
              {pairs.map((pair, index) => (
                <DiffPairRow
                  key={index}
                  pair={pair}
                  index={index}
                  layout={layout}
                  tokens={tokens}
                />
              ))}
              {!hasCode && (
                <p className="diff-content-unchanged">
                  {resolveUnchangedText(isNewFile, isDeletedFile)}
                </p>
              )}
            </div>
          )}
          {diff?.truncated === true && (
            <footer className="diff-warning">
              Diff 超过桌面查看器上限，当前只显示前 6000 行。
            </footer>
          )}
        </div>
      </div>
      {hasCode && <DiffToolbar layout={layout} sources={sources} onLayoutChange={setLayout} />}
    </section>
  )
}
