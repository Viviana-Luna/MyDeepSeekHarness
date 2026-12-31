/**
 * 命令与后台任务观察状态容器：运行在 renderer。
 * 订阅主进程转发的全局 `jobs` 生命周期与输出通知，管理只读观察终端标签页的复用与聚焦，
 * 并将其发布至 `WorkspaceTabsProvider` 参与顶栏混排和左右分屏；关闭观察标签仅释放前端视图，绝不中断后台任务。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  isActiveJobStatus,
  parseDesktopJobStreamEvent,
  parseDesktopJobSummary,
  type DesktopJobStatus,
  type DesktopJobSummary,
} from '../../../../shared/command-jobs.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import {
  useWorkspaceTabs,
  type CommandWatchTabGroup,
} from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import { resolveAdjacentItemAfterClose } from '../workspace-tabs/tab-order.ts'
import { CommandWatchView, type CommandWatchTab } from './CommandWatchView.tsx'

/** 打开命令观察标签的输入请求。 */
export interface OpenCommandWatchRequest {
  readonly source: 'native' | 'acp' | 'job'
  readonly projectId?: string | undefined
  readonly projectAccessId?: string | undefined
  readonly projectName?: string | undefined
  readonly sessionId?: string | undefined
  readonly acpSessionId?: string | undefined
  readonly callId?: string | undefined
  readonly terminalId?: string | undefined
  readonly jobId?: string | undefined
  readonly command: string
  readonly cwd?: string | undefined
  readonly fallbackOutput?: string | null | undefined
  readonly fallbackStatus?: DesktopJobStatus | undefined
  readonly fallbackExitCode?: number | undefined
  readonly startedAt?: number | undefined
  readonly finishedAt?: number | undefined
  readonly besideCurrent?: boolean | undefined
}

/** 命令观测上下文暴露的只读快照与动作。 */
export interface CommandWatchContextValue {
  readonly jobs: readonly DesktopJobSummary[]
  readonly watchTabs: readonly CommandWatchTab[]
  readonly activeWatchId: string | null
  findJobForCall(
    sessionId: string | null | undefined,
    callId: string | undefined,
  ): DesktopJobSummary | null
  openWatchTab(request: OpenCommandWatchRequest): string
  closeWatchTab(id: string): void
  killJob(jobId: string): Promise<void>
}

const CommandWatchContext = createContext<CommandWatchContextValue | null>(null)
const MAX_WATCH_TABS = 12

function buildWatchTabId(request: OpenCommandWatchRequest, matchedJobId?: string): string {
  if (request.source === 'acp' && request.acpSessionId && request.callId) {
    return `acp:${request.acpSessionId}:${request.callId}`
  }
  if (request.source === 'acp' && request.acpSessionId && request.terminalId) {
    return `acp-term:${request.acpSessionId}:${request.terminalId}`
  }
  if (request.callId) {
    return `native:${request.sessionId ?? 'session'}:${request.callId}`
  }
  const effectiveJobId = matchedJobId ?? request.jobId
  if (effectiveJobId) return `job:${effectiveJobId}`
  return `cmd:${crypto.randomUUID()}`
}

function summarizeCommandTitle(command: string): string {
  const firstLine = command
    .split(/\r?\n/u)
    .map(line => line.trim())
    .find(line => line.length > 0)
  if (!firstLine) return '命令观察'
  return firstLine.length > 26 ? `${firstLine.slice(0, 26)}…` : firstLine
}

function findMatchingLiveJob(
  jobs: readonly DesktopJobSummary[],
  tab: Pick<CommandWatchTab, 'jobId' | 'callId' | 'sessionId'>,
): DesktopJobSummary | null {
  if (tab.jobId !== undefined) {
    const byId = jobs.find(job => job.id === tab.jobId)
    if (byId !== undefined) return byId
  }
  if (tab.callId !== undefined) {
    return (
      jobs.find(
        job =>
          (job.callId === tab.callId || job.rootCallId === tab.callId) &&
          (tab.sessionId === undefined || job.owner === undefined || job.owner === tab.sessionId),
      ) ?? null
    )
  }
  return null
}

