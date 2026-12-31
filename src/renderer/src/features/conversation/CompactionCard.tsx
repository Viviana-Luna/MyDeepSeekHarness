/**
 * 上下文压缩状态气泡：为 `/compact` 与自动上下文压缩提供 Codex / GPT 风格的独立时间线分隔气泡，
 * 包含进行中双侧光线汇聚与流光进度特效、完成落定反馈与可展开摘要抽屉。
 * 运行在 renderer；仅维护摘要展开态，无外部副作用。
 */
import { AlertCircle, ChevronRight, Minimize2, Sparkles } from 'lucide-react'
import { memo, useState } from 'react'
import styles from './CompactionCard.module.css'

/** 上下文压缩卡片属性。 */
export interface CompactionCardProps {
  readonly commandId?: string | undefined
  readonly status: 'running' | 'success' | 'error'
  readonly summary: string
  readonly details: string | null
}

function resolveCompactionTitle(status: CompactionCardProps['status']): string {
  if (status === 'running') return '正在压缩上下文'
  if (status === 'error') return '上下文压缩失败'
  return '上下文已压缩'
}

function CompactionEmblem({ status }: { readonly status: CompactionCardProps['status'] }) {
  if (status === 'running') {
    return (
      <span className={styles.condenseGlyph} aria-hidden="true">
        <span className={`${styles.condenseBar} ${styles.condenseBarTop}`} />
        <span className={`${styles.condenseBar} ${styles.condenseBarMid}`} />
        <span className={`${styles.condenseBar} ${styles.condenseBarBottom}`} />
      </span>
    )
  }
  if (status === 'error') return <AlertCircle size={14} aria-hidden="true" />
  return <Minimize2 size={14} aria-hidden="true" />
}

/** 渲染独立居中的 Codex / GPT 风格上下文压缩时间线气泡与可展开摘要抽屉。 */
export const CompactionCard = memo(function CompactionCard({
  commandId,
  status,
  summary,
  details,
}: CompactionCardProps) {
  const [open, setOpen] = useState(false)
  const expandable = details !== null
  const firstLine = summary.split(/\r?\n/u)[0] ?? summary

  return (
    <div
      className={styles.timelineDivider}
      data-compaction-state={status}
      data-compaction-expanded={open ? 'true' : undefined}
    >
      <span className={`${styles.dividerRule} ${styles.dividerRuleLeft}`} aria-hidden="true" />
      <div
        className={styles.card}
        data-compaction-card="true"
        data-command-id={commandId}
        data-command-name="compact"
        data-state={status}
        data-error={status === 'error' || undefined}
        data-expanded={open ? 'true' : undefined}
        role={status === 'running' ? 'status' : undefined}
        aria-busy={status === 'running' ? 'true' : undefined}
      >
        <button
          type="button"
          className={styles.header}
          aria-expanded={expandable ? open : undefined}
          aria-disabled={!expandable}
          title={summary}
          onClick={() => {
            if (expandable) setOpen(value => !value)
          }}
        >
          <span className={styles.emblem} aria-hidden="true">
            <CompactionEmblem status={status} />
          </span>
          <span className={styles.copy}>
            <span className={styles.titleRow}>
              <span className={styles.title}>{resolveCompactionTitle(status)}</span>
              {status === 'success' && (
                <Sparkles size={12} className={styles.settledSparkle} aria-hidden="true" />
              )}
            </span>
            <span className={styles.summary}>{firstLine}</span>
          </span>
          {status === 'running' && (
            <span className={styles.statusPill} aria-hidden="true">
              <span className={styles.statusDot} />
              压缩中
            </span>
          )}
          {expandable && (
            <span className={styles.toggleHint}>
              <span>{open ? '收起摘要' : '查看摘要'}</span>
              <ChevronRight
                size={14}
                className={open ? `${styles.chevron} ${styles.chevronOpen}` : styles.chevron}
                aria-hidden="true"
              />
            </span>
          )}
        </button>
        {status === 'running' && (
          <div className={styles.progressTrack} aria-hidden="true">
            <div className={styles.progressBar} />
          </div>
        )}
        {open && details !== null && (
          <div className={styles.detailsWrap}>
            <pre className={styles.details} data-tool-scroll-viewport="true">
              {details}
            </pre>
          </div>
        )}
      </div>
      <span className={`${styles.dividerRule} ${styles.dividerRuleRight}`} aria-hidden="true" />
    </div>
  )
})
