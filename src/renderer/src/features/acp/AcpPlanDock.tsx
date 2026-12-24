/**
 * ACP 输入区上方执行计划停靠条：默认折叠为单行玻璃胶囊展示当前进行中步骤与完成进度，
 * 点击向上展开限高可滚动的完整步骤列表，复用 `.todo-card` 壳层标志与输入区高度让位机制。
 * 运行在 renderer；仅持有单轮展开态，无后台订阅或持久副作用。
 */
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Circle,
  CircleSlash,
  ListChecks,
  LoaderCircle,
} from 'lucide-react'
import { memo, useId, useMemo, useState } from 'react'
import {
  acpPlanStatusLabel,
  countAcpPlanProgress,
  normalizeAcpPlanStatus,
  summarizeAcpPlanDockLine,
  toTodoRowStatus,
  type AcpPlanItem,
  type AcpPlanProgressSummary,
  type AcpPlanStatusKind,
} from './acp-plan-utils.ts'

function DockLeadingIcon({
  running,
  progress,
}: {
  readonly running: boolean
  readonly progress: AcpPlanProgressSummary
}) {
  const isInFlight = running && (progress.active > 0 || progress.pending > 0)
  if (isInFlight) {
    return (
      <LoaderCircle
        size={14}
        className="acp-plan-dock__lead acp-plan-dock__lead--active spin"
        aria-hidden="true"
      />
    )
  }
  if (progress.failed > 0) {
    return (
      <AlertCircle
        size={14}
        className="acp-plan-dock__lead acp-plan-dock__lead--failed"
        aria-hidden="true"
      />
    )
  }
  if (progress.total > 0 && progress.done === progress.total) {
    return (
      <CheckCircle2
        size={14}
        className="acp-plan-dock__lead acp-plan-dock__lead--done"
        aria-hidden="true"
      />
    )
  }
  return <ListChecks size={14} className="acp-plan-dock__lead" aria-hidden="true" />
}

function StepRowIcon({
  kind,
  running,
}: {
  readonly kind: AcpPlanStatusKind
  readonly running: boolean
}) {
  if (kind === 'done') return <CheckCircle2 size={14} aria-hidden="true" />
  if (kind === 'active') {
    return <LoaderCircle size={14} className={running ? 'spin' : undefined} aria-hidden="true" />
  }
  if (kind === 'failed') return <AlertCircle size={14} aria-hidden="true" />
  if (kind === 'skipped') return <CircleSlash size={13} aria-hidden="true" />
  return <Circle size={13} aria-hidden="true" />
}

/** 渲染固定停靠在 ACP 输入区正上方的单行/可展开执行计划条。 */
export const AcpPlanDock = memo(function AcpPlanDock({
  plan,
  running,
}: {
  readonly plan: AcpPlanItem
  readonly running: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  const progress = useMemo(() => countAcpPlanProgress(plan.entries), [plan.entries])
  if (plan.entries.length === 0) return null

  const title = plan.title?.trim() || '执行计划'
  const summaryText = summarizeAcpPlanDockLine(plan, progress)
  const ratioText = `${String(progress.done)} / ${String(progress.total)}`

  return (
    <section
      className="todo-card acp-plan-dock"
      aria-label={title}
      data-acp-plan-dock="true"
      data-plan-running={running ? 'true' : undefined}
    >
      <div className="todo-card__body">
        <button
          type="button"
          className="todo-card__toggle acp-plan-dock__toggle"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => {
            setExpanded(current => !current)
          }}
        >
          <DockLeadingIcon running={running} progress={progress} />
          <strong>{title}</strong>
          <span className="acp-plan-dock__summary" title={summaryText}>
            {summaryText}
          </span>
          <small className="acp-plan-dock__badge" aria-label={`已完成 ${ratioText}`}>
            {ratioText}
          </small>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        {expanded && (
          <ul id={listId} className="todo-card__list" aria-label="执行计划步骤" tabIndex={0}>
            {plan.entries.map((entry, index) => {
              const kind = normalizeAcpPlanStatus(entry.status)
              const label = acpPlanStatusLabel(entry.status)
              return (
                <li key={`${entry.content}:${String(index)}`} data-status={toTodoRowStatus(kind)}>
                  <StepRowIcon kind={kind} running={running} />
                  <span className="visually-hidden">{label}：</span>
                  <span className="todo-card__content" title={entry.content}>
                    {entry.content}
                  </span>
                  <small className="acp-plan-dock__status" aria-hidden="true">
                    {label}
                  </small>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </section>
  )
})
