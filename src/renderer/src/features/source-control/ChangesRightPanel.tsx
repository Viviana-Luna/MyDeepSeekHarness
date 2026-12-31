/**
 * 右侧 Git 审阅检查面板：运行在 renderer。
 * 在「未提交的改动 / 上轮改动 / 分支对比」三种审阅范围间切换，并复用上下可调分栏挂载提交图；
 * 请求代次在范围变化或卸载时自增，确保过期审阅结果不会覆盖最新列表。
 */
import { GitBranch } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { GitBranches, GitReview, GitReviewRequest } from '../../../../shared/git-review.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { WorkspaceStore } from '../../models/workspace/store.ts'
import { ChangesLeftPanel } from './ChangesLeftPanel.tsx'
import { useSourceControl } from './SourceControlProvider.tsx'
import { SourceControlSections } from './SourceControlSections.tsx'

type ReviewScopeMode = 'working' | 'turn' | 'branch'

function useBranchList(options: {
  readonly mode: ReviewScopeMode
  readonly gitRevision: number
  readonly projectId: string | null
  readonly store: WorkspaceStore
  readonly onError: (message: string) => void
}) {
  const { mode, gitRevision, projectId, store, onError } = options
  const [branches, setBranches] = useState<GitBranches | null>(null)
  const [baseRef, setBaseRef] = useState('')

  useEffect(() => {
    setBranches(null)
    setBaseRef('')
  }, [projectId])

  useEffect(() => {
    if (mode !== 'branch') return
    let cancelled = false
    void store
      .callProject('gitBranches')
      .then(raw => {
        if (cancelled) return
        const parsed = raw as GitBranches
        if (parsed.kind !== 'git-branches' || !Array.isArray(parsed.branches)) {
          throw new Error('Git 分支数据无效')
        }
        setBranches(parsed)
        setBaseRef(current => (parsed.branches.includes(current) ? current : parsed.defaultBase))
      })
      .catch(caught => {
        if (!cancelled) onError(caught instanceof Error ? caught.message : '无法读取分支')
      })
    return () => {
      cancelled = true
    }
  }, [gitRevision, mode, onError, projectId, store])

  return { branches, baseRef, setBaseRef }
}

function useGitReviewData(options: {
  readonly mode: ReviewScopeMode
  readonly baseRef: string
  readonly sessionId: string | null
  readonly running: boolean | undefined
  readonly gitRevision: number
  readonly projectId: string | null
  readonly store: WorkspaceStore
  readonly onError: (message: string) => void
}) {
  const { mode, baseRef, sessionId, running, gitRevision, projectId, store, onError } = options
  const [review, setReview] = useState<GitReview | null>(null)
  const [loading, setLoading] = useState(false)
  const requestGenerationRef = useRef(0)

  useEffect(() => {
    setReview(null)
  }, [projectId])

  useEffect(() => {
    const generation = ++requestGenerationRef.current
    onError('')
    const cannotLoad =
      mode === 'working' || (mode === 'branch' && baseRef === '') || (mode === 'turn' && !sessionId)
    if (cannotLoad) {
      setReview(null)
      setLoading(false)
      return
    }
    setLoading(true)
    const payload =
      mode === 'branch' ? { comparison: mode, baseRef } : { comparison: mode, sessionId }
    void store
      .callProject('gitReview', payload)
      .then(raw => {
        if (generation !== requestGenerationRef.current) return
        const parsed = raw as GitReview
        if (parsed.kind !== 'git-review' || !Array.isArray(parsed.files)) {
          throw new Error('Git 审阅数据无效')
        }
        setReview(parsed)
      })
      .catch(caught => {
        if (generation === requestGenerationRef.current) {
          onError(caught instanceof Error ? caught.message : '无法读取比较范围')
        }
      })
      .finally(() => {
        if (generation === requestGenerationRef.current) setLoading(false)
      })
    return () => {
      requestGenerationRef.current += 1
    }
  }, [baseRef, gitRevision, mode, onError, projectId, running, sessionId, store])

  return { review, loading }
}

