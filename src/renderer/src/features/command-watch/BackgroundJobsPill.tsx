/**
 * 后台命令集中入口胶囊与弹层列表：运行在 renderer。
 * 仅在当前会话或项目存在正在运行的后台命令时呈现精简胶囊，任务结束后自动隐藏；
 * 展开后支持一键打开观察标签或二次确认停止。
 */
import { ChevronRight, LoaderCircle, Square, TerminalSquare } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { isActiveJobStatus, type DesktopJobSummary } from '../../../../shared/command-jobs.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { AnchoredPanel } from '../../shared/ui/AnchoredPanel.tsx'
import { ReadingPill } from '../composer/ComposerReadingsPrimitives.tsx'
import { formatJobElapsed } from './ansi-render.ts'
import { useOptionalCommandWatch } from './CommandWatchProvider.tsx'
import styles from './BackgroundJobsPill.module.css'

function jobStatusText(job: DesktopJobSummary): string {
  if (job.status === 'running') return '运行中'
  if (job.status === 'stopping') return '正在停止'
  if (job.status === 'completed') return '已完成'
  if (job.status === 'killed') return '已终止'
  return '执行失败'
}

function sortJobsForDisplay(jobs: readonly DesktopJobSummary[]): readonly DesktopJobSummary[] {
  return jobs.toSorted((left, right) => {
    const leftActive = isActiveJobStatus(left.status) ? 1 : 0
    const rightActive = isActiveJobStatus(right.status) ? 1 : 0
    if (leftActive !== rightActive) return rightActive - leftActive
    return right.startedAt - left.startedAt
  })
}

function resolvePanelSummaryText(runningCount: number, totalCount: number): string {
  if (runningCount === 0) return `共 ${String(totalCount)} 项`
  if (runningCount === totalCount) return `${String(runningCount)} 项运行中`
  return `${String(runningCount)} 运行中 · 共 ${String(totalCount)} 项`
}

function JobListItem({
  job,
  now,
  confirming,
  onOpen,
  onRequestConfirm,
  onCancelConfirm,
  onConfirmKill,
}: {
  readonly job: DesktopJobSummary
  readonly now: number
  readonly confirming: boolean
  readonly onOpen: () => void
  readonly onRequestConfirm: () => void
  readonly onCancelConfirm: () => void
  readonly onConfirmKill: () => void
}) {
  const active = isActiveJobStatus(job.status)
  return (
    <li className={styles.row} data-active={active ? 'true' : 'false'} data-status={job.status}>
      <div className={styles.rowMain}>
        <button
          type="button"
          className={styles.openButton}
          title={`在只读观察标签页查看：${job.label}`}
          onClick={onOpen}
        >
          <span className={styles.statusDot} data-status={job.status} aria-hidden="true" />
          <span className={styles.rowText}>
            <span className={styles.rowLabel} title={job.label}>
              {job.label}
            </span>
            <span className={styles.rowSub}>
              <span className={styles.statusText} data-status={job.status}>
                {jobStatusText(job)}
              </span>
              <span className={styles.metaSep} aria-hidden="true">
                ·
              </span>
              <span>{formatJobElapsed(job.startedAt, job.finishedAt, now)}</span>
              {job.exitCode !== undefined && (
                <>
                  <span className={styles.metaSep} aria-hidden="true">
                    ·
                  </span>
                  <span>退出码 {String(job.exitCode)}</span>
                </>
              )}
            </span>
          </span>
          <ChevronRight className={styles.openHint} size={14} aria-hidden="true" />
        </button>
        {job.status === 'running' && (
          <button
            type="button"
            className={styles.stopButton}
            aria-label={`停止后台命令 ${job.label}`}
            aria-pressed={confirming}
            title="停止该后台命令"
            onClick={onRequestConfirm}
          >
            <Square size={11} aria-hidden="true" />
          </button>
        )}
      </div>
      {confirming && active && (
        <div className={styles.confirmRow} role="alertdialog" aria-label="确认停止后台命令">
          <span>确认停止该后台命令？</span>
          <div className={styles.confirmButtons}>
            <button type="button" className={styles.confirmCancel} onClick={onCancelConfirm}>
              取消
            </button>
            <button type="button" className={styles.confirmDanger} onClick={onConfirmKill}>
              确认停止
            </button>
          </div>
        </div>
      )}
    </li>
  )
}

