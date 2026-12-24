/**
 * GitHub Pull Request 详情主视图：运行在 renderer。
 * 呈现 PR 概览/Review 评论与发表、文件 Diff、CI Checks 实时状态与失败日志，
 * 并提供一键「拉取 PR 到新 Worktree」、「交给 Agent 审阅」与「交给 Agent 修复 CI」。
 */
import { Bot, CheckCircle2, GitBranchPlus, Sparkles, XCircle } from 'lucide-react'
import { useState } from 'react'
import type {
  GitHubPrChecksResult,
  GitHubPullRequestDetail,
  GitHubReviewEvent,
} from '../../../../shared/github.ts'
import styles from './GitHub.module.css'

/** PR 详情主视图属性。 */
export interface GitHubPrDetailViewProps {
  readonly detail: GitHubPullRequestDetail
  readonly checks: GitHubPrChecksResult | null
  readonly busy: boolean
  readonly onCheckoutWorktree: () => void
  readonly onDispatchReview: () => void
  readonly onDispatchFixCi: () => void
  readonly onSubmitReview: (event: GitHubReviewEvent, body: string) => Promise<boolean>
}

function PrFilesTab({ detail }: { readonly detail: GitHubPullRequestDetail }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {detail.files.map(file => (
        <div key={file.filename} className={styles.card}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
            <strong>{file.filename}</strong>
            <span>
              <span className={`${styles.badge ?? ''} ${styles.badgeSuccess ?? ''}`}>
                +{String(file.additions)}
              </span>{' '}
              <span className={`${styles.badge ?? ''} ${styles.badgeDanger ?? ''}`}>
                -{String(file.deletions)}
              </span>
            </span>
          </div>
          {file.patch && <pre className={styles.codeBlock}>{file.patch}</pre>}
        </div>
      ))}
    </div>
  )
}

function PrChecksTab({ checks }: { readonly checks: GitHubPrChecksResult | null }) {
  if (checks === null || checks.runs.length === 0) {
    return <p className={styles.emptyState}>当前提交暂无 CI Checks 记录。</p>
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {checks.runs.map(run => {
        const failed = run.conclusion === 'failure' || run.conclusion === 'timed_out'
        const ok = run.conclusion === 'success'
        let tone = styles.badgeWarning ?? ''
        if (ok) tone = styles.badgeSuccess ?? ''
        else if (failed) tone = styles.badgeDanger ?? ''
        return (
          <div key={run.id} className={styles.card}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <strong
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}
              >
                {ok && <CheckCircle2 size={14} aria-hidden="true" />}
                {failed && <XCircle size={14} aria-hidden="true" />}
                <span>{run.name}</span>
              </strong>
              <span className={`${styles.badge ?? ''} ${tone}`}>
                {run.conclusion ?? run.status}
              </span>
            </div>
            {run.failureLog && (
              <details open={failed}>
                <summary style={{ cursor: 'pointer', fontSize: 12 }}>查看失败日志摘要</summary>
                <pre className={styles.codeBlock} style={{ marginTop: 6 }}>
                  {run.failureLog}
                </pre>
              </details>
            )}
          </div>
        )
      })}
    </div>
  )
}

function PrReviewComposer({
  busy,
  onSubmitReview,
}: {
  readonly busy: boolean
  readonly onSubmitReview: (event: GitHubReviewEvent, body: string) => Promise<boolean>
}) {
  const [reviewEvent, setReviewEvent] = useState<GitHubReviewEvent>('COMMENT')
  const [reviewBody, setReviewBody] = useState('')

  return (
    <div className={styles.card}>
      <strong style={{ fontSize: 13 }}>发表 PR Review</strong>
      <textarea
        aria-label="Review 意见"
        className={styles.textarea}
        placeholder="填写审阅意见（Approve 时可留空）"
        value={reviewBody}
        onChange={event => setReviewBody(event.target.value)}
      />
      <div className={styles.actionBar}>
        <select
          aria-label="Review 结论"
          className={styles.selectInput}
          value={reviewEvent}
          onChange={event => setReviewEvent(event.target.value as GitHubReviewEvent)}
        >
          <option value="COMMENT">Comment（评论）</option>
          <option value="APPROVE">Approve（通过）</option>
          <option value="REQUEST_CHANGES">Request Changes（请求修改）</option>
        </select>
        <button
          type="button"
          className={`${styles.actionBtn ?? ''} ${styles.actionBtnPrimary ?? ''}`}
          disabled={busy || (reviewEvent !== 'APPROVE' && reviewBody.trim() === '')}
          onClick={() => {
            void onSubmitReview(reviewEvent, reviewBody.trim()).then(ok => {
              if (ok) setReviewBody('')
            })
          }}
        >
          提交 Review
        </button>
      </div>
    </div>
  )
}

