/**
 * 内置浏览器自动化标签同步桥：监听主进程 `mydsh:browser:changed` 事件并同步到工作台顶栏标签。
 * 当 AI 在主进程打开或操控内置浏览器标签时，按触发会话解析真实所属空间（Work 或代码项目）登记标签页，
 * 仅在当前正处于同一空间且未切到其他会话时尝试并排展示，避免后台任务或跨空间事件抢占标签并强行分屏。
 */
import { useEffect, useRef } from 'react'
import type { BrowserState } from '../../../../shared/browser.ts'
import { sessionsForProject } from '../../domain/project.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { useWorkspaceTabs, type WorkTab } from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import { useWorkTabs } from '../workspace-tabs/useWorkTabs.ts'

const ACP_BRIDGE_PREFIX = 'acp-bridge:'

interface SyncContextSnapshot {
  tabs: ReturnType<typeof useWorkspaceTabs>
  store: ReturnType<typeof useWorkspaceStore>
  snapshot: ReturnType<typeof useWorkspaceSnapshot>
  workTabs: readonly WorkTab[]
}

interface AutomationOwner {
  readonly projectId: string | null
  readonly workTabId: string
}

function resolveTabTitle(value: BrowserState): string {
  const previewName = value.previewPath?.split('/').at(-1) ?? ''
  return value.title || previewName || value.url || '新网页'
}

function resolveCurrentProjectId(
  context: SyncContextSnapshot,
  activeTab: WorkTab | undefined,
): string {
  if (activeTab && activeTab.kind !== 'ssh') return activeTab.projectId
  return context.store.selectedProject()?.id ?? context.snapshot.selectedProjectId ?? 'unassigned'
}

function resolveTargetProjectId(context: SyncContextSnapshot): string {
  return resolveCurrentProjectId(
    context,
    context.workTabs.find(tab => tab.active),
  )
}

function resolveAutomationOwner(
  context: SyncContextSnapshot,
  automatedSessionId: string | undefined,
): AutomationOwner | null {
  if (!automatedSessionId) return null
  if (automatedSessionId.startsWith(ACP_BRIDGE_PREFIX)) {
    const acpId = automatedSessionId.slice(ACP_BRIDGE_PREFIX.length)
    const workTabId = `acp:${acpId}`
    const fromWorkTab = context.workTabs.find(tab => tab.id === workTabId)
    if (fromWorkTab) return { projectId: fromWorkTab.projectId, workTabId }
    const fromGroup = context.tabs?.acpGroup?.tabs.find(item => item.id === acpId)
    return { projectId: fromGroup?.projectId ?? null, workTabId }
  }
  const openSessionTab = context.workTabs.find(
    tab => tab.kind === 'session' && tab.id === automatedSessionId,
  )
  if (openSessionTab) {
    return { projectId: openSessionTab.projectId, workTabId: openSessionTab.id }
  }
  const session = context.snapshot.sessions?.find(item => item.sessionId === automatedSessionId)
  if (!session) return { projectId: null, workTabId: automatedSessionId }
  const projects = context.snapshot.projects ?? []
  const allSpaces = context.snapshot.workProject
    ? [context.snapshot.workProject, ...projects]
    : projects
  const owner = allSpaces.find(space => sessionsForProject([session], space).length > 0)
  return { projectId: owner?.id ?? 'unassigned', workTabId: automatedSessionId }
}

