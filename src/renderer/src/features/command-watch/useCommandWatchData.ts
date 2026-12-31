/**
 * 命令观察视图数据与实时输出流 Hook 模块：运行在 renderer。
 * 统一负责原生 `ctx.jobs` 增量分块拉取、ACP 托管终端（`terminal/*`）实时分块拉取、
 * ACP 非托管工具流式状态同步，以及原生前台命令结算后的终态回写。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  isActiveJobStatus,
  parseDesktopJobOutputRead,
  type DesktopJobChunk,
  type DesktopJobStatus,
  type DesktopJobSummary,
} from '../../../../shared/command-jobs.ts'
import { readAcpTerminalOutput } from '../acp/acp-client.ts'
import { useOptionalAcpSession } from '../acp/AcpProvider.tsx'
import { buildAcpToolViewModel } from '../conversation/tool-card/tool-view-model.ts'
import type { CommandWatchTab } from './CommandWatchView.tsx'

/** 命令观察视图当前支持的停止模式：原生后台任务、ACP 单终端精准终止或 ACP 轮次中断。 */
export type CommandWatchKillMode = 'native-job' | 'acp-terminal' | 'acp-turn' | null

/** 聚合解析后的单个命令观察标签元数据与停止策略。 */
export interface ResolvedCommandWatchMetadata {
  readonly resolvedStatus: DesktopJobStatus
  readonly resolvedCommand: string
  readonly resolvedCwd: string | undefined
  readonly resolvedExitCode: number | undefined
  readonly resolvedOutput: string | null
  readonly resolvedTerminalId: string | undefined
  readonly acpTerminalOutputRev: number
  readonly isRunning: boolean
  readonly killMode: CommandWatchKillMode
  readonly startedAt: number
  readonly finishedAt: number | undefined
}

