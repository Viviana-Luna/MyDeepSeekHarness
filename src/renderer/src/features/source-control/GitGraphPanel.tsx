import { GitBranch, RefreshCw } from 'lucide-react'
import { memo, useCallback, useMemo } from 'react'
import type { GitCommitDetail, GitSummary } from './source-control-types.ts'
import { IconButton } from '../../shared/ui/IconButton.tsx'
import {
  buildGitGraphRows,
  GIT_GRAPH_ROW_HEIGHT,
  GIT_GRAPH_ROW_HEIGHT_WITH_REFS,
  gitGraphLaneX,
  gitGraphWidth,
  parseGitReferences,
  type GitGraphRowLayout,
} from './git-graph-layout.ts'
import { GitCommitFileList } from './GitCommitFileList.tsx'
import './source-control.css'
import { useSourceControl } from './SourceControlProvider.tsx'

interface GitGraphPanelProps {
  summary: GitSummary | null
  commits: readonly GitGraphRowLayout['commit'][]
  loading: boolean
  error: string | null
  selectedCommit: GitCommitDetail | null
  selectedCommitFile: { commitHash: string; relativePath: string } | null
  onRefresh(): void
  onSelectCommit(commitHash: string): void
  onCloseCommit(): void
  onOpenCommitFile(commitHash: string, relativePath: string): void
}

function edgePath(fromX: number, fromY: number, toX: number, toY: number): string {
  if (fromX === toX) return `M ${String(fromX)} ${String(fromY)} V ${String(toY)}`
  const middleY = (fromY + toY) / 2
  return `M ${String(fromX)} ${String(fromY)} C ${String(fromX)} ${String(middleY)} ${String(toX)} ${String(middleY)} ${String(toX)} ${String(toY)}`
}

const GraphRail = memo(function GraphRail({
  row,
  width,
  height,
  isHead,
}: {
  row: GitGraphRowLayout
  width: number
  height: number
  isHead: boolean
}) {
  const nodeX = gitGraphLaneX(row.nodeLane)
  const middleY = height / 2
  const currentInputLaneKeys = new Set(row.currentInputLaneKeys)
  return (
    <svg
      aria-hidden="true"
      className="git-graph-rail"
      data-lane-count={Math.max(row.inputLanes.length, row.outputLanes.length, row.nodeLane + 1)}
      data-parent-count={row.commit.parents.length}
      height={height}
      viewBox={`0 0 ${String(width)} ${String(height)}`}
      width={width}
    >
      {row.inputLanes.map((lane, inputIndex) => {
        const inputX = gitGraphLaneX(inputIndex)
        if (currentInputLaneKeys.has(lane.key)) {
          return (
            <path
              className={`git-graph-edge git-graph-lane--${String(lane.colorIndex)}`}
              d={edgePath(inputX, 0, nodeX, middleY)}
              data-edge-kind="commit"
              key={`commit-${lane.key}`}
            />
          )
        }
        const outputIndex = row.outputLanes.findIndex(outputLane => outputLane.key === lane.key)
        if (outputIndex === -1) return null
        return (
          <path
            className={`git-graph-edge git-graph-lane--${String(lane.colorIndex)}`}
            d={edgePath(inputX, 0, gitGraphLaneX(outputIndex), height)}
            data-edge-kind="continuation"
            key={`continuation-${lane.key}`}
          />
        )
      })}
      {row.parentOutputLaneKeys.map((laneKey, parentIndex) => {
        const outputIndex = row.outputLanes.findIndex(lane => lane.key === laneKey)
        const lane = row.outputLanes[outputIndex]
        if (outputIndex === -1 || lane === undefined) return null
        return (
          <path
            className={`git-graph-edge git-graph-lane--${String(lane.colorIndex)}`}
            d={edgePath(nodeX, middleY, gitGraphLaneX(outputIndex), height)}
            data-edge-kind="parent"
            data-parent-index={parentIndex}
            key={`parent-${laneKey}`}
          />
        )
      })}
      {isHead && (
        <circle
          className={`git-graph-head git-graph-lane--${String(row.nodeColorIndex)}`}
          cx={nodeX}
          cy={middleY}
          r="7"
        />
      )}
      <circle
        className={`git-graph-node git-graph-lane--${String(row.nodeColorIndex)}`}
        cx={nodeX}
        cy={middleY}
        r={row.commit.parents.length > 1 ? '5' : '4'}
      />
      {row.commit.parents.length > 1 && (
        <circle
          className={`git-graph-merge-mark git-graph-lane--${String(row.nodeColorIndex)}`}
          cx={nodeX}
          cy={middleY}
          r="1.5"
        />
      )}
    </svg>
  )
})

