/**
 * 后台命令集中入口胶囊与弹层列表：运行在 renderer。
 * 当当前会话或项目存在运行中或近期后台命令时呈现精简胶囊，展开后支持一键打开观察标签或二次确认停止。
 */
import { LoaderCircle, Square, TerminalSquare } from 'lucide-react'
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
    <li className={styles.row}>
      <div className={styles.rowMain}>
        <button type="button" className={styles.openButton} onClick={onOpen}>
          <span className={styles.statusDot} data-status={job.status} aria-hidden="true" />
          <span className={styles.rowText}>
            <span className={styles.rowLabel} title={job.label}>
              {job.label}
            </span>
            <span className={styles.rowSub}>
              {jobStatusText(job)} · {formatJobElapsed(job.startedAt, job.finishedAt, now)}
              {job.exitCode !== undefined ? ` · 退出码 ${String(job.exitCode)}` : ''}
            </span>
          </span>
        </button>
        {job.status === 'running' && (
          <button
            type="button"
            className={styles.stopButton}
            aria-label={`停止后台命令 ${job.label}`}
            title="停止该后台命令"
            onClick={onRequestConfirm}
          >
            <Square size={12} aria-hidden="true" />
          </button>
        )}
      </div>
      {confirming && active && (
        <div className={styles.confirmRow} role="alertdialog" aria-label="确认停止后台命令">
          <span>确认停止该后台命令？</span>
          <div className={styles.confirmButtons}>
            <button type="button" onClick={onCancelConfirm}>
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
    if (!sessionId) return all
    return all.filter(job => job.owner === undefined || job.owner === sessionId)
  }, [commandWatch?.jobs, sessionId])

  const runningCount = useMemo(
    () => visibleJobs.filter(job => isActiveJobStatus(job.status)).length,
    [visibleJobs],
  )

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

  return (
    <>
      <ReadingPill
        icon={
          runningCount > 0 ? (
            <LoaderCircle className="spin" size={13} aria-hidden="true" />
          ) : (
            <TerminalSquare size={13} aria-hidden="true" />
          )
        }
        label={labelText}
        title="查看当前会话正在运行与近期的后台命令"
        open={anchor !== null}
        onClick={event => {
          setAnchor(current => (current === event.currentTarget ? null : event.currentTarget))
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
            <span>后台命令</span>
          </span>
          <span className={styles.panelMeta}>
            {runningCount > 0
              ? `${String(runningCount)} 项运行中`
              : `共 ${String(visibleJobs.length)} 项`}
          </span>
        </header>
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
              onRequestConfirm={() => setConfirmJobId(job.id)}
              onCancelConfirm={() => setConfirmJobId(null)}
              onConfirmKill={() => {
                setConfirmJobId(null)
                void commandWatch.killJob(job.id)
              }}
            />
          ))}
        </ul>
      </AnchoredPanel>
    </>
  )
}
