/**
 * ACP 输入区底部的终端任务集中入口胶囊与液态玻璃浮层：运行在 renderer。
 * 仅提取当前活动 ACP 会话中正在运行或等待确认的终端任务，已结束命令自动收起不占底部空间；
 * 支持一键在顶栏打开只读实时观察标签以及运行中的二次确认终止/中断。
 */
import { ChevronRight, LoaderCircle, Square, TerminalSquare } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { DesktopJobStatus } from '../../../../shared/command-jobs.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { AnchoredPanel } from '../../shared/ui/AnchoredPanel.tsx'
import { killAcpTerminal } from '../acp/acp-client.ts'
import type { AcpTerminalSummary, AcpTimelineItem } from '../acp/acp-types.ts'
import { ReadingPill } from '../composer/ComposerReadingsPrimitives.tsx'
import { buildAcpToolViewModel } from '../conversation/tool-card/tool-view-model.ts'
import { formatJobElapsed } from './ansi-render.ts'
import styles from './BackgroundJobsPill.module.css'
import { useOptionalCommandWatch } from './CommandWatchProvider.tsx'

/** ACP 终端任务展示状态。 */
export type AcpTerminalTaskStatus = 'running' | 'pending' | 'completed' | 'failed' | 'killed'

/** 从 ACP 会话时间轴投影出的单条终端任务摘要。 */
export interface AcpTerminalTaskSummary {
  readonly toolCallId: string
  readonly terminalId?: string | undefined
  readonly command: string
  readonly cwd: string | undefined
  readonly status: AcpTerminalTaskStatus
  readonly exitCode: number | undefined
  readonly outputText: string | null
  readonly startedAt: number
  readonly finishedAt: number | undefined
}

function isActiveAcpTaskStatus(status: AcpTerminalTaskStatus): boolean {
  return status === 'running' || status === 'pending'
}

function normalizeAcpTaskStatus(rawStatus: string): AcpTerminalTaskStatus {
  const status = rawStatus.trim().toLowerCase()
  if (status === 'pending') return 'pending'
  if (status === 'in_progress' || status === 'running') return 'running'
  if (status === 'cancelled' || status === 'canceled' || status === 'rejected') return 'killed'
  if (status === 'failed' || status === 'error') return 'failed'
  return 'completed'
}

function toWatchFallbackStatus(status: AcpTerminalTaskStatus): DesktopJobStatus {
  if (status === 'running' || status === 'pending') return 'running'
  return status
}

function toStatusDotKey(status: AcpTerminalTaskStatus): DesktopJobStatus {
  if (status === 'pending') return 'stopping'
  return status
}

function taskStatusText(status: AcpTerminalTaskStatus): string {
  if (status === 'running') return '运行中'
  if (status === 'pending') return '等待确认'
  if (status === 'completed') return '已完成'
  if (status === 'killed') return '已终止'
  return '执行失败'
}

function cleanCommandLabel(command: string | undefined, summary: string): string {
  const candidate = (command ?? summary)
    .replace(/^(?:等待确认|已失败)\s*·\s*/u, '')
    .split(/\r?\n/u)
    .map(line => line.trim())
    .find(line => line.length > 0)
  return candidate && candidate.length > 0 ? candidate : '终端命令'
}

function resolvePanelSummaryText(activeCount: number, totalCount: number): string {
  if (activeCount === 0) return `共 ${String(totalCount)} 项`
  if (activeCount === totalCount) return `${String(activeCount)} 项运行中`
  return `${String(activeCount)} 运行中 · 共 ${String(totalCount)} 项`
}

function mapManagedTerminalStatus(status: AcpTerminalSummary['status']): AcpTerminalTaskStatus {
  if (status === 'running' || status === 'stopping') return 'running'
  return status
}

/**
 * 从 ACP 时间轴与托管终端表提取当前仍处于运行中/待确认的终端任务（按最新启动在前排序），
 * 已完成或已终止的命令不再显示在底部输入区胶囊中（可直接在对话流中查看）。
 */