const COMMIT_TIME_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
})

function formatCommitTime(time: number): string {
  if (!Number.isFinite(time) || time <= 0) return '时间未知'
  return COMMIT_TIME_FORMATTER.format(time)
}

function resolveCommitRowPresentation(commit: GitGraphRowLayout['commit']) {
  const references = parseGitReferences(commit.decorations)
  const compactReferences = references.filter(
    reference =>
      !(
        reference.kind === 'remote' &&
        reference.label === 'origin/HEAD' &&
        references.some(other => other.kind === 'remote' && other.label !== 'origin/HEAD')
      ),
  )
  const visibleReferences = compactReferences.slice(0, 3)
  const hiddenReferenceCount = compactReferences.length - visibleReferences.length
  const hasReferences = visibleReferences.length > 0
  const isHead = references.some(reference => reference.kind === 'head')
  const rowHeight = hasReferences ? GIT_GRAPH_ROW_HEIGHT_WITH_REFS : GIT_GRAPH_ROW_HEIGHT
  const description = [
    commit.subject || '未命名提交',
    commit.shortHash,
    commit.author || '未知作者',
    ...references.map(reference => reference.label),
  ].join('，')
  return {
    compactReferences,
    visibleReferences,
    hiddenReferenceCount,
    hasReferences,
    isHead,
    rowHeight,
    description,
  }
}

const GitCommitList = memo(function GitCommitList({
  commits,
  loading,
  selectedCommit,
  selectedCommitFile,
  onSelectCommit,
  onCloseCommit,
  onOpenCommitFile,
}: {
  readonly commits: readonly GitGraphRowLayout['commit'][]
  readonly loading: boolean
  readonly selectedCommit: GitCommitDetail | null
  readonly selectedCommitFile: { commitHash: string; relativePath: string } | null
  readonly onSelectCommit: (commitHash: string) => void
  readonly onCloseCommit: () => void
  readonly onOpenCommitFile: (commitHash: string, relativePath: string) => void
}) {
  const graphRows = useMemo(() => buildGitGraphRows(commits), [commits])
  const graphWidth = useMemo(() => gitGraphWidth(graphRows), [graphRows])
  if (commits.length === 0) {
    return <p className="contextual-panel-empty">没有可显示的提交记录。</p>
  }
  return (
    <ol className="git-graph git-graph--inspector">
      {graphRows.map(row => {
        const commit = row.commit
        const {
          compactReferences,
          visibleReferences,
          hiddenReferenceCount,
          hasReferences,
          isHead,
          rowHeight,
          description,
        } = resolveCommitRowPresentation(commit)
        const selected = selectedCommit?.hash === commit.hash
        return (
          <li
            className={selected ? 'is-selected' : undefined}
            data-has-refs={hasReferences || undefined}
            key={commit.hash}
          >
            <button
              aria-expanded={selected}
              aria-label={description}
              aria-pressed={selected}
              className={
                hasReferences ? 'git-commit-row git-commit-row--with-refs' : 'git-commit-row'
              }
              style={{ gridTemplateColumns: `${String(graphWidth)}px minmax(0, 1fr)` }}
              type="button"
              onClick={() => {
                if (selected) onCloseCommit()
                else onSelectCommit(commit.hash)
              }}
            >
              <GraphRail height={rowHeight} isHead={isHead} row={row} width={graphWidth} />
              <span className="git-commit-copy">
                {hasReferences && (
                  <span className="git-reference-list">
                    {visibleReferences.map(reference => (
                      <span
                        className={`git-reference git-reference--${reference.kind}`}
                        key={`${reference.kind}-${reference.label}`}
                        title={reference.fullName}
                      >
                        {reference.label}
                      </span>
                    ))}
                    {hiddenReferenceCount > 0 && (
                      <span
                        className="git-reference git-reference--more"
                        title={compactReferences
                          .slice(3)
                          .map(reference => reference.fullName)
                          .join('\n')}
                      >
                        +{hiddenReferenceCount}
                      </span>
                    )}
                  </span>
                )}
                <span className="git-commit-primary">
                  <strong>{commit.subject || '未命名提交'}</strong>
                </span>
                <span className="git-commit-meta">
                  <code>{commit.shortHash}</code>
                  <span>{commit.author || '未知作者'}</span>
                  <time
                    dateTime={commit.time > 0 ? new Date(commit.time).toISOString() : undefined}
                  >
                    {formatCommitTime(commit.time)}
                  </time>
                </span>
              </span>
            </button>
            {selected && selectedCommit !== null && (
              <div
                className="git-commit-files-shell"
                style={{
                  gridTemplateColumns: `${String(gitGraphLaneX(Math.max(0, row.outputLanes.length - 1)) + 10)}px minmax(0, 1fr)`,
                }}
              >
                <div aria-hidden="true" className="git-commit-files-rails">
                  {row.outputLanes.map((lane, laneIndex) => (
                    <span
                      className={`git-commit-files-rail git-graph-lane--${String(lane.colorIndex)}`}
                      key={lane.key}
                      style={{
                        insetInlineStart: `${String(gitGraphLaneX(laneIndex))}px`,
                      }}
                    />
                  ))}
                </div>
                <div className="git-commit-files-content">
                  <div className="git-commit-files-heading">
                    <span>变更文件</span>
                    <b>{selectedCommit.files.length}</b>
                  </div>
                  <GitCommitFileList
                    disabled={loading}
                    files={selectedCommit.files}
                    key={selectedCommit.hash}
                    selectedPath={
                      selectedCommitFile?.commitHash === commit.hash
                        ? selectedCommitFile.relativePath
                        : null
                    }
                    onOpenFile={file => {
                      onOpenCommitFile(commit.hash, file.relativePath)
                    }}
                  />
                </div>
              </div>
            )}
          </li>
        )
      })}
    </ol>
  )
})