function buildNextWatchTab(options: {
  readonly id: string
  readonly request: OpenCommandWatchRequest
  readonly existing: CommandWatchTab | undefined
  readonly matchedJob: DesktopJobSummary | null
  readonly fallbackProject: {
    readonly id: string
    readonly projectAccessId?: string
    readonly name: string
  } | null
}): CommandWatchTab {
  const { id, request, existing, matchedJob, fallbackProject } = options
  const command = request.command || matchedJob?.label || existing?.command || '终端命令'
  const jobId = matchedJob?.id ?? request.jobId ?? existing?.jobId
  const terminalId = request.terminalId ?? existing?.terminalId
  const fallbackOutput =
    request.fallbackOutput !== undefined ? request.fallbackOutput : existing?.fallbackOutput
  const fallbackStatus = request.fallbackStatus ?? existing?.fallbackStatus
  const fallbackExitCode = request.fallbackExitCode ?? existing?.fallbackExitCode
  const finishedAt = matchedJob?.finishedAt ?? request.finishedAt ?? existing?.finishedAt
  const projectAccessId =
    request.projectAccessId ?? existing?.projectAccessId ?? fallbackProject?.projectAccessId
  const projectName = request.projectName ?? existing?.projectName ?? fallbackProject?.name
  return {
    id,
    source: request.source,
    projectId: request.projectId ?? existing?.projectId ?? fallbackProject?.id ?? 'unassigned',
    ...(projectAccessId === undefined ? {} : { projectAccessId }),
    ...(projectName === undefined ? {} : { projectName }),
    ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
    ...(request.acpSessionId === undefined ? {} : { acpSessionId: request.acpSessionId }),
    ...(request.callId === undefined ? {} : { callId: request.callId }),
    ...(terminalId === undefined ? {} : { terminalId }),
    ...(jobId === undefined ? {} : { jobId }),
    command,
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    title: summarizeCommandTitle(command),
    ...(fallbackOutput === undefined ? {} : { fallbackOutput }),
    ...(fallbackStatus === undefined ? {} : { fallbackStatus }),
    ...(fallbackExitCode === undefined ? {} : { fallbackExitCode }),
    startedAt: matchedJob?.startedAt ?? request.startedAt ?? existing?.startedAt ?? Date.now(),
    ...(finishedAt === undefined ? {} : { finishedAt }),
  }
}

function useJobsSubscription() {
  const [jobs, setJobs] = useState<readonly DesktopJobSummary[]>([])
  const [outputRevisions, setOutputRevisions] = useState<Readonly<Record<string, number>>>({})

  useEffect(() => {
    const api = window.dshDesktop?.jobs
    if (api === undefined) return
    let active = true
    void api
      .list()
      .then(items => {
        if (!active || !Array.isArray(items)) return
        const parsed = items
          .map(parseDesktopJobSummary)
          .filter((item): item is DesktopJobSummary => item !== null)
        setJobs(parsed)
      })
      .catch(() => undefined)

    const unlisten = api.onEvent(raw => {
      const event = parseDesktopJobStreamEvent(raw)
      if (event === null) return
      if (event.type === 'snapshot') {
        setJobs(event.jobs)
        return
      }
      if (event.type === 'upsert') {
        setJobs(current => {
          const rest = current.filter(item => item.id !== event.job.id)
          return [event.job, ...rest].toSorted((a, b) => b.startedAt - a.startedAt)
        })
        return
      }
      if (event.type === 'removed') {
        setJobs(current => current.filter(item => item.id !== event.id))
        return
      }
      setOutputRevisions(current => ({
        ...current,
        [event.id]: (current[event.id] ?? 0) + 1,
      }))
    })
    return () => {
      active = false
      unlisten()
    }
  }, [])

  return { jobs, outputRevisions }
}