export function extractAcpTerminalTasks(
  timeline: readonly AcpTimelineItem[] | undefined,
  projectCwd?: string,
  terminals?: Readonly<Record<string, AcpTerminalSummary>>,
): readonly AcpTerminalTaskSummary[] {
  const extracted: AcpTerminalTaskSummary[] = []
  const seenTerminalIds = new Set<string>()
  for (const item of timeline ?? []) {
    if (item.kind !== 'tool') continue
    const model = buildAcpToolViewModel(item, projectCwd, { includeDetails: false })
    if (model.category !== 'terminal' && item.terminalId === undefined) continue
    const managed = item.terminalId ? terminals?.[item.terminalId] : undefined
    if (item.terminalId) seenTerminalIds.add(item.terminalId)
    const status = managed
      ? mapManagedTerminalStatus(managed.status)
      : normalizeAcpTaskStatus(item.status)
    if (!isActiveAcpTaskStatus(status)) continue
    const startedAt = managed?.startedAt ?? item.startedAt ?? item.updatedAt
    extracted.push({
      toolCallId: item.toolCallId,
      ...(item.terminalId ? { terminalId: item.terminalId } : {}),
      command: cleanCommandLabel(managed?.command ?? model.command, model.summary),
      cwd: managed?.cwd ?? model.commandCwd ?? projectCwd,
      status,
      exitCode: managed?.exitCode ?? model.exitCode,
      outputText: model.outputText,
      startedAt,
      finishedAt: undefined,
    })
  }
  for (const managed of Object.values(terminals ?? {})) {
    if (seenTerminalIds.has(managed.terminalId)) continue
    const status = mapManagedTerminalStatus(managed.status)
    if (!isActiveAcpTaskStatus(status)) continue
    extracted.push({
      toolCallId: `terminal:${managed.terminalId}`,
      terminalId: managed.terminalId,
      command: cleanCommandLabel(managed.command, managed.command),
      cwd: managed.cwd,
      status,
      exitCode: managed.exitCode,
      outputText: null,
      startedAt: managed.startedAt,
      finishedAt: undefined,
    })
  }
  return extracted.toSorted((left, right) => right.startedAt - left.startedAt)
}

function AcpTaskRow({
  task,
  now,
  canCancel,
  confirming,
  onOpen,
  onRequestConfirm,
  onCancelConfirm,
  onConfirmCancel,
}: {
  readonly task: AcpTerminalTaskSummary
  readonly now: number
  readonly canCancel: boolean
  readonly confirming: boolean
  readonly onOpen: () => void
  readonly onRequestConfirm: () => void
  readonly onCancelConfirm: () => void
  readonly onConfirmCancel: () => void
}) {
  const active = isActiveAcpTaskStatus(task.status)
  const dotStatus = toStatusDotKey(task.status)
  return (
    <li className={styles.row} data-active={active ? 'true' : 'false'} data-status={dotStatus}>
      <div className={styles.rowMain}>
        <button
          type="button"
          className={styles.openButton}
          title={`在只读观察标签页查看：${task.command}`}
          onClick={onOpen}
        >
          <span className={styles.statusDot} data-status={dotStatus} aria-hidden="true" />
          <span className={styles.rowText}>
            <span className={styles.rowLabel} title={task.command}>
              {task.command}
            </span>
            <span className={styles.rowSub}>
              <span className={styles.statusText} data-status={dotStatus}>
                {taskStatusText(task.status)}
              </span>
              <span className={styles.metaSep} aria-hidden="true">
                ·
              </span>
              <span>{formatJobElapsed(task.startedAt, task.finishedAt, now)}</span>
              {task.exitCode !== undefined && (
                <>
                  <span className={styles.metaSep} aria-hidden="true">
                    ·
                  </span>
                  <span>退出码 {String(task.exitCode)}</span>
                </>
              )}
            </span>
          </span>
          <ChevronRight className={styles.openHint} size={14} aria-hidden="true" />
        </button>
        {active && canCancel && (
          <button
            type="button"
            className={styles.stopButton}
            aria-label={`停止终端任务 ${task.command}`}
            aria-pressed={confirming}
            title={
              task.terminalId ? '精准终止该托管终端子进程' : '中断当前 ACP 轮次以停止该终端任务'
            }
            onClick={onRequestConfirm}
          >
            <Square size={11} aria-hidden="true" />
          </button>
        )}
      </div>
      {confirming && active && canCancel && (
        <div className={styles.confirmRow} role="alertdialog" aria-label="确认中断终端任务">
          <span>
            {task.terminalId ? '确认终止该终端命令？' : '确认中断当前 ACP 执行以停止该任务？'}
          </span>
          <div className={styles.confirmButtons}>
            <button type="button" className={styles.confirmCancel} onClick={onCancelConfirm}>
              取消
            </button>
            <button type="button" className={styles.confirmDanger} onClick={onConfirmCancel}>
              {task.terminalId ? '确认停止' : '确认中断'}
            </button>
          </div>
        </div>
      )}
    </li>
  )
}

/** ACP 输入区底部终端任务胶囊属性。 */
export interface AcpCommandJobsPillProps {
  readonly sessionId: string
  readonly projectId?: string | null | undefined
  readonly tasks: readonly AcpTerminalTaskSummary[]
  readonly canCancelTurn?: boolean | undefined
  readonly onCancelTurn?: (() => void) | undefined
  readonly onRestoreFocus?: (() => void) | undefined
}

