/**
 * 子代理观察标签页状态容器：运行在 renderer。
 * 管理已打开的子代理实时观察标签页（支持原生子代理、跨引擎编排子代理与 ACP 内部子代理），
 * 并向 `WorkspaceTabsProvider` 发布 `subagentWatchGroup` 参与顶栏混排与左右分屏；
 * 关闭观察标签仅释放前端视图，绝不中断后台子代理任务。
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import {
  useWorkspaceTabs,
  type SubagentWatchTabGroup,
} from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import { resolveAdjacentItemAfterClose } from '../workspace-tabs/tab-order.ts'
import type { UnifiedSubagentSummary } from './subagent-extractor.ts'
import {
  SessionSubagentsContext,
  SubagentWatchContext,
  type OpenSubagentWatchRequest,
  type SubagentWatchContextValue,
} from './subagent-watch-context.ts'
import { SubagentWatchView, type SubagentWatchTab } from './SubagentWatchView.tsx'
import { useActiveSessionSubagents } from './useSessionSubagents.ts'

export {
  useOptionalSessionSubagents,
  useOptionalSubagentWatch,
  type OpenSubagentWatchRequest,
  type SubagentWatchContextValue,
} from './subagent-watch-context.ts'

const MAX_SUBAGENT_WATCH_TABS = 12

function summarizeTabTitle(title: string): string {
  const clean = title.replace(/\s+/gu, ' ').trim()
  if (!clean) return '子代理观察'
  return clean.length > 24 ? `${clean.slice(0, 24)}…` : clean
}

function toWatchTab(
  summary: UnifiedSubagentSummary,
  existing: SubagentWatchTab | undefined,
  fallbackProjectId: string,
): SubagentWatchTab {
  const projectId =
    summary.projectId && summary.projectId !== 'unassigned'
      ? summary.projectId
      : (existing?.projectId ?? fallbackProjectId)
  let endedAt = summary.endedAt
  if (endedAt === undefined && summary.status !== 'running') {
    endedAt = existing?.endedAt
  }
  const outputText = summary.outputText !== undefined ? summary.outputText : existing?.outputText
  const mode = summary.mode ?? existing?.mode
  return {
    id: summary.id,
    source: summary.source,
    ...(mode ? { mode } : {}),
    projectId,
    ...((summary.projectCwd ?? existing?.projectCwd)
      ? { projectCwd: summary.projectCwd ?? existing?.projectCwd }
      : {}),
    title: summary.title || existing?.title || '子代理观察',
    engineLabel: summary.engineLabel || existing?.engineLabel || '子代理',
    modelLabel: summary.modelLabel || existing?.modelLabel || '默认模型',
    ...((summary.agentType ?? existing?.agentType)
      ? { agentType: summary.agentType ?? existing?.agentType }
      : {}),
    ...((summary.workspaceMode ?? existing?.workspaceMode)
      ? { workspaceMode: summary.workspaceMode ?? existing?.workspaceMode }
      : {}),
    status: summary.status,
    startedAt: summary.startedAt || existing?.startedAt || Date.now(),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...((summary.prompt ?? existing?.prompt) ? { prompt: summary.prompt ?? existing?.prompt } : {}),
    ...(outputText === undefined ? {} : { outputText }),
    ...((summary.parentSessionId ?? existing?.parentSessionId)
      ? { parentSessionId: summary.parentSessionId ?? existing?.parentSessionId }
      : {}),
    ...((summary.childSessionId ?? existing?.childSessionId)
      ? { childSessionId: summary.childSessionId ?? existing?.childSessionId }
      : {}),
    ...((summary.runId ?? existing?.runId) ? { runId: summary.runId ?? existing?.runId } : {}),
    ...((summary.acpSessionId ?? existing?.acpSessionId)
      ? { acpSessionId: summary.acpSessionId ?? existing?.acpSessionId }
      : {}),
    ...((summary.toolCallId ?? existing?.toolCallId)
      ? { toolCallId: summary.toolCallId ?? existing?.toolCallId }
      : {}),
    ...((summary.conversationId ?? existing?.conversationId)
      ? { conversationId: summary.conversationId ?? existing?.conversationId }
      : {}),
    ...((summary.depth ?? existing?.depth) ? { depth: summary.depth ?? existing?.depth } : {}),
  }
}

interface SubagentWatchTabPatch {
  readonly status?: SubagentWatchTab['status'] | undefined
  readonly mode?: SubagentWatchTab['mode'] | undefined
  readonly endedAt?: number | undefined
  readonly modelLabel?: string | undefined
  readonly title?: string | undefined
}

function applyTabPatch(
  tabs: readonly SubagentWatchTab[],
  id: string,
  patch: SubagentWatchTabPatch,
): readonly SubagentWatchTab[] {
  let changed = false
  const next: SubagentWatchTab[] = []
  for (const tab of tabs) {
    if (tab.id !== id) {
      next.push(tab)
      continue
    }
    const nextStatus = patch.status ?? tab.status
    const nextMode = patch.mode ?? tab.mode
    const nextEndedAt = 'endedAt' in patch ? patch.endedAt : tab.endedAt
    const nextModelLabel = patch.modelLabel ?? tab.modelLabel
    const nextTitle = patch.title ?? tab.title
    if (
      tab.status === nextStatus &&
      tab.mode === nextMode &&
      tab.endedAt === nextEndedAt &&
      tab.modelLabel === nextModelLabel &&
      tab.title === nextTitle
    ) {
      next.push(tab)
      continue
    }
    changed = true
    next.push({
      ...tab,
      status: nextStatus,
      ...(nextMode ? { mode: nextMode } : {}),
      ...(nextEndedAt === undefined ? {} : { endedAt: nextEndedAt }),
      modelLabel: nextModelLabel,
      title: nextTitle,
    })
  }
  return changed ? next : tabs
}

/** 挂载子代理观察 Provider 并向顶栏工作标签系统发布 `subagentWatchGroup`。 */
export function SubagentWatchProvider({ children }: { readonly children: ReactNode }) {
  const store = useWorkspaceStore()
  const workspaceTabs = useWorkspaceTabs()
  const publishSubagentWatchGroup = workspaceTabs?.publishSubagentWatchGroup
  const workspaceTabsRef = useRef(workspaceTabs)
  workspaceTabsRef.current = workspaceTabs
  const [watchTabs, setWatchTabs] = useState<readonly SubagentWatchTab[]>([])
  const [activeWatchId, setActiveWatchId] = useState<string | null>(null)
  const watchTabsRef = useRef(watchTabs)
  watchTabsRef.current = watchTabs

  const openSubagentTab = useCallback(
    (request: OpenSubagentWatchRequest): string => {
      const id = request.summary.id
      const existing = watchTabsRef.current.find(tab => tab.id === id)
      const fallbackProjectId = store.selectedProject()?.id ?? 'unassigned'
      const nextTab = toWatchTab(request.summary, existing, fallbackProjectId)
      setWatchTabs(current => {
        const replaced = current.some(item => item.id === id)
          ? current.map(item => (item.id === id ? nextTab : item))
          : [...current.slice(-(MAX_SUBAGENT_WATCH_TABS - 1)), nextTab]
        watchTabsRef.current = replaced
        return replaced
      })
      setActiveWatchId(id)
      const fullWorkTabId = `subagent:${id}`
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
      store.setView('subagent-watch')
      tabsApi?.focus(fullWorkTabId)
      return id
    },
    [store],
  )

  const closeSubagentTab = useCallback((id: string) => {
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
    workspaceTabsRef.current?.removeTab(`subagent:${id}`)
  }, [])

  const syncTabMeta = useCallback((id: string, patch: SubagentWatchTabPatch) => {
    setWatchTabs(current => {
      const next = applyTabPatch(current, id, patch)
      if (next !== current) watchTabsRef.current = next
      return next
    })
  }, [])

  const group = useMemo<SubagentWatchTabGroup | null>(() => {
    if (watchTabs.length === 0) return null
    return {
      activeId: activeWatchId,
      tabs: watchTabs.map(tab => ({
        id: tab.id,
        projectId: tab.projectId,
        title: summarizeTabTitle(tab.title),
        description: `${tab.title} · ${tab.modelLabel}`,
        running: tab.status === 'running',
      })),
      select: id => {
        setActiveWatchId(id)
      },
      close: closeSubagentTab,
      render: (id, visible) => {
        const tab = watchTabsRef.current.find(item => item.id === id)
        if (tab === undefined) return null
        return <SubagentWatchView tab={tab} visible={visible} onSyncTab={syncTabMeta} />
      },
    }
  }, [activeWatchId, closeSubagentTab, syncTabMeta, watchTabs])

  useLayoutEffect(() => {
    publishSubagentWatchGroup?.(group)
  }, [group, publishSubagentWatchGroup])

  useLayoutEffect(
    () => () => {
      publishSubagentWatchGroup?.(null)
    },
    [publishSubagentWatchGroup],
  )

  const activeWatchTab = useMemo(
    () => watchTabs.find(item => item.id === activeWatchId) ?? null,
    [activeWatchId, watchTabs],
  )
  const sessionSubagents = useActiveSessionSubagents(activeWatchTab)

  const value = useMemo<SubagentWatchContextValue>(
    () => ({
      watchTabs,
      activeWatchId,
      openSubagentTab,
      closeSubagentTab,
    }),
    [activeWatchId, closeSubagentTab, openSubagentTab, watchTabs],
  )

  return (
    <SubagentWatchContext.Provider value={value}>
      <SessionSubagentsContext.Provider value={sessionSubagents}>
        {children}
      </SessionSubagentsContext.Provider>
    </SubagentWatchContext.Provider>
  )
}