/** 按绝对字节偏移非消费式拉取原生 `ctx.jobs` 增量分块，任务从注册表移除后保留已拉取内容。 */
export function useLiveJobChunks(
  jobId: string | undefined,
  outputRevision: number,
  visible: boolean,
): { readonly chunks: readonly DesktopJobChunk[]; readonly lossy: boolean } {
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

/** 按绝对字节偏移非消费式拉取 ACP 客户端托管终端的实时增量输出块。 */
export function useLiveAcpTerminalChunks(
  acpSessionId: string | undefined,
  terminalId: string | undefined,
  outputRevision: number,
  visible: boolean,
): { readonly chunks: readonly DesktopJobChunk[]; readonly lossy: boolean } {
  const [chunks, setChunks] = useState<readonly DesktopJobChunk[]>([])
  const [lossy, setLossy] = useState(false)
  const cursorRef = useRef(0)
  const inFlightRef = useRef(false)
  const queuedRef = useRef(false)
  const boundKeyRef = useRef<string | undefined>(undefined)

  const bindingKey =
    acpSessionId !== undefined && terminalId !== undefined
      ? `${acpSessionId}:${terminalId}`
      : undefined

  useEffect(() => {
    if (boundKeyRef.current === bindingKey) return
    boundKeyRef.current = bindingKey
    cursorRef.current = 0
    setChunks([])
    setLossy(false)
  }, [bindingKey])

  useEffect(() => {
    if (!visible || acpSessionId === undefined || terminalId === undefined) return
    let cancelled = false
    const pull = async () => {
      if (inFlightRef.current) {
        queuedRef.current = true
        return
      }
      inFlightRef.current = true
      try {
        const read = await readAcpTerminalOutput({
          sessionId: acpSessionId,
          terminalId,
          from: cursorRef.current,
        })
        if (cancelled) return
        if (read.lossy) setLossy(true)
        if (read.chunks.length > 0) {
          cursorRef.current = read.next
          setChunks(current => {
            const existingAt = new Set(current.map(item => item.at))
            const fresh = read.chunks.filter(item => !existingAt.has(item.at))
            return fresh.length === 0 ? current : [...current, ...fresh]
          })
        } else {
          cursorRef.current = Math.max(cursorRef.current, read.next)
        }
      } catch {
        /* ACP 会话已关闭或终端快照被清理时保留已有输出。 */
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
  }, [acpSessionId, outputRevision, terminalId, visible])

  return { chunks, lossy }
}

function resolveCommandWatchStatus(input: {
  readonly liveJob: DesktopJobSummary | null
  readonly acpTerminal: { readonly status: DesktopJobStatus } | undefined
  readonly acpTool: ReturnType<typeof buildAcpToolViewModel> | null
  readonly fallbackStatus: DesktopJobStatus | undefined
}): DesktopJobStatus {
  if (input.liveJob !== null) return input.liveJob.status
  if (input.acpTerminal !== undefined) return input.acpTerminal.status
  if (input.acpTool !== null) {
    if (input.acpTool.isRunning) return 'running'
    return input.acpTool.isError ? 'failed' : 'completed'
  }
  return input.fallbackStatus ?? 'completed'
}

function resolveCommandWatchKillMode(input: {
  readonly tab: CommandWatchTab
  readonly liveJob: DesktopJobSummary | null
  readonly isRunning: boolean
  readonly resolvedTerminalId: string | undefined
  readonly acpTerminalStatus: DesktopJobStatus | undefined
  readonly acpSessionStatus: string | undefined
}): CommandWatchKillMode {
  if (input.liveJob !== null && input.liveJob.status === 'running') return 'native-job'
  if (input.tab.source !== 'acp' || !input.isRunning || input.tab.acpSessionId === undefined) {
    return null
  }
  if (
    input.resolvedTerminalId !== undefined &&
    (input.acpTerminalStatus === undefined || input.acpTerminalStatus === 'running')
  ) {
    return 'acp-terminal'
  }
  if (input.acpSessionStatus === 'running') return 'acp-turn'
  return null
}

function findAcpToolRecord(
  tab: CommandWatchTab,
  acpSession: ReturnType<typeof useOptionalAcpSession>,
) {
  if (tab.source !== 'acp' || acpSession === undefined || tab.callId === undefined) return null
  for (const item of acpSession.timeline) {
    if (item.kind === 'tool' && item.toolCallId === tab.callId) {
      return {
        item,
        model: buildAcpToolViewModel(item, acpSession.summary.cwd, { includeDetails: true }),
      }
    }
  }
  return null
}

function useSyncWatchTabStatus(input: {
  readonly tab: CommandWatchTab
  readonly hasLiveSource: boolean
  readonly isRunning: boolean
  readonly resolvedStatus: DesktopJobStatus
  readonly resolvedFinishedAt: number | undefined
  readonly resolvedExitCode: number | undefined
  readonly onStatusChange?:
    | ((tabId: string, status: DesktopJobStatus, finishedAt?: number, exitCode?: number) => void)
    | undefined
}): void {
  const {
    tab,
    hasLiveSource,
    isRunning,
    resolvedStatus,
    resolvedFinishedAt,
    resolvedExitCode,
    onStatusChange,
  } = input
  useEffect(() => {
    if (onStatusChange === undefined || !hasLiveSource) return
    const nextFinishedAt = isRunning ? undefined : resolvedFinishedAt
    if (
      tab.fallbackStatus !== resolvedStatus ||
      tab.finishedAt !== nextFinishedAt ||
      tab.fallbackExitCode !== resolvedExitCode
    ) {
      onStatusChange(tab.id, resolvedStatus, nextFinishedAt, resolvedExitCode)
    }
  }, [
    hasLiveSource,
    isRunning,
    onStatusChange,
    resolvedExitCode,
    resolvedFinishedAt,
    resolvedStatus,
    tab.fallbackExitCode,
    tab.fallbackStatus,
    tab.finishedAt,
    tab.id,
  ])
}

/** 解析单个命令观察标签的实时状态、命令文本、退出码、耗时与可用终止方式，并同步写回标签终态。 */
export function useResolvedWatchMetadata(
  tab: CommandWatchTab,
  liveJob: DesktopJobSummary | null,
  onStatusChange?: (
    tabId: string,
    status: DesktopJobStatus,
    finishedAt?: number,
    exitCode?: number,
  ) => void,
): ResolvedCommandWatchMetadata {
  const acpSession = useOptionalAcpSession(tab.source === 'acp' ? (tab.acpSessionId ?? null) : null)
  const acpToolRecord = useMemo(() => findAcpToolRecord(tab, acpSession), [acpSession, tab])
  const acpTool = acpToolRecord?.model ?? null
  const resolvedTerminalId = tab.terminalId ?? acpToolRecord?.item.terminalId
  const acpTerminal =
    resolvedTerminalId !== undefined ? acpSession?.terminals?.[resolvedTerminalId] : undefined
  const acpTerminalOutputRev =
    resolvedTerminalId !== undefined
      ? (acpSession?.terminalOutputRevisions?.[resolvedTerminalId] ?? 0)
      : 0

  const resolvedStatus = resolveCommandWatchStatus({
    liveJob,
    acpTerminal,
    acpTool,
    fallbackStatus: tab.fallbackStatus,
  })
  const isRunning = isActiveJobStatus(resolvedStatus)
  const resolvedExitCode =
    liveJob?.exitCode ?? acpTerminal?.exitCode ?? acpTool?.exitCode ?? tab.fallbackExitCode
  const startedAt =
    liveJob?.startedAt ??
    acpTerminal?.startedAt ??
    acpToolRecord?.item.startedAt ??
    acpToolRecord?.item.updatedAt ??
    tab.startedAt
  let resolvedFinishedAt: number | undefined = liveJob?.finishedAt ?? acpTerminal?.finishedAt
  if (resolvedFinishedAt === undefined && !isRunning) {
    resolvedFinishedAt =
      acpToolRecord?.item.durationMs !== undefined
        ? startedAt + acpToolRecord.item.durationMs
        : (acpToolRecord?.item.updatedAt ?? tab.finishedAt ?? startedAt)
  }

  useSyncWatchTabStatus({
    tab,
    hasLiveSource: liveJob !== null || acpTerminal !== undefined || acpToolRecord !== null,
    isRunning,
    resolvedStatus,
    resolvedFinishedAt,
    resolvedExitCode,
    onStatusChange,
  })

  const killMode = resolveCommandWatchKillMode({
    tab,
    liveJob,
    isRunning,
    resolvedTerminalId,
    acpTerminalStatus: acpTerminal?.status,
    acpSessionStatus: acpSession?.summary.status,
  })

  return {
    resolvedStatus,
    resolvedCommand: acpTerminal?.command ?? acpTool?.command ?? liveJob?.label ?? tab.command,
    resolvedCwd: acpTerminal?.cwd ?? acpTool?.commandCwd ?? tab.cwd,
    resolvedExitCode,
    resolvedOutput: acpTool?.outputText ?? tab.fallbackOutput ?? null,
    resolvedTerminalId,
    acpTerminalOutputRev,
    isRunning,
    killMode,
    startedAt,
    finishedAt: resolvedFinishedAt,
  }
}
