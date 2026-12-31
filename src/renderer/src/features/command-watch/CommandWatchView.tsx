/**
 * 只读实时命令观察视图：运行在 renderer。
 * 支持观察原生 `ctx.jobs` 前后台任务、ACP 工具命令与已结束历史命令；
 * 展示 ANSI 彩色输出、命令/目录/状态/耗时元信息、自动滚底、复制、二次确认停止与交互终端重跑。
 */
import {
  ArrowDownToLine,
  Check,
  Clock,
  Copy,
  FolderOpen,
  LoaderCircle,
  Play,
  Square,
  TerminalSquare,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  isActiveJobStatus,
  type DesktopJobChunk,
  type DesktopJobStatus,
  type DesktopJobSummary,
} from '../../../../shared/command-jobs.ts'
import { cancelAcpTurn, killAcpTerminal } from '../acp/acp-client.ts'
import { writeClipboard } from '../conversation/clipboard.ts'
import { formatJobElapsed, parseAnsiOutput, stripAnsiOutput } from './ansi-render.ts'
import {
  useLiveAcpTerminalChunks,
  useLiveJobChunks,
  useResolvedWatchMetadata,
  type CommandWatchKillMode,
} from './useCommandWatchData.ts'
import styles from './CommandWatchView.module.css'

/** 单个观察终端标签页的元数据描述。 */
export interface CommandWatchTab {
  readonly id: string
  readonly source: 'native' | 'acp' | 'job'
  readonly projectId: string
  readonly projectAccessId?: string
  readonly projectName?: string
  readonly sessionId?: string
  readonly acpSessionId?: string
  readonly callId?: string
  readonly terminalId?: string
  readonly jobId?: string
  readonly command: string
  readonly cwd?: string
  readonly title: string
  readonly fallbackOutput?: string | null
  readonly fallbackStatus?: DesktopJobStatus
  readonly fallbackExitCode?: number
  readonly startedAt: number
  readonly finishedAt?: number
}

interface CommandWatchViewProps {
  readonly tab: CommandWatchTab
  readonly liveJob: DesktopJobSummary | null
  readonly outputRevision: number
  readonly visible: boolean
  readonly onKillJob: (jobId: string) => Promise<void>
  readonly onRerunCommand: (tab: CommandWatchTab) => void
  readonly onStatusChange?:
    | ((id: string, status: DesktopJobStatus, finishedAt?: number, exitCode?: number) => void)
    | undefined
}

function statusLabel(status: DesktopJobStatus): string {
  switch (status) {
    case 'running':
      return '运行中'
    case 'stopping':
      return '正在停止'
    case 'completed':
      return '已完成'
    case 'killed':
      return '已终止'
    case 'failed':
      return '执行失败'
  }
}

function AnsiChunksView({
  chunks,
  fallbackText,
  isRunning,
}: {
  readonly chunks: readonly DesktopJobChunk[]
  readonly fallbackText: string | null
  readonly isRunning: boolean
}) {
  if (chunks.length > 0) {
    return (
      <>
        {chunks.map(chunk => {
          const lines = parseAnsiOutput(chunk.text)
          return (
            <div
              key={chunk.at}
              className={chunk.channel === 'stderr' ? styles.stderrChunk : undefined}
            >
              {chunk.gapBefore && (
                <div className={styles.gapMarker}>[部分更早输出已超出实时内存窗口]</div>
              )}
              {lines.map((line, lineIndex) => (
                <div key={`${String(chunk.at)}:${String(lineIndex)}`} className={styles.outputLine}>
                  {line.segments.map((seg, segIndex) => (
                    <span
                      key={segIndex}
                      style={{
                        ...(seg.fg ? { color: seg.fg } : {}),
                        ...(seg.bg ? { backgroundColor: seg.bg } : {}),
                        ...(seg.bold ? { fontWeight: 600 } : {}),
                        ...(seg.dim ? { opacity: 0.65 } : {}),
                        ...(seg.italic ? { fontStyle: 'italic' } : {}),
                        ...(seg.underline ? { textDecoration: 'underline' } : {}),
                      }}
                    >
                      {seg.text}
                    </span>
                  ))}
                </div>
              ))}
            </div>
          )
        })}
      </>
    )
  }
  if (fallbackText !== null && fallbackText !== '') {
    const lines = parseAnsiOutput(fallbackText)
    return (
      <>
        {lines.map((line, lineIndex) => (
          <div key={lineIndex} className={styles.outputLine}>
            {line.segments.map((seg, segIndex) => (
              <span
                key={segIndex}
                style={{
                  ...(seg.fg ? { color: seg.fg } : {}),
                  ...(seg.bg ? { backgroundColor: seg.bg } : {}),
                  ...(seg.bold ? { fontWeight: 600 } : {}),
                  ...(seg.dim ? { opacity: 0.65 } : {}),
                  ...(seg.italic ? { fontStyle: 'italic' } : {}),
                  ...(seg.underline ? { textDecoration: 'underline' } : {}),
                }}
              >
                {seg.text}
              </span>
            ))}
          </div>
        ))}
      </>
    )
  }
  return (
    <div className={styles.emptyState}>
      {isRunning ? '命令正在运行，等待终端输出…' : '命令执行结束，暂无可展示的标准输出。'}
    </div>
  )
}

