/**
 * 会话待处理交互分发与面板：按协议意图依次路由至计划审阅、数据库/SSH/自动化授权确认、
 * 通用单次权限审批卡片或结构化多题问答卡片。
 * 运行在 renderer；仅维护当前问答卡片的折叠态与审批提交态，不持有持久外部资源。
 */
import { LoaderCircle, MessageCircleQuestion, ShieldAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import type { DesktopPendingInteraction } from '../../platform/contracts.ts'
import {
  automationConsentOf,
  AutomationConsentPanel,
} from '../connections/AutomationConsentPanel.tsx'
import { databaseConsentOf, DatabaseConsentPanel } from '../connections/DatabaseConsentPanel.tsx'
import { sshConsentOf, SshConsentPanel } from '../connections/SshConsentPanel.tsx'
import { planReviewOf } from '../plan/plan-review.ts'
import { PlanReviewPanel } from '../plan/PlanReviewPanel.tsx'
import styles from './PendingInteractionPanel.module.css'
import { PendingQuestionCard } from './PendingQuestionCard.tsx'

function ApprovalCard({
  sessionId,
  interaction,
}: {
  readonly sessionId: string
  readonly interaction: Extract<DesktopPendingInteraction, { kind: 'approval' }>
}) {
  const store = useWorkspaceStore()
  const [submitting, setSubmitting] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const submitOutcome = async (outcome: 'allowed-once' | 'rejected') => {
    setSubmitting(true)
    setErrorMessage(null)
    try {
      const receipt = await store.respondPendingInteraction({
        kind: 'approval',
        sessionId,
        key: interaction.key,
        outcome,
      })
      if (!receipt.accepted && receipt.reason === 'bad-response') {
        setSubmitting(false)
        setErrorMessage('未能提交这项审批决定，请稍后重试。')
      }
    } catch (error) {
      setSubmitting(false)
      setErrorMessage(error instanceof Error ? error.message : '审批提交失败')
    }
  }

  return (
    <section
      className={`${styles.card} ${styles.approvalCard}`}
      aria-label="权限审批"
      data-approval-key={interaction.key}
    >
      <div className={styles.approvalStrip}>
        <ShieldAlert size={15} />
        等待权限审批
      </div>
      <div className={styles.approvalBody}>
        <h2>{interaction.reason ?? `工具 ${interaction.toolName} 请求提权执行`}</h2>
        <p>
          <span>工具</span>
          <code>{interaction.toolName}</code>
        </p>
        <p className={styles.approvalNotice}>仅对当前这一次操作作出决定；不会永久放宽会话权限。</p>
      </div>
      <footer className={styles.footer}>
        <div className={styles.feedback} role="status">
          {errorMessage}
        </div>
        <div className={styles.actions}>
          <button
            className={styles.rejectButton}
            disabled={submitting}
            type="button"
            onClick={() => {
              void submitOutcome('rejected')
            }}
          >
            拒绝
          </button>
          <button
            className={styles.primaryButton}
            disabled={submitting}
            type="button"
            onClick={() => {
              void submitOutcome('allowed-once')
            }}
          >
            {submitting && <LoaderCircle className="spin" size={14} />}
            允许一次
          </button>
        </div>
      </footer>
    </section>
  )
}

/** 根据当前待处理交互类型渲染对应的计划审阅、专项授权、提权审批或结构化问答面板。 */
export function PendingInteractionPanel({
  interaction,
}: {
  interaction: DesktopPendingInteraction
}) {
  const snapshot = useWorkspaceSnapshot()
  const [questionCollapsed, setQuestionCollapsed] = useState(false)
  useEffect(() => {
    setQuestionCollapsed(false)
  }, [interaction.key])
  const session = snapshot.sessions.find(item => item.sessionId === snapshot.selectedSessionId)
  if (session === undefined) return null

  const scopedKey = `${session.sessionId}:${interaction.key}`

  const planReview = planReviewOf(interaction)
  if (planReview !== null) {
    return (
      <PlanReviewPanel
        key={scopedKey}
        sessionId={session.sessionId}
        requestKey={interaction.key}
        review={planReview}
      />
    )
  }

  const databaseConsent = databaseConsentOf(interaction)
  if (databaseConsent !== null) {
    return (
      <DatabaseConsentPanel
        key={scopedKey}
        sessionId={session.sessionId}
        requestKey={interaction.key}
        consent={databaseConsent}
      />
    )
  }

  const sshConsent = sshConsentOf(interaction)
  if (sshConsent !== null) {
    return (
      <SshConsentPanel
        key={scopedKey}
        sessionId={session.sessionId}
        requestKey={interaction.key}
        consent={sshConsent}
      />
    )
  }

  const automationConsent = automationConsentOf(interaction)
  if (automationConsent !== null) {
    return (
      <AutomationConsentPanel
        key={scopedKey}
        sessionId={session.sessionId}
        requestKey={interaction.key}
        consent={automationConsent}
      />
    )
  }

  const isApproval = interaction.kind === 'approval'
  const isCollapsedQuestion = !isApproval && questionCollapsed
  return (
    <section
      className="composer-card pending-interaction-card"
      aria-label={isApproval ? '权限审批' : '问题回答'}
      data-collapsed={isCollapsedQuestion ? 'true' : undefined}
    >
      {!isCollapsedQuestion && (
        <div className={styles.kindLabel}>
          {isApproval ? <ShieldAlert size={14} /> : <MessageCircleQuestion size={14} />}
          {isApproval ? '智能体请求权限' : '智能体正在等待回答'}
        </div>
      )}
      {isApproval ? (
        <ApprovalCard interaction={interaction} sessionId={session.sessionId} />
      ) : (
        <PendingQuestionCard
          interaction={interaction}
          sessionId={session.sessionId}
          collapsed={questionCollapsed}
          onCollapsedChange={setQuestionCollapsed}
        />
      )}
    </section>
  )
}