function GitReviewFilesBody({
  mode,
  baseRef,
  sessionId,
  review,
  loading,
  error,
  onOpenFile,
}: {
  readonly mode: 'turn' | 'branch'
  readonly baseRef: string
  readonly sessionId: string | null
  readonly review: GitReview | null
  readonly loading: boolean
  readonly error: string
  readonly onOpenFile: (request: GitReviewRequest) => void
}) {
  const modeLabel = mode === 'turn' ? '上轮改动' : '分支差异'
  return (
    <div className="git-review-files">
      {loading && <p role="status">正在比较…</p>}
      {error !== '' && <p role="alert">{error}</p>}
      {mode === 'turn' && !sessionId && <p>选择一个会话以查看上轮改动。</p>}
      {review !== null && (
        <>
          <p className="git-review-caption">
            {review.title}
            {review.available ? ` · ${String(review.files.length)} 个文件` : ''}
          </p>
          {!review.available && <p>{review.message}</p>}
          {review.available && review.files.length === 0 && <p>此范围内没有文件改动。</p>}
          {review.available &&
            review.files.map(file => (
              <button
                key={file.relativePath}
                type="button"
                className="git-review-file"
                title={file.relativePath}
                aria-label={`查看 ${file.relativePath} 的${modeLabel}`}
                onClick={() => {
                  const scopePayload =
                    mode === 'branch' ? { baseRef } : { sessionId: sessionId ?? '' }
                  onOpenFile({
                    comparison: mode,
                    ...scopePayload,
                    reviewId: review.reviewId,
                    relativePath: file.relativePath,
                  })
                }}
              >
                <span>{file.relativePath}</span>
                <small>{file.status}</small>
                <span className="diff-count">
                  {file.binary ? (
                    '二进制'
                  ) : (
                    <>
                      <b>+{file.additions}</b>
                      <em>−{file.deletions}</em>
                    </>
                  )}
                </span>
              </button>
            ))}
        </>
      )}
    </div>
  )
}

/** 渲染右侧浮岛 Git 审阅面板，支持按工作区、上轮改动或分支基准比较并联动提交历史图。 */
export function ChangesRightPanel() {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const source = useSourceControl()
  const projectId = snapshot.selectedProjectId
  const sessionId = snapshot.selectedSessionId
  const running = snapshot.sessions.find(session => session.sessionId === sessionId)?.running

  const [mode, setMode] = useState<ReviewScopeMode>('working')
  const [error, setError] = useState('')

  useEffect(() => {
    setError('')
    setMode('working')
  }, [projectId])

  const { branches, baseRef, setBaseRef } = useBranchList({
    mode,
    gitRevision: source.gitRevision,
    projectId,
    store,
    onError: setError,
  })
  const { review, loading } = useGitReviewData({
    mode,
    baseRef,
    sessionId,
    running,
    gitRevision: source.gitRevision,
    projectId,
    store,
    onError: setError,
  })

  const handleModeChange = (nextMode: ReviewScopeMode) => {
    setMode(nextMode)
    if (
      nextMode === 'working' &&
      !source.loading &&
      source.gitMutation === null &&
      store.selectedProject()?.projectAccessId !== undefined
    ) {
      void source.refresh()
    }
  }

  return (
    <section className="git-review-panel" aria-label="Git 审阅">
      <div className="git-review-toolbar">
        <GitBranch size={14} />
        <select
          aria-label="Git 比较范围"
          value={mode}
          onChange={event => handleModeChange(event.target.value as ReviewScopeMode)}
        >
          <option value="working">未提交的改动</option>
          <option value="turn">上轮改动</option>
          <option value="branch">分支对比</option>
        </select>
      </div>
      {mode === 'branch' && (
        <label className="git-review-base">
          比较基准
          <select
            aria-label="比较基准分支"
            value={baseRef}
            onChange={event => setBaseRef(event.target.value)}
          >
            {!branches?.branches.length && <option value="">暂无可比较分支</option>}
            {branches?.branches.map(branchName => (
              <option key={branchName} value={branchName}>
                {branchName}
              </option>
            ))}
          </select>
          <small>从共同祖先到当前分支 HEAD，包含已提交改动。</small>
        </label>
      )}
      <SourceControlSections>
        {mode === 'working' ? (
          <ChangesLeftPanel showCommitForm={false} />
        ) : (
          <GitReviewFilesBody
            mode={mode}
            baseRef={baseRef}
            sessionId={sessionId}
            review={review}
            loading={loading}
            error={error}
            onOpenFile={request => {
              void source.openReviewFile(request)
            }}
          />
        )}
      </SourceControlSections>
    </section>
  )
}