function usePublishCommandWatchTabs(options: {
  readonly publishCommandWatchGroup: ((group: CommandWatchTabGroup | null) => void) | undefined
  readonly activeWatchId: string | null
  readonly watchTabs: readonly CommandWatchTab[]
  readonly watchTabsRef: React.RefObject<readonly CommandWatchTab[]>
  readonly jobs: readonly DesktopJobSummary[]
  readonly outputRevisions: Readonly<Record<string, number>>
  readonly setActiveWatchId: (id: string | null) => void
  readonly closeWatchTab: (id: string) => void
  readonly killJob: (jobId: string) => Promise<void>
  readonly rerunCommand: (tab: CommandWatchTab) => void
  readonly syncTabStatus: (
    id: string,
    status: DesktopJobStatus,
    finishedAt?: number,
    exitCode?: number,
  ) => void
}) {
  const {
    publishCommandWatchGroup,
    activeWatchId,
    watchTabs,
    watchTabsRef,
    jobs,
    outputRevisions,
    setActiveWatchId,
    closeWatchTab,
    killJob,
    rerunCommand,
    syncTabStatus,
  } = options
  const commandWatchGroup = useMemo<CommandWatchTabGroup | null>(() => {
    if (watchTabs.length === 0) return null
    return {
      activeId: activeWatchId,
      tabs: watchTabs.map(tab => {
        const live = findMatchingLiveJob(jobs, tab)
        const running =
          live !== null ? isActiveJobStatus(live.status) : tab.fallbackStatus === 'running'
        return {
          id: tab.id,
          projectId: tab.projectId,
          title: tab.title,
          description: tab.command,
          running,
        }
      }),
      select: id => {
        setActiveWatchId(id)
      },
      close: closeWatchTab,
      render: (id, visible) => {
        const tab = watchTabsRef.current.find(item => item.id === id)
        if (tab === undefined) return null
        const live = findMatchingLiveJob(jobs, tab)
        const revKey = live?.id ?? tab.jobId
        const rev = revKey === undefined ? 0 : (outputRevisions[revKey] ?? 0)
        return (
          <CommandWatchView
            tab={tab}
            liveJob={live}
            outputRevision={rev}
            visible={visible}
            onKillJob={killJob}
            onRerunCommand={rerunCommand}
            onStatusChange={syncTabStatus}
          />
        )
      },
    }
  }, [
    activeWatchId,
    closeWatchTab,
    jobs,
    killJob,
    outputRevisions,
    rerunCommand,
    setActiveWatchId,
    syncTabStatus,
    watchTabs,
    watchTabsRef,
  ])

  useLayoutEffect(() => {
    publishCommandWatchGroup?.(commandWatchGroup)
  }, [commandWatchGroup, publishCommandWatchGroup])

  useLayoutEffect(
    () => () => {
      publishCommandWatchGroup?.(null)
    },
    [publishCommandWatchGroup],
  )
}

function applyWatchTabStatus(
  tabs: readonly CommandWatchTab[],
  patch: {
    readonly id: string
    readonly status: DesktopJobStatus
    readonly finishedAt?: number | undefined
    readonly exitCode?: number | undefined
  },
): readonly CommandWatchTab[] {
  const { id, status, finishedAt, exitCode } = patch
  let changed = false
  const next: CommandWatchTab[] = []
  for (const tab of tabs) {
    if (
      tab.id !== id ||
      (tab.fallbackStatus === status &&
        tab.finishedAt === finishedAt &&
        tab.fallbackExitCode === exitCode)
    ) {
      next.push(tab)
      continue
    }
    changed = true
    next.push({
      ...tab,
      fallbackStatus: status,
      ...(finishedAt === undefined ? {} : { finishedAt }),
      ...(exitCode === undefined ? {} : { fallbackExitCode: exitCode }),
    })
  }
  return changed ? next : tabs
}