/** 渲染分支概览卡片与可展开的提交轨道图。 */
export const GitGraphPanel = memo(function GitGraphPanel({
  summary,
  commits,
  loading,
  error,
  selectedCommit,
  selectedCommitFile,
  onRefresh,
  onSelectCommit,
  onCloseCommit,
  onOpenCommitFile,
}: GitGraphPanelProps) {
  return (
    <div className="contextual-inspector git-graph-panel">
      <header>
        <div>
          <h2>Git 图</h2>
        </div>
        <IconButton label="刷新 Git 图" disabled={loading} onClick={onRefresh}>
          <RefreshCw className={loading ? 'spin' : ''} size={15} />
        </IconButton>
      </header>
      {error !== null && (
        <p className="contextual-panel-error" role="alert">
          {error}
        </p>
      )}
      {summary?.available === false ? (
        <p className="contextual-panel-empty">{summary.message ?? '当前项目不是 Git 工作区。'}</p>
      ) : (
        <>
          <section className="git-branch-card">
            <div className="section-heading">
              <GitBranch size={14} />
              <strong>{summary?.branch ?? '未命名分支'}</strong>
            </div>
            <dl>
              <dt>远端</dt>
              <dd>{summary?.upstream ?? '未设置'}</dd>
              <dt>同步</dt>
              <dd>
                ↑ {summary?.ahead ?? 0} · ↓ {summary?.behind ?? 0}
              </dd>
              <dt>工作区</dt>
              <dd>{summary?.files.length ?? 0} 个变更文件</dd>
            </dl>
          </section>
          <section className="git-commit-section" aria-label="提交记录">
            <GitCommitList
              commits={commits}
              loading={loading}
              selectedCommit={selectedCommit}
              selectedCommitFile={selectedCommitFile}
              onSelectCommit={onSelectCommit}
              onCloseCommit={onCloseCommit}
              onOpenCommitFile={onOpenCommitFile}
            />
          </section>
        </>
      )}
    </div>
  )
})

/** 从当前工作区读取提交及选中状态，供左右栏各自装配。 */
export function GitHistoryGraph() {
  const source = useSourceControl()
  const { refresh, openCommit, closeCommit, openCommitFile, selectedDiff } = source
  const commitHash = selectedDiff?.mode === 'commit' ? selectedDiff.commitHash : undefined
  const commitPath = selectedDiff?.mode === 'commit' ? selectedDiff.relativePath : undefined
  const selectedCommitFile = useMemo(
    () => (commitHash && commitPath ? { commitHash, relativePath: commitPath } : null),
    [commitHash, commitPath],
  )
  const handleRefresh = useCallback(() => {
    void refresh()
  }, [refresh])
  const handleSelectCommit = useCallback(
    (hash: string) => {
      void openCommit(hash)
    },
    [openCommit],
  )
  const handleOpenCommitFile = useCallback(
    (hash: string, path: string) => {
      void openCommitFile(hash, path)
    },
    [openCommitFile],
  )
  return (
    <GitGraphPanel
      summary={source.gitSummary}
      commits={source.gitGraph}
      loading={source.loading}
      error={source.error}
      selectedCommit={source.selectedCommit}
      selectedCommitFile={selectedCommitFile}
      onRefresh={handleRefresh}
      onSelectCommit={handleSelectCommit}
      onCloseCommit={closeCommit}
      onOpenCommitFile={handleOpenCommitFile}
    />
  )
}