/** 渲染单个 PR 的详情、文件 Diff、CI Checks 与工作流联动按钮。 */
export function GitHubPrDetailView({
  detail,
  checks,
  busy,
  onCheckoutWorktree,
  onDispatchReview,
  onDispatchFixCi,
  onSubmitReview,
}: GitHubPrDetailViewProps) {
  const [subTab, setSubTab] = useState<'overview' | 'files' | 'checks'>('overview')
  const { summary } = detail
  const hasFailedChecks = checks?.overall === 'failure'

  return (
    <>
      <header className={styles.detailHeader}>
        <h2 className={styles.detailTitle}>
          #{String(summary.number)} {summary.title}
        </h2>
        <div className={styles.rowMeta}>
          <span className={styles.badge}>{summary.state}</span>
          <span>@{summary.author}</span>
          <span>
            {summary.headRef} → {summary.baseRef}
          </span>
          <span>
            {String(detail.changedFiles)} 个文件 (+{String(detail.additions)} / -
            {String(detail.deletions)})
          </span>
        </div>
        <div className={styles.actionBar}>
          <button
            type="button"
            className={styles.actionBtn}
            disabled={busy}
            onClick={onCheckoutWorktree}
          >
            <GitBranchPlus size={14} aria-hidden="true" />
            拉取 PR 到新 Worktree
          </button>
          <button
            type="button"
            className={`${styles.actionBtn ?? ''} ${styles.actionBtnPrimary ?? ''}`}
            disabled={busy}
            onClick={onDispatchReview}
          >
            <Bot size={14} aria-hidden="true" />
            交给 Agent 审阅
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            disabled={busy}
            onClick={onDispatchFixCi}
          >
            <Sparkles size={14} aria-hidden="true" />
            {hasFailedChecks ? '交给 Agent 修复失败 CI' : '交给 Agent 排查 CI'}
          </button>
        </div>
        <div className={styles.subTabs} role="tablist" aria-label="PR 详情分页">
          {(
            [
              ['overview', '概览与 Review'],
              ['files', `文件 Diff (${String(detail.files.length)})`],
              ['checks', `CI Checks (${String(checks?.runs.length ?? 0)})`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={subTab === id}
              className={`${styles.tabBtn ?? ''}${subTab === id ? ` ${styles.tabBtnActive ?? ''}` : ''}`}
              onClick={() => setSubTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      {subTab === 'overview' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className={styles.card}>
            <pre className={styles.codeBlock}>{detail.body.trim() || '（无 PR 描述）'}</pre>
          </div>
          {detail.reviews.map(review => (
            <div key={review.id} className={styles.card}>
              <div className={styles.rowMeta}>
                <strong>@{review.author}</strong>
                <span className={styles.badge}>{review.state}</span>
              </div>
              {review.body && <p style={{ margin: 0, fontSize: 13 }}>{review.body}</p>}
            </div>
          ))}
          {detail.comments.map(comment => (
            <div key={comment.id} className={styles.card}>
              <div className={styles.rowMeta}>
                <strong>@{comment.author}</strong>
                {comment.path && <code>{comment.path}</code>}
              </div>
              <p style={{ margin: 0, fontSize: 13, whiteSpace: 'pre-wrap' }}>{comment.body}</p>
            </div>
          ))}
          <PrReviewComposer busy={busy} onSubmitReview={onSubmitReview} />
        </div>
      )}
      {subTab === 'files' && <PrFilesTab detail={detail} />}
      {subTab === 'checks' && <PrChecksTab checks={checks} />}
    </>
  )
}