function WatchHeaderBar(options: {
  readonly status: DesktopJobStatus
  readonly exitCode: number | undefined
  readonly elapsedText: string
  readonly cwd: string | undefined
  readonly autoFollow: boolean
  readonly copied: boolean
  readonly canKill: boolean
  readonly canRerun: boolean
  readonly hasOutput: boolean
  readonly onToggleFollow: () => void
  readonly onCopyOutput: () => void
  readonly onRequestStop: () => void
  readonly onRerun: () => void
}) {
  const {
    status,
    exitCode,
    elapsedText,
    cwd,
    autoFollow,
    copied,
    canKill,
    canRerun,
    hasOutput,
    onToggleFollow,
    onCopyOutput,
    onRequestStop,
    onRerun,
  } = options
  const active = isActiveJobStatus(status)
  return (
    <header className={styles.header}>
      <div className={styles.metaGroup}>
        <span className={styles.statusBadge} data-status={status}>
          {active ? (
            <LoaderCircle className="spin" size={12} aria-hidden="true" />
          ) : (
            <TerminalSquare size={12} aria-hidden="true" />
          )}
          <span>
            {statusLabel(status)}
            {exitCode !== undefined ? ` (${String(exitCode)})` : ''}
          </span>
        </span>
        <span className={styles.metaPill} title="累计耗时">
          <Clock size={12} aria-hidden="true" />
          <span>{elapsedText}</span>
        </span>
        {cwd && (
          <span className={styles.metaPill} title={cwd}>
            <FolderOpen size={12} aria-hidden="true" />
            <span>{cwd}</span>
          </span>
        )}
        <span className={styles.readonlyTag}>只读观察 · 关闭标签不影响后台任务</span>
      </div>
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.actionButton}
          aria-pressed={autoFollow}
          onClick={onToggleFollow}
        >
          <ArrowDownToLine size={13} aria-hidden="true" />
          <span>自动滚底</span>
        </button>
        <button
          type="button"
          className={styles.actionButton}
          disabled={!hasOutput}
          onClick={onCopyOutput}
        >
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          <span>{copied ? '已复制' : '复制输出'}</span>
        </button>
        {canKill && (
          <button
            type="button"
            className={`${styles.actionButton} ${styles.dangerButton}`}
            onClick={onRequestStop}
          >
            <Square size={12} aria-hidden="true" />
            <span>停止任务</span>
          </button>
        )}
        {!active && canRerun && (
          <button type="button" className={styles.actionButton} onClick={onRerun}>
            <Play size={12} aria-hidden="true" />
            <span>在交互终端中重跑</span>
          </button>
        )}
      </div>
    </header>
  )
}

function StopConfirmBar({
  killMode,
  stopping,
  onCancel,
  onConfirm,
}: {
  readonly killMode: CommandWatchKillMode
  readonly stopping: boolean
  readonly onCancel: () => void
  readonly onConfirm: () => void
}) {
  const message =
    killMode === 'acp-turn'
      ? '该命令由外部 ACP 引擎内部托管，确认停止将中断当前 ACP 会话执行轮次。'
      : '确认终止当前正在运行的命令任务？该操作会向子进程发送终止信号。'
  return (
    <div className={styles.confirmBar} role="alertdialog" aria-label="确认停止后台命令">
      <span>{message}</span>
      <div className={styles.confirmActions}>
        <button
          type="button"
          className={styles.actionButton}
          disabled={stopping}
          onClick={onCancel}
        >
          取消
        </button>
        <button
          type="button"
          className={`${styles.actionButton} ${styles.dangerButton}`}
          disabled={stopping}
          onClick={onConfirm}
        >
          {stopping ? '正在停止…' : '确认停止'}
        </button>
      </div>
    </div>
  )
}

function useWatchLiveTimers(isRunning: boolean, visible: boolean) {
  const [now, setNow] = useState(() => Date.now())
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!isRunning || !visible) return
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [isRunning, visible])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1_500)
    return () => window.clearTimeout(timer)
  }, [copied])

  return { now, copied, setCopied }
}