/** 渲染输入区底部的后台命令集中入口胶囊与浮层列表。 */
export function BackgroundJobsPill({
  sessionId,
  onRestoreFocus,
}: {
  readonly sessionId?: string | null | undefined
  readonly onRestoreFocus?: (() => void) | undefined
}) {
  const commandWatch = useOptionalCommandWatch()
  const store = useWorkspaceStore()
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const [confirmJobId, setConfirmJobId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const visibleJobs = useMemo(() => {
    const all = commandWatch?.jobs ?? []
    const scoped = all.filter(
      job =>
        isActiveJobStatus(job.status) &&
        (!sessionId || job.owner === undefined || job.owner === sessionId),
    )
    return sortJobsForDisplay(scoped)
  }, [commandWatch?.jobs, sessionId])

  const runningCount = visibleJobs.length

  useEffect(() => {
    if (anchor === null || runningCount === 0) return
    const timer = window.setInterval(() => {
      setNow(Date.now())
    }, 1_000)
    return () => window.clearInterval(timer)
  }, [anchor, runningCount])

  const dismiss = useCallback(() => {
    setAnchor(null)
    setConfirmJobId(null)
    onRestoreFocus?.()
  }, [onRestoreFocus])

  if (commandWatch === null || visibleJobs.length === 0) return null

  const project = store.selectedProject()
  const labelText =
    runningCount > 0
      ? `后台命令 · ${String(runningCount)} 运行中`
      : `后台命令 · ${String(visibleJobs.length)}`
  const summaryText = resolvePanelSummaryText(runningCount, visibleJobs.length)

  return (
    <>
      <ReadingPill
        icon={
          <LoaderCircle className={`spin ${styles.runningIcon}`} size={13} aria-hidden="true" />
        }
        label={labelText}
        title="查看当前会话正在运行的后台命令"
        open={anchor !== null}
        onClick={event => {
          if (anchor === event.currentTarget) {
            setAnchor(null)
            setConfirmJobId(null)
            return
          }
          setAnchor(event.currentTarget)
        }}
      >
        {labelText}
      </ReadingPill>
      <AnchoredPanel
        open={anchor !== null}
        anchor={anchor}
        side="top"
        align="end"
        motion="morph"
        className={styles.panel}
        label="后台命令列表"
        onDismiss={dismiss}
      >
        <header className={styles.panelHead}>
          <span className={styles.panelTitle}>
            <TerminalSquare size={14} aria-hidden="true" />
            <strong>后台命令</strong>
          </span>
          <span className={styles.panelBadge} data-active={runningCount > 0 ? 'true' : 'false'}>
            {summaryText}
          </span>
        </header>
        <div className={styles.panelRule} aria-hidden="true" />
        <ul className={styles.list}>
          {visibleJobs.map(job => (
            <JobListItem
              key={job.id}
              job={job}
              now={now}
              confirming={confirmJobId === job.id}
              onOpen={() => {
                commandWatch.openWatchTab({
                  source: job.callId ? 'native' : 'job',
                  projectId: project?.id ?? 'unassigned',
                  projectAccessId: project?.projectAccessId,
                  projectName: project?.name,
                  sessionId: job.owner,
                  callId: job.callId,
                  jobId: job.id,
                  command: job.label,
                  startedAt: job.startedAt,
                  finishedAt: job.finishedAt,
                })
                dismiss()
              }}
              onRequestConfirm={() =>
                setConfirmJobId(current => (current === job.id ? null : job.id))
              }
              onCancelConfirm={() => setConfirmJobId(null)}
              onConfirmKill={() => {
                setConfirmJobId(null)
                void commandWatch.killJob(job.id)
              }}
            />
          ))}
        </ul>
        <footer className={styles.panelFoot}>
          点击任意命令在顶栏打开只读观察标签，关闭标签不会中断后台进程。
        </footer>
      </AnchoredPanel>
    </>
  )
}
