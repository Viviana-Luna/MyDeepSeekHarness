/**
 * 双向统一的子代理运行态卡片组件：同时挂载于原生对话与 ACP 会话主区。
 * 展示目标引擎/模型、运行状态、实时耗时、结果摘要，支持展开查看完整过程与一键手动中止。
 */
import { Bot, ChevronRight, Cpu, ExternalLink, LoaderCircle, Square } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { OrchestratedSubagentRun } from '../../../../shared/multi-agent.ts'
import { orchestratedRunToUnified } from '../subagent-watch/subagent-extractor.ts'
import { useOptionalSubagentWatch } from '../subagent-watch/SubagentWatchProvider.tsx'
import { useOptionalOrchestration } from './OrchestrationProvider.tsx'
import styles from './SubagentRunCards.module.css'

function formatElapsed(startedAt: number, endedAt: number | undefined, now: number): string {
  const seconds = Math.max(0, Math.floor(((endedAt ?? now) - startedAt) / 1000))
  if (seconds < 60) return `${String(seconds)}s`
  const mins = Math.floor(seconds / 60)
  const rem = seconds % 60
  return `${String(mins)}m ${String(rem)}s`
}

function statusMeta(status: OrchestratedSubagentRun['status']): {
  readonly label: string
  readonly className: string
} {
  if (status === 'running') return { label: '运行中', className: styles.pillRunning ?? '' }
  if (status === 'completed') return { label: '已完成', className: styles.pillDone ?? '' }
  if (status === 'timeout') return { label: '已超时', className: styles.pillAborted ?? '' }
  if (status === 'aborted') return { label: '已中止', className: styles.pillAborted ?? '' }
  return { label: '出错', className: styles.pillError ?? '' }
}

function SingleSubagentCard({
  run,
  now,
  onCancel,
  onInspect,
}: {
  readonly run: OrchestratedSubagentRun
  readonly now: number
  readonly onCancel: (runId: string) => void
  readonly onInspect?: ((run: OrchestratedSubagentRun) => void) | undefined
}) {
  const [expanded, setExpanded] = useState(false)
  const badge = statusMeta(run.status)
  const directionLabel = run.direction === 'native-to-acp' ? 'ACP 子代理' : '原生子代理'
  const summaryText =
    run.resultSummary ?? run.diagnostic ?? run.transcript.at(-1)?.title ?? '正在执行委派任务…'

  return (
    <article className={styles.card} data-subagent-run-card={run.runId}>
      <div className={styles.header}>
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={expanded}
          onClick={() => setExpanded(open => !open)}
        >
          <ChevronRight
            size={14}
            className={`${styles.chevron ?? ''}${expanded ? ` ${styles.chevronOpen ?? ''}` : ''}`}
            aria-hidden="true"
          />
          {run.status === 'running' ? (
            <LoaderCircle size={14} className="spin" aria-hidden="true" />
          ) : (
            <Bot size={14} aria-hidden="true" />
          )}
          <span className={styles.meta}>
            <span className={styles.titleRow}>
              <span>{run.label}</span>
              <span className={styles.pill}>{directionLabel}</span>
              <span className={styles.pill}>{run.targetLabel}</span>
              {run.modelLabel && run.modelLabel !== run.targetLabel && (
                <span className={styles.modelPill} title={`运行模型：${run.modelLabel}`}>
                  <Cpu size={10} aria-hidden="true" />
                  <span>{run.modelLabel}</span>
                </span>
              )}
              <span className={`${styles.pill ?? ''} ${badge.className}`}>{badge.label}</span>
              <span className={styles.pill}>深度 L{String(run.depth)}</span>
            </span>
            <span className={styles.summary}>{summaryText}</span>
          </span>
        </button>
        <span className={styles.elapsed}>{formatElapsed(run.startedAt, run.endedAt, now)}</span>
        {onInspect !== undefined && (
          <button
            type="button"
            className={styles.inspectBtn}
            aria-label={`在观察标签页查看子代理 ${run.label}`}
            title="在顶栏打开子代理观察标签页查看完整过程与模型"
            onClick={() => onInspect(run)}
          >
            <ExternalLink size={11} aria-hidden="true" />
            详情
          </button>
        )}
        {run.status === 'running' && (
          <button
            type="button"
            className={styles.cancelBtn}
            aria-label={`中止子代理 ${run.label}`}
            onClick={() => onCancel(run.runId)}
          >
            <Square size={11} aria-hidden="true" />
            中止
          </button>
        )}
      </div>

      {expanded && (
        <div className={styles.body}>
          <div>
            <div className={styles.sectionLabel}>委派任务</div>
            <pre className={styles.output}>{run.prompt}</pre>
          </div>
          {run.transcript.length > 0 && (
            <div>
              <div className={styles.sectionLabel}>执行过程</div>
              <ol className={styles.steps}>
                {run.transcript.map(step => (
                  <li key={step.id}>
                    <strong>{step.title}</strong>
                    {step.detail ? ` — ${step.detail}` : ''}
                  </li>
                ))}
              </ol>
            </div>
          )}
          {run.fullOutput && (
            <div>
              <div className={styles.sectionLabel}>完整结果</div>
              <pre className={styles.output}>{run.fullOutput}</pre>
            </div>
          )}
          {run.diagnostic && (
            <div>
              <div className={styles.sectionLabel}>诊断信息</div>
              <pre className={styles.output}>{run.diagnostic}</pre>
            </div>
          )}
        </div>
      )}
    </article>
  )
}

/** 渲染指定父会话名下的全部跨引擎子代理状态卡片。 */
export function SubagentRunCards({
  parentSessionId,
  explicitRuns,
  onExplicitCancel,
}: {
  readonly parentSessionId?: string | null | undefined
  readonly explicitRuns?: readonly OrchestratedSubagentRun[] | undefined
  readonly onExplicitCancel?: ((runId: string) => void) | undefined
}) {
  const orchestration = useOptionalOrchestration()
  const subagentWatch = useOptionalSubagentWatch()
  const runs = explicitRuns ?? orchestration?.runsForParent(parentSessionId) ?? []
  const hasRunning = runs.some(item => item.status === 'running')
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!hasRunning) return
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [hasRunning])

  if (runs.length === 0) return null

  return (
    <section className={styles.dock} aria-label="子代理编排任务" data-subagent-dock="true">
      {runs.map(run => (
        <SingleSubagentCard
          key={run.runId}
          run={run}
          now={now}
          onInspect={
            subagentWatch
              ? target => {
                  subagentWatch.openSubagentTab({
                    summary: orchestratedRunToUnified(target),
                  })
                }
              : undefined
          }
          onCancel={runId => {
            if (onExplicitCancel) onExplicitCancel(runId)
            else void orchestration?.cancelRun(runId)
          }}
        />
      ))}
    </section>
  )
}