/** 渲染单个命令观察终端标签页。 */
export function CommandWatchView({
  tab,
  liveJob,
  outputRevision,
  visible,
  onKillJob,
  onRerunCommand,
  onStatusChange,
}: CommandWatchViewProps) {
  const {
    resolvedStatus,
    resolvedCommand,
    resolvedCwd,
    resolvedExitCode,
    resolvedOutput,
    resolvedTerminalId,
    acpTerminalOutputRev,
    isRunning,
    killMode,
    startedAt,
    finishedAt,
  } = useResolvedWatchMetadata(tab, liveJob, onStatusChange)

  const effectiveJobId = liveJob?.id ?? tab.jobId
  const nativeStream = useLiveJobChunks(effectiveJobId, outputRevision, visible)
  const acpTerminalStream = useLiveAcpTerminalChunks(
    tab.source === 'acp' ? tab.acpSessionId : undefined,
    resolvedTerminalId,
    acpTerminalOutputRev,
    visible,
  )
  const chunks =
    acpTerminalStream.chunks.length > 0 ? acpTerminalStream.chunks : nativeStream.chunks
  const lossy = acpTerminalStream.lossy || nativeStream.lossy

  const { now, copied, setCopied } = useWatchLiveTimers(isRunning, visible)
  const [autoFollow, setAutoFollow] = useState(true)
  const [confirmingStop, setConfirmingStop] = useState(false)
  const [stopping, setStopping] = useState(false)
  const viewportRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!isRunning) setConfirmingStop(false)
  }, [isRunning])

  const plainOutputText = useMemo(() => {
    if (chunks.length > 0) return stripAnsiOutput(chunks.map(chunk => chunk.text).join(''))
    return resolvedOutput === null ? '' : stripAnsiOutput(resolvedOutput)
  }, [chunks, resolvedOutput])

  useEffect(() => {
    if (!autoFollow || !visible) return
    const el = viewportRef.current
    if (el !== null) el.scrollTop = el.scrollHeight
  }, [autoFollow, chunks.length, plainOutputText.length, visible])

  const handleCopy = useCallback(() => {
    if (plainOutputText === '') return
    void writeClipboard(plainOutputText).then(ok => {
      if (ok) setCopied(true)
    })
  }, [plainOutputText])

  const handleConfirmKill = useCallback(async () => {
    if (killMode === null || stopping) return
    setStopping(true)
    try {
      if (killMode === 'native-job' && liveJob !== null) {
        await onKillJob(liveJob.id)
      } else if (
        killMode === 'acp-terminal' &&
        tab.acpSessionId !== undefined &&
        resolvedTerminalId !== undefined
      ) {
        await killAcpTerminal({ sessionId: tab.acpSessionId, terminalId: resolvedTerminalId })
      } else if (killMode === 'acp-turn' && tab.acpSessionId !== undefined) {
        await cancelAcpTurn(tab.acpSessionId)
      }
      setConfirmingStop(false)
    } finally {
      setStopping(false)
    }
  }, [killMode, liveJob, onKillJob, resolvedTerminalId, stopping, tab.acpSessionId])

  const elapsedText = formatJobElapsed(startedAt, finishedAt, now)
  const canKill = killMode !== null
  const canRerun = Boolean(resolvedCommand.trim() !== '' && tab.projectAccessId !== undefined)

  return (
    <section
      className={`workspace-view ${styles.watchView}`}
      aria-label={`命令观察：${tab.title}`}
      data-command-watch-tab={tab.id}
    >
      <WatchHeaderBar
        status={resolvedStatus}
        exitCode={resolvedExitCode}
        elapsedText={elapsedText}
        cwd={resolvedCwd}
        autoFollow={autoFollow}
        copied={copied}
        canKill={canKill}
        canRerun={canRerun}
        hasOutput={plainOutputText !== ''}
        onToggleFollow={() => setAutoFollow(value => !value)}
        onCopyOutput={handleCopy}
        onRequestStop={() => setConfirmingStop(true)}
        onRerun={() => onRerunCommand({ ...tab, command: resolvedCommand })}
      />
      <div className={styles.commandBar}>
        <span className={styles.commandPrompt} aria-hidden="true">
          $
        </span>
        <pre className={styles.commandText}>{resolvedCommand}</pre>
      </div>
      {confirmingStop && canKill && (
        <StopConfirmBar
          killMode={killMode}
          stopping={stopping}
          onCancel={() => setConfirmingStop(false)}
          onConfirm={() => {
            void handleConfirmKill()
          }}
        />
      )}
      {lossy && (
        <div className={styles.noticeBar} role="status">
          较早的输出已超出实时内存保留窗口，当前展示保留区间内的完整内容。
        </div>
      )}
      <div
        ref={viewportRef}
        className={styles.outputViewport}
        onScroll={event => {
          const el = event.currentTarget
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 28
          if (!nearBottom && autoFollow) setAutoFollow(false)
          else if (nearBottom && !autoFollow) setAutoFollow(true)
        }}
      >
        <AnsiChunksView chunks={chunks} fallbackText={resolvedOutput} isRunning={isRunning} />
      </div>
      {(liveJob?.detail || liveJob?.progress) && (
        <footer className={styles.footerHint}>
          <span>{liveJob.progress ?? liveJob.detail}</span>
        </footer>
      )}
    </section>
  )
}