function revealAutomatedTab(input: {
  readonly context: SyncContextSnapshot
  readonly tabId: string
  readonly tabProjectId: string
  readonly ownerWorkTabId: string | null
  readonly revealed: Set<string>
}): void {
  const { context, tabId, tabProjectId, ownerWorkTabId, revealed } = input
  const { tabs, store, workTabs, snapshot } = context
  if (!tabs) return
  const browserWorkId = `browser:${tabId}`
  const activeTab = workTabs.find(tab => tab.active)
  const alreadyVisible =
    activeTab?.id === browserWorkId || Boolean(tabs.split?.includes(browserWorkId))
  if (alreadyVisible) {
    revealed.add(tabId)
    return
  }
  if (revealed.has(tabId)) return
  const currentProjectId = resolveCurrentProjectId(context, activeTab)
  // 跨空间（例如 Work 与 Code 之间）绝不自动切视图或强行与当前项目分屏，保留该标签在原空间顶栏可见即可。
  if (tabProjectId !== currentProjectId) return
  if (
    ownerWorkTabId !== null &&
    activeTab !== undefined &&
    (activeTab.kind === 'session' || activeTab.kind === 'acp') &&
    activeTab.id !== ownerWorkTabId
  ) {
    return
  }
  if (activeTab?.kind === 'browser') {
    revealed.add(tabId)
    tabs.selectBrowser(tabId)
    store.setView('browser')
    return
  }
  if (activeTab && activeTab.id !== browserWorkId) {
    // 优先与当前聊天/工作标签左右并排，同时保持原标签焦点，不打断用户输入或审批卡片交互。
    // 若当前活动标签已在其他分屏组中，不强行抢占视图也不标记已展示，以便取消分屏后仍可自动并排。
    if (tabs.splitTab(browserWorkId, activeTab.id, 'right')) {
      revealed.add(tabId)
      tabs.focus(activeTab.id)
    }
    return
  }
  if (!['conversation', 'trajectory', 'acp', 'browser'].includes(snapshot.activeView)) return
  revealed.add(tabId)
  tabs.selectBrowser(tabId)
  store.setView('browser')
}

/** 挂载在工作台根部的无渲染同步器，负责把主进程 AI 操控的内置浏览器页签同步到前端顶栏与分屏视图。 */
export function BrowserAutomationTabSync() {
  const tabs = useWorkspaceTabs()
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const workTabs = useWorkTabs()
  const contextRef = useRef<SyncContextSnapshot>({ tabs, store, snapshot, workTabs })
  contextRef.current = { tabs, store, snapshot, workTabs }
  const revealedRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    const activeIds = new Set(tabs?.browserTabs.map(tab => tab.id) ?? [])
    for (const id of revealedRef.current) {
      if (!activeIds.has(id)) revealedRef.current.delete(id)
    }
  }, [tabs?.browserTabs])

  useEffect(() => {
    const bridge = window.dshDesktop?.browser
    if (!bridge) return
    return bridge.onChanged(value => {
      const current = contextRef.current
      if (!current.tabs) return
      const tabId = value.tabId ?? 'default'
      if (value.closed) {
        revealedRef.current.delete(tabId)
        current.tabs.removeBrowserTab(tabId)
        return
      }
      const hasPage = Boolean(
        value.automated || value.url || value.loading || value.title || value.previewPath,
      )
      const existingTab = current.tabs.browserTabs.find(tab => tab.id === tabId)
      const exists = existingTab !== undefined
      if (!exists && !hasPage) return
      const title = resolveTabTitle(value)
      if (exists && !value.automated) {
        if (value.title || value.previewPath || value.url) {
          current.tabs.updateBrowser(tabId, title)
        }
        return
      }
      const owner = value.automated
        ? resolveAutomationOwner(current, value.automatedSessionId)
        : null
      const targetProjectId = owner?.projectId ?? resolveTargetProjectId(current)
      // 仅允许把历史未归属（unassigned）页签补录到具体空间，绝不从 Work 或其他项目抢走已有浏览器标签。
      const canPromoteUnassigned =
        value.automated === true &&
        existingTab?.projectId === 'unassigned' &&
        targetProjectId !== 'unassigned'
      const registered = current.tabs.ensureBrowserTab(
        tabId,
        targetProjectId,
        title,
        canPromoteUnassigned,
      )
      const actualProjectId =
        existingTab !== undefined && !canPromoteUnassigned ? existingTab.projectId : targetProjectId
      if (value.automated && registered) {
        revealAutomatedTab({
          context: current,
          tabId,
          tabProjectId: actualProjectId,
          ownerWorkTabId: owner?.workTabId ?? null,
          revealed: revealedRef.current,
        })
      }
    })
  }, [])

  return null
}