/** 挂载命令与后台任务观测 Provider 并向工作台标签系统发布观察标签组。 */
export function CommandWatchProvider({ children }: { readonly children: ReactNode }) {
  const store = useWorkspaceStore()
  const workspaceTabs = useWorkspaceTabs()
  const publishCommandWatchGroup = workspaceTabs?.publishCommandWatchGroup
  const workspaceTabsRef = useRef(workspaceTabs)
  workspaceTabsRef.current = workspaceTabs
  const { jobs, outputRevisions } = useJobsSubscription()
  const [watchTabs, setWatchTabs] = useState<readonly CommandWatchTab[]>([])
  const [activeWatchId, setActiveWatchId] = useState<string | null>(null)
  const jobsRef = useRef(jobs)
  jobsRef.current = jobs
  const watchTabsRef = useRef(watchTabs)
  watchTabsRef.current = watchTabs

  const findJobForCall = useCallback(
    (
      sessionId: string | null | undefined,
      callId: string | undefined,
    ): DesktopJobSummary | null => {
      if (!callId) return null
      return (
        jobsRef.current.find(
          job =>
            (job.callId === callId || job.rootCallId === callId) &&
            (sessionId === undefined ||
              sessionId === null ||
              job.owner === undefined ||
              job.owner === sessionId),
        ) ?? null
      )
    },
    [],
  )

  const openWatchTab = useCallback(
    (request: OpenCommandWatchRequest): string => {
      const matchedJob =
        (request.jobId ? jobsRef.current.find(job => job.id === request.jobId) : undefined) ??
        findJobForCall(request.sessionId, request.callId)
      const id = buildWatchTabId(request, matchedJob?.id)
      const existing = watchTabsRef.current.find(tab => tab.id === id)
      const snapshotProjects = store.getSnapshot().projects ?? []
      const requestedProject =
        request.projectId && request.projectId !== 'unassigned'
          ? snapshotProjects.find(item => item.id === request.projectId)
          : undefined
      const selectedProject = requestedProject ?? store.selectedProject()
      const nextTab = buildNextWatchTab({
        id,
        request,
        existing,
        matchedJob,
        fallbackProject: selectedProject ?? null,
      })
      setWatchTabs(current => {
        const replaced = current.some(item => item.id === id)
          ? current.map(item => (item.id === id ? nextTab : item))
          : [...current.slice(-(MAX_WATCH_TABS - 1)), nextTab]
        watchTabsRef.current = replaced
        return replaced
      })
      setActiveWatchId(id)
      const fullWorkTabId = `watch:${id}`
      const tabsApi = workspaceTabsRef.current
      const beside = tabsApi?.focusedTabId ?? null
      if (
        request.besideCurrent === true &&
        tabsApi !== null &&
        beside !== null &&
        beside !== fullWorkTabId &&
        tabsApi.splitTab(fullWorkTabId, beside, 'right')
      ) {
        return id
      }
      store.setView('command-watch')
      tabsApi?.focus(fullWorkTabId)
      return id
    },
    [findJobForCall, store],
  )

  const closeWatchTab = useCallback((id: string) => {
    // 关闭观察标签仅释放前端视图，绝对不向后台发送 kill 指令。
    const closing = watchTabsRef.current.find(item => item.id === id)
    const sameProjectBefore =
      closing === undefined
        ? []
        : watchTabsRef.current.filter(item => item.projectId === closing.projectId)
    const closedIndex = sameProjectBefore.findIndex(item => item.id === id)
    const nextSameProject = resolveAdjacentItemAfterClose(sameProjectBefore, closedIndex)
    const remaining = watchTabsRef.current.filter(item => item.id !== id)
    watchTabsRef.current = remaining
    setWatchTabs(remaining)
    setActiveWatchId(current => (current === id ? (nextSameProject?.id ?? null) : current))
    workspaceTabsRef.current?.removeTab(`watch:${id}`)
  }, [])

  const killJob = useCallback(async (jobId: string) => {
    await window.dshDesktop?.jobs?.kill(jobId, '用户在终端观察标签中确认停止')
  }, [])

  const rerunCommand = useCallback(
    (tab: CommandWatchTab) => {
      if (tab.projectAccessId === undefined || tab.command.trim() === '') return
      const tabsApi = workspaceTabsRef.current
      tabsApi?.requestTerminalCommand({
        projectAccessId: tab.projectAccessId,
        projectName: tab.projectName ?? '当前项目',
        command: tab.command,
      })
      tabsApi?.selectTerminalProject(tab.projectAccessId)
      store.setView('terminal')
    },
    [store],
  )

  const syncTabStatus = useCallback(
    (id: string, status: DesktopJobStatus, finishedAt?: number, exitCode?: number) => {
      setWatchTabs(current => {
        const next = applyWatchTabStatus(current, { id, status, finishedAt, exitCode })
        if (next !== current) watchTabsRef.current = next
        return next
      })
    },
    [],
  )

  usePublishCommandWatchTabs({
    publishCommandWatchGroup,
    activeWatchId,
    watchTabs,
    watchTabsRef,
    jobs,
    outputRevisions,
    setActiveWatchId,
    closeWatchTab,
    killJob,
    rerunCommand,
    syncTabStatus,
  })

  const value = useMemo<CommandWatchContextValue>(
    () => ({
      jobs,
      watchTabs,
      activeWatchId,
      findJobForCall,
      openWatchTab,
      closeWatchTab,
      killJob,
    }),
    [activeWatchId, closeWatchTab, findJobForCall, jobs, killJob, openWatchTab, watchTabs],
  )

  return <CommandWatchContext.Provider value={value}>{children}</CommandWatchContext.Provider>
}

/** 在可能脱离 CommandWatchProvider 的单元测试或独立视图中安全读取命令观测上下文。 */
export function useOptionalCommandWatch(): CommandWatchContextValue | null {
  return useContext(CommandWatchContext)
}
