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
import {
  SettingsButton,
  SettingsSelect,
  SettingsTabs,
  SettingsTextarea,
} from '../settings/SettingsPrimitives.tsx'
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

const REVIEW_EVENT_OPTIONS = [
  { value: 'COMMENT', label: 'Comment（评论）' },
  { value: 'APPROVE', label: 'Approve（通过）' },
  { value: 'REQUEST_CHANGES', label: 'Request Changes（请求修改）' },
] as const

function parseReviewEvent(value: string): GitHubReviewEvent {
  if (value === 'APPROVE' || value === 'REQUEST_CHANGES') return value
  return 'COMMENT'
}

function PrFilesTab({ detail }: { readonly detail: GitHubPullRequestDetail }) {
  return (
    <div className={styles.cardStack}>
      {detail.files.map(file => (
        <div key={file.filename} className={styles.card}>
          <div className={styles.cardHeader}>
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
    <div className={styles.cardStack}>
      {checks.runs.map(run => {
        const failed = run.conclusion === 'failure' || run.conclusion === 'timed_out'
        const ok = run.conclusion === 'success'
        let tone = styles.badgeWarning ?? ''
        if (ok) tone = styles.badgeSuccess ?? ''
        else if (failed) tone = styles.badgeDanger ?? ''
        return (
          <div key={run.id} className={styles.card}>
            <div className={styles.cardHeader}>
              <strong className={styles.checkTitle}>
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
      <strong className={styles.checkTitle}>发表 PR Review</strong>
      <SettingsTextarea
        aria-label="Review 意见"
        placeholder="填写审阅意见（Approve 时可留空）"
        value={reviewBody}
        disabled={busy}
        onValueChange={setReviewBody}
      />
      <div className={styles.actionBar}>
        <SettingsSelect
          className={styles.reviewSelect}
          label="Review 结论"
          value={reviewEvent}
          disabled={busy}
          options={REVIEW_EVENT_OPTIONS}
          onChange={value => setReviewEvent(parseReviewEvent(value))}
        />
        <SettingsButton
          variant="primary"
          disabled={busy || (reviewEvent !== 'APPROVE' && reviewBody.trim() === '')}
          onClick={() => {
            void onSubmitReview(reviewEvent, reviewBody.trim()).then(ok => {
              if (ok) setReviewBody('')
            })
          }}
        >
          提交 Review
        </SettingsButton>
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
  const subTabOptions = [
    { value: 'overview', label: '概览与 Review' },
    { value: 'files', label: `文件 Diff (${String(detail.files.length)})` },
    { value: 'checks', label: `CI Checks (${String(checks?.runs.length ?? 0)})` },
  ] as const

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
          <SettingsButton
            variant="subtle"
            icon={<GitBranchPlus size={14} aria-hidden="true" />}
            disabled={busy}
            onClick={onCheckoutWorktree}
          >
            拉取 PR 到新 Worktree
          </SettingsButton>
          <SettingsButton
            variant="primary"
            icon={<Bot size={14} aria-hidden="true" />}
            disabled={busy}
            onClick={onDispatchReview}
          >
            交给 Agent 审阅
          </SettingsButton>
          <SettingsButton
            variant="subtle"
            icon={<Sparkles size={14} aria-hidden="true" />}
            disabled={busy}
            onClick={onDispatchFixCi}
          >
            {hasFailedChecks ? '交给 Agent 修复失败 CI' : '交给 Agent 排查 CI'}
          </SettingsButton>
        </div>
        <SettingsTabs
          aria-label="PR 详情分页"
          options={subTabOptions}
          value={subTab}
          onValueChange={setSubTab}
        />
      </header>

      {subTab === 'overview' && (
        <div className={styles.cardStack}>
          <div className={styles.card}>
            <pre className={styles.codeBlock}>{detail.body.trim() || '（无 PR 描述）'}</pre>
          </div>
          {detail.reviews.map(review => (
            <div key={review.id} className={styles.card}>
              <div className={styles.rowMeta}>
                <strong>@{review.author}</strong>
                <span className={styles.badge}>{review.state}</span>
              </div>
              {review.body && <p className={styles.commentText}>{review.body}</p>}
            </div>
          ))}
          {detail.comments.map(comment => (
            <div key={comment.id} className={styles.card}>
              <div className={styles.rowMeta}>
                <strong>@{comment.author}</strong>
                {comment.path && <code>{comment.path}</code>}
              </div>
              <p className={styles.commentText}>{comment.body}</p>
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
