/**
 * 执行计划全文预览视图：在右侧信息栏或紧凑主区渲染当前打开的 Markdown 计划正文。
 * 运行在 renderer；仅订阅工作区快照，不持有额外异步资源或定时器。
 */
import { ArrowLeft, FileText, X } from 'lucide-react'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { MessageMarkdown } from '../conversation/MessageMarkdown.tsx'
import { planSummary } from './plan-review.ts'
import styles from './PlanReview.module.css'

function EmptyPlanPlaceholder() {
  return (
    <section className="workspace-view workspace-empty" aria-label="计划全文">
      <FileText size={24} />
      <p>从待审卡片或会话记录打开计划。</p>
    </section>
  )
}

/** 展示当前选中会话的计划全文，紧凑模式下提供返回对话按钮。 */
export function PlanPreview({ compact = false }: { compact?: boolean }) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const preview = snapshot.planPreview

  if (preview === null || preview.sessionId !== snapshot.selectedSessionId) {
    return <EmptyPlanPlaceholder />
  }

  const { title } = planSummary(preview.text)
  const headerClass = compact
    ? `${styles.previewHeader} ${styles.previewHeaderCompact}`
    : styles.previewHeader

  return (
    <section className={styles.preview} aria-label="计划全文" data-plan-id={preview.id}>
      <header className={headerClass} data-plan-preview-header={compact ? 'true' : undefined}>
        <FileText size={16} aria-hidden="true" />
        <strong title={title}>{title}</strong>
        <button
          type="button"
          aria-label={compact ? '返回对话' : '关闭计划全文'}
          onClick={() => {
            store.closePlanPreview()
          }}
        >
          {compact ? (
            <>
              <ArrowLeft size={16} />
              返回对话
            </>
          ) : (
            <X size={16} />
          )}
        </button>
      </header>
      <div
        className={styles.document}
        tabIndex={0}
        aria-label="计划正文"
        key={`${preview.sessionId}:${preview.id}`}
      >
        <MessageMarkdown text={preview.text} />
      </div>
    </section>
  )
}
