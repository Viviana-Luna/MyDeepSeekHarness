/**
 * 计划待审决策卡片：在输入区承载 `plan-review` 审阅摘要、自动联动计划全文预览，
 * 并将「同意执行」或「要求修改」安全提交至会话待处理交互通道。
 * 运行在 renderer；仅维护提交态与错误提示，取消审阅后将焦点归还 `#composer`。
 */
import { Check, FileText, LoaderCircle } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { planSummary, type PlanReviewDescriptor } from './plan-review.ts'
import styles from './PlanReview.module.css'

function resolveRejectionMessage(reason: string | undefined): string {
  if (reason === 'bad-response') return '未能提交审阅决定，请重试。'
  return '这份计划已不再等待审阅。'
}

/** 渲染待审计划卡片，支持查看全文、要求修改（取消审阅）与同意执行（退出 Plan）。 */
export function PlanReviewPanel({
  sessionId,
  requestKey,
  review,
}: {
  sessionId: string
  requestKey: string
  review: PlanReviewDescriptor
}) {
  const store = useWorkspaceStore()
  const [submitting, setSubmitting] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const { title, summary } = planSummary(review.text)

  useEffect(() => {
    store.openPlanPreview(sessionId, review.documentId, review.text, requestKey)
  }, [store, sessionId, requestKey, review.documentId, review.text])

  const submitDecision = async (approved: boolean) => {
    if (submitting) return
    setSubmitting(true)
    setErrorMessage(null)

    const payload = approved
      ? ({
          kind: 'question',
          sessionId,
          key: requestKey,
          answers: [{ id: review.id, selected: [review.approve] }],
        } as const)
      : ({
          kind: 'question-cancel',
          sessionId,
          key: requestKey,
        } as const)

    try {
      const receipt = await store.respondPendingInteraction(payload)
      if (!receipt.accepted) {
        setSubmitting(false)
        setErrorMessage(resolveRejectionMessage(receipt.reason))
        return
      }
      // 取消审阅保持核心等待输入语义，只有明确批准才退出 Plan 模式。
      if (!approved && store.selectedSession()?.sessionId === sessionId) {
        store.closePlanPreview(sessionId, review.documentId)
        requestAnimationFrame(() => {
          if (store.selectedSession()?.sessionId === sessionId) {
            document.querySelector<HTMLTextAreaElement>('#composer')?.focus()
          }
        })
      }
    } catch (error) {
      setSubmitting(false)
      setErrorMessage(error instanceof Error ? error.message : '审阅提交失败，请重试。')
    }
  }

  return (
    <section
      className={`composer-card pending-interaction-card ${styles.review}`}
      aria-label="计划待审"
      data-plan-review-key={requestKey}
      aria-busy={submitting}
    >
      <header className={styles.reviewHeader}>
        <span>
          <FileText size={15} aria-hidden="true" />
          计划待审
        </span>
        <button
          type="button"
          onClick={() => {
            store.openPlanPreview(sessionId, review.documentId, review.text)
          }}
        >
          查看全文
        </button>
      </header>
      <div className={styles.summary}>
        <h2 title={title}>{title}</h2>
        {summary !== '' && <p>{summary}</p>}
      </div>
      <footer className={styles.footer}>
        <span role="status">{errorMessage ?? '审阅后选择执行，或继续提出修改意见。'}</span>
        <div>
          <button
            type="button"
            disabled={submitting}
            onClick={() => {
              void submitDecision(false)
            }}
          >
            要求修改
          </button>
          <button
            className={styles.approve}
            type="button"
            disabled={submitting}
            onClick={() => {
              void submitDecision(true)
            }}
          >
            {submitting ? <LoaderCircle className="spin" size={14} /> : <Check size={14} />}
            同意执行
          </button>
        </div>
      </footer>
    </section>
  )
}
