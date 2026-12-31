/**
 * GitHub Issue 详情主视图：运行在 renderer。
 * 展示 Issue 正文、标签、评论记录、发表新评论表单，以及一键「交给 Agent 处理 Issue」。
 */
import { Bot } from 'lucide-react'
import { useState } from 'react'
import type { GitHubIssueDetail } from '../../../../shared/github.ts'
import { SettingsButton, SettingsTextarea } from '../settings/SettingsPrimitives.tsx'
import styles from './GitHub.module.css'

/** Issue 详情视图属性。 */
export interface GitHubIssueDetailViewProps {
  readonly detail: GitHubIssueDetail
  readonly busy: boolean
  readonly onDispatchIssue: () => void
  readonly onSubmitComment: (body: string) => Promise<boolean>
}

/** 渲染单个 Issue 详情、评论区与交给 Agent 处理按钮。 */
export function GitHubIssueDetailView({
  detail,
  busy,
  onDispatchIssue,
  onSubmitComment,
}: GitHubIssueDetailViewProps) {
  const [commentBody, setCommentBody] = useState('')
  const { summary } = detail

  return (
    <>
      <header className={styles.detailHeader}>
        <h2 className={styles.detailTitle}>
          #{String(summary.number)} {summary.title}
        </h2>
        <div className={styles.rowMeta}>
          <span className={styles.badge}>{summary.state}</span>
          <span>@{summary.author}</span>
          {summary.labels.map(label => (
            <span key={label} className={styles.badge}>
              {label}
            </span>
          ))}
        </div>
        <div className={styles.actionBar}>
          <SettingsButton
            variant="primary"
            icon={<Bot size={14} aria-hidden="true" />}
            disabled={busy}
            onClick={onDispatchIssue}
          >
            交给 Agent 处理 Issue
          </SettingsButton>
        </div>
      </header>

      <div className={styles.card}>
        <pre className={styles.codeBlock}>{detail.body.trim() || '（无 Issue 正文）'}</pre>
      </div>

      {detail.comments.map(comment => (
        <div key={comment.id} className={styles.card}>
          <div className={styles.rowMeta}>
            <strong>@{comment.author}</strong>
          </div>
          <p className={styles.commentText}>{comment.body}</p>
        </div>
      ))}

      <div className={styles.card}>
        <strong className={styles.checkTitle}>发表评论</strong>
        <SettingsTextarea
          aria-label="Issue 评论内容"
          placeholder="输入评论内容…"
          value={commentBody}
          disabled={busy}
          onValueChange={setCommentBody}
        />
        <div className={styles.actionBar}>
          <SettingsButton
            variant="primary"
            disabled={busy || commentBody.trim() === ''}
            onClick={() => {
              void onSubmitComment(commentBody.trim()).then(ok => {
                if (ok) setCommentBody('')
              })
            }}
          >
            发送评论
          </SettingsButton>
        </div>
      </div>
    </>
  )
}