/** 渲染 ACP 输入区底部的终端任务集中入口胶囊与液态玻璃浮层列表。 */
export function AcpCommandJobsPill({
  sessionId,
  projectId,
  tasks,
  canCancelTurn = false,
  onCancelTurn,
  onRestoreFocus,
}: AcpCommandJobsPillProps) {
  const commandWatch = useOptionalCommandWatch()
  const store = useWorkspaceStore()
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const [confirmCallId, setConfirmCallId] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const activeTasks = useMemo(
    () => tasks.filter(task => isActiveAcpTaskStatus(task.status)),
    [tasks],
  )
  const activeCount = activeTasks.length

  useEffect(() => {
    if (anchor === null || activeCount === 0) return
    const timer = window.setInterval(() => {
      setNow(Date.now())
    }, 1_000)
    return () => window.clearInterval(timer)
  }, [activeCount, anchor])

  const dismiss = useCallback(() => {
    setAnchor(null)
    setConfirmCallId(null)
    onRestoreFocus?.()
  }, [onRestoreFocus])

  if (commandWatch === null || activeCount === 0) return null

  const project =
    projectId && projectId !== 'unassigned'
      ? (store.getSnapshot().projects.find(item => item.id === projectId) ??
        store.selectedProject())
      : store.selectedProject()
  const labelText = `终端任务 · ${String(activeCount)} 运行中`
  const pillTitle =
    activeTasks[0] !== undefined
      ? `正在运行：${activeTasks[0].command}（点开查看或打开只读观察标签）`
      : '查看当前 ACP 会话正在运行的终端任务'
  const summaryText = resolvePanelSummaryText(activeCount, activeCount)
  const allowCancel = canCancelTurn && onCancelTurn !== undefined

  return (
    <>
      <ReadingPill
        icon={
          <LoaderCircle className={`spin ${styles.runningIcon}`} size={13} aria-hidden="true" />
        }
        label={labelText}
        title={pillTitle}
        open={anchor !== null}
        onClick={event => {
          if (anchor === event.currentTarget) {
            setAnchor(null)
            setConfirmCallId(null)
            return
          }
          setNow(Date.now())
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
        label="ACP 终端任务列表"
        onDismiss={dismiss}
      >
        <header className={styles.panelHead}>
          <span className={styles.panelTitle}>
            <TerminalSquare size={14} aria-hidden="true" />
            <strong>终端任务</strong>
          </span>
          <span className={styles.panelBadge} data-active="true">
            {summaryText}
          </span>
        </header>
        <div className={styles.panelRule} aria-hidden="true" />
        <ul className={styles.list}>
          {activeTasks.map(task => {
            const rowCanCancel = Boolean(task.terminalId) || allowCancel
            return (
              <AcpTaskRow
                key={task.toolCallId}
                task={task}
                now={now}
                canCancel={rowCanCancel}
                confirming={confirmCallId === task.toolCallId}
                onOpen={() => {
                  commandWatch.openWatchTab({
                    source: 'acp',
                    projectId:
                      project?.id ??
                      (projectId && projectId !== 'unassigned' ? projectId : undefined),
                    projectAccessId: project?.projectAccessId,
                    projectName: project?.name,
                    acpSessionId: sessionId,
                    callId: task.toolCallId,
                    ...(task.terminalId ? { terminalId: task.terminalId } : {}),
                    command: task.command,
                    cwd: task.cwd,
                    fallbackOutput: task.outputText,
                    fallbackStatus: toWatchFallbackStatus(task.status),
                    ...(task.exitCode === undefined ? {} : { fallbackExitCode: task.exitCode }),
                    startedAt: task.startedAt,
                    finishedAt: task.finishedAt,
                  })
                  dismiss()
                }}
                onRequestConfirm={() =>
                  setConfirmCallId(current =>
                    current === task.toolCallId ? null : task.toolCallId,
                  )
                }
                onCancelConfirm={() => setConfirmCallId(null)}
                onConfirmCancel={() => {
                  setConfirmCallId(null)
                  if (task.terminalId) {
                    void killAcpTerminal({ sessionId, terminalId: task.terminalId })
                  } else {
                    onCancelTurn?.()
                    dismiss()
                  }
                }}
              />
            )
          })}
        </ul>
        <footer className={styles.panelFoot}>
          点击任意命令在顶栏打开只读观察标签，关闭标签不会中断 ACP 任务。
        </footer>
      </AnchoredPanel>
    </>
  )
}
