/**
 * 提问面板折叠态单行停靠条：供 ACP 结构化提问卡与宿主原生问答卡共用。
 * 收起后将完整表单缩为紧凑单行，释放上方对话阅读空间，同时保留草稿状态、展开入口与取消按钮。
 * 运行在 renderer；纯无状态展示组件，不持有副作用或订阅。
 */
import { ChevronUp, MessageCircleQuestion, X } from 'lucide-react'
import styles from './PendingInteractionPanel.module.css'

/** 渲染提问面板收起后的单行紧凑停靠条，点击主区域可展开并保留已填草稿。 */
export function CollapsedQuestionBar({
  kindLabel,
  questionText,
  hasDraft,
  submitting,
  onExpand,
  onCancel,
}: {
  readonly kindLabel: string
  readonly questionText: string
  readonly hasDraft: boolean
  readonly submitting: boolean
  readonly onExpand: () => void
  readonly onCancel: () => void
}) {
  return (
    <div className={styles.collapsedBar}>
      <button
        type="button"
        className={styles.collapsedTrigger}
        aria-expanded={false}
        aria-label="展开问题面板"
        title={`展开问题面板：${questionText}`}
        disabled={submitting}
        onClick={onExpand}
      >
        <MessageCircleQuestion size={14} className={styles.collapsedIcon} aria-hidden="true" />
        <span className={styles.collapsedKind}>{kindLabel}</span>
        <strong className={styles.collapsedQuestion}>{questionText}</strong>
        {hasDraft && <span className={styles.collapsedDraftBadge}>已填草稿</span>}
        <span className={styles.collapsedExpandHint} aria-hidden="true">
          <span>展开</span>
          <ChevronUp size={15} />
        </span>
      </button>
      <button
        aria-label="关闭问题"
        title="关闭并取消此问题"
        className={styles.iconButton}
        disabled={submitting}
        type="button"
        onClick={onCancel}
      >
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  )
}
