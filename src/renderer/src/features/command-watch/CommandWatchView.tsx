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
  parseDesktopJobOutputRead,
  type DesktopJobChunk,
  type DesktopJobStatus,
  type DesktopJobSummary,
} from '../../../../shared/command-jobs.ts'
import { writeClipboard } from '../conversation/clipboard.ts'
import { useOptionalAcpSession } from '../acp/AcpProvider.tsx'
import { buildAcpToolViewModel } from '../conversation/tool-card/tool-view-model.ts'
import { formatJobElapsed, parseAnsiOutput, stripAnsiOutput } from './ansi-render.ts'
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

function useLiveJobChunks(jobId: string | undefined, outputRevision: number, visible: boolean) {
  const [chunks, setChunks] = useState<readonly DesktopJobChunk[]>([])
  const [lossy, setLossy] = useState(false)
  const cursorRef = useRef(0)
  const inFlightRef = useRef(false)
  const queuedRef = useRef(false)
  const boundJobIdRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (boundJobIdRef.current === jobId) return
    boundJobIdRef.current = jobId
    cursorRef.current = 0
    setChunks([])
    setLossy(false)
  }, [jobId])

  useEffect(() => {
    const api = window.dshDesktop?.jobs
    if (!visible || jobId === undefined || api === undefined) return
    let cancelled = false
    const pull = async () => {
      if (inFlightRef.current) {
        queuedRef.current = true
        return
      }
      inFlightRef.current = true
      try {
        const raw = await api.readAt(jobId, cursorRef.current)
        if (cancelled) return
        const parsed = parseDesktopJobOutputRead(raw)
        if (parsed === null) return
        if (parsed.lossy) setLossy(true)
        if (parsed.chunks.length > 0) {
          cursorRef.current = parsed.next
          setChunks(current => {
            const existingAt = new Set(current.map(item => item.at))
            const fresh = parsed.chunks.filter(item => !existingAt.has(item.at))
            return fresh.length === 0 ? current : [...current, ...fresh]
          })
        } else {
          cursorRef.current = Math.max(cursorRef.current, parsed.next)
        }
      } catch {
        /* 任务已从实时注册表清理时保留已捕获输出，静默降级。 */
      } finally {
        inFlightRef.current = false
        if (!cancelled && queuedRef.current) {
          queuedRef.current = false
          void pull()
        }
      }
    }
    void pull()
    return () => {
      cancelled = true
    }
  }, [jobId, outputRevision, visible])

  return { chunks, lossy }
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
  stopping,
  onCancel,
  onConfirm,
}: {
  readonly stopping: boolean
  readonly onCancel: () => void
  readonly onConfirm: () => void
}) {
  return (
    <div className={styles.confirmBar} role="alertdialog" aria-label="确认停止后台命令">
      <span>确认终止当前正在运行的命令任务？该操作会向子进程发送终止信号。</span>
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

/** 渲染单个命令观察终端标签页。 */
export function CommandWatchView({
  tab,
  liveJob,
  outputRevision,
  visible,
  onKillJob,
  onRerunCommand,
}: CommandWatchViewProps) {
  const acpSession = useOptionalAcpSession(tab.source === 'acp' ? (tab.acpSessionId ?? null) : null)
  const acpTool = useMemo(() => {
    if (tab.source !== 'acp' || acpSession === undefined || tab.callId === undefined) return null
    for (const item of acpSession.timeline) {
      if (item.kind === 'tool' && item.toolCallId === tab.callId) {
        return buildAcpToolViewModel(item, acpSession.summary.cwd, { includeDetails: true })
      }
    }
    return null
  }, [acpSession, tab.callId, tab.source])

  const effectiveJobId = liveJob?.id ?? tab.jobId
  const { chunks, lossy } = useLiveJobChunks(effectiveJobId, outputRevision, visible)

  const resolvedStatus: DesktopJobStatus = useMemo(() => {
    if (liveJob !== null) return liveJob.status
    if (acpTool !== null) {
      if (acpTool.isRunning) return 'running'
      return acpTool.isError ? 'failed' : 'completed'
    }
    return tab.fallbackStatus ?? 'completed'
  }, [acpTool, liveJob, tab.fallbackStatus])

  const resolvedCommand = acpTool?.command ?? liveJob?.label ?? tab.command
  const resolvedCwd = acpTool?.commandCwd ?? tab.cwd
  const resolvedExitCode = liveJob?.exitCode ?? tab.fallbackExitCode
  const resolvedOutput = acpTool?.outputText ?? tab.fallbackOutput ?? null
  const isRunning = isActiveJobStatus(resolvedStatus)

  const [now, setNow] = useState(() => Date.now())
  const [autoFollow, setAutoFollow] = useState(true)
  const [copied, setCopied] = useState(false)
  const [confirmingStop, setConfirmingStop] = useState(false)
  const [stopping, setStopping] = useState(false)
  const viewportRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!isRunning || !visible) return
    const timer = window.setInterval(() => {
      setNow(Date.now())
    }, 1_000)
    return () => {
      window.clearInterval(timer)
    }
  }, [isRunning, visible])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1_500)
    return () => window.clearTimeout(timer)
  }, [copied])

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
    if (liveJob === null || stopping) return
    setStopping(true)
    try {
      await onKillJob(liveJob.id)
      setConfirmingStop(false)
    } finally {
      setStopping(false)
    }
  }, [liveJob, onKillJob, stopping])

  const startedAt = liveJob?.startedAt ?? tab.startedAt
  const finishedAt = liveJob?.finishedAt ?? (isRunning ? undefined : (tab.finishedAt ?? startedAt))
  const elapsedText = formatJobElapsed(startedAt, finishedAt, now)
  const canKill = liveJob !== null && liveJob.status === 'running'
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
