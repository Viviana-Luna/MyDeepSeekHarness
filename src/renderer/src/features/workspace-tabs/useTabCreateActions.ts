/**
 * 工作标签新建与平铺总览共享动作 Hook：
 * 集中计算新聊天、新终端、新浏览器的可用态与目标工作区，供左上角窗口菜单与顶栏快捷键/应用菜单复用。
 * 运行在 renderer；仅读取工作区和标签 Provider 快照，不持有额外副作用资源。
 */
import { useCallback, useMemo } from 'react'
import { DESKTOP_TERMINAL_LIMITS } from '../../../../shared/terminal.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { useProjectWorkspace } from '../project-workspace/ProjectWorkspaceProvider.tsx'
import { useWorkspaceTabs } from './WorkspaceTabsProvider.tsx'
import { resolveWorkTabGroups, useWorkTabs } from './useWorkTabs.ts'

/** 支持新建的工作标签类型。 */
export type CreatableWorkTabKind = 'session' | 'terminal' | 'browser'

/** 单条新建工作标签菜单项元数据。 */
export interface CreatableWorkTabItem {
  readonly key: CreatableWorkTabKind
  readonly label: string
  readonly disabled: boolean
}

/** 共享工作标签动作集合。 */
export interface WorkspaceTabActions {
  readonly items: readonly CreatableWorkTabItem[]
  readonly tabCount: number
  readonly createTab: (kind: CreatableWorkTabKind) => void
  readonly openOverview: () => void
}

function buildCreatableTabItems(options: {
  readonly creatingSession: boolean
  readonly hostReady: boolean
  readonly hasTerminalOwner: boolean
  readonly terminalCount: number
  readonly browserCount: number
}): readonly CreatableWorkTabItem[] {
  return [
    {
      key: 'session',
      label: '新聊天',
      disabled: options.creatingSession || !options.hostReady,
    },
    {
      key: 'terminal',
      label: '新终端',
      disabled:
        !options.hasTerminalOwner || options.terminalCount >= DESKTOP_TERMINAL_LIMITS.maxTerminals,
    },
    {
      key: 'browser',
      label: '新浏览器',
      disabled: options.browserCount >= 12,
    },
  ]
}

function resolveTerminalOwner<T extends { readonly id: string; readonly projectAccessId?: string }>(
  projects: readonly T[],
  activeGroupId: string | undefined,
  selectedProject: T | undefined,
): T | undefined {
  return (
    (activeGroupId !== undefined && activeGroupId !== 'unassigned'
      ? projects.find(item => item.id === activeGroupId)
      : undefined) ??
    selectedProject ??
    projects.find(item => item.projectAccessId !== undefined)
  )
}

function dispatchTabCreation(options: {
  readonly kind: CreatableWorkTabKind
  readonly snapshot: ReturnType<typeof useWorkspaceSnapshot>
  readonly store: ReturnType<typeof useWorkspaceStore>
  readonly workspace: ReturnType<typeof useProjectWorkspace>
  readonly terminalTabs: ReturnType<typeof useWorkspaceTabs>
  readonly activeGroupId: string | undefined
  readonly terminalAccessId: string | undefined
  readonly terminalCount: number
  readonly browserCount: number
  readonly hostReady: boolean
  readonly projectId: string | undefined
}): void {
  const {
    kind,
    snapshot,
    store,
    workspace,
    terminalTabs,
    activeGroupId,
    terminalAccessId,
    terminalCount,
    browserCount,
    hostReady,
    projectId,
  } = options
  if (kind === 'session') {
    if (snapshot.creatingSession || !hostReady) return
    const targetProjectId =
      activeGroupId === 'unassigned'
        ? undefined
        : (activeGroupId ?? snapshot.selectedProjectId ?? undefined)
    if (workspace.createSession !== undefined) workspace.createSession(targetProjectId)
    else void store.createSession(targetProjectId)
    return
  }
  if (kind === 'terminal') {
    if (terminalAccessId === undefined || terminalCount >= DESKTOP_TERMINAL_LIMITS.maxTerminals) {
      return
    }
    terminalTabs?.selectTerminalProject(terminalAccessId)
    terminalTabs?.terminalGroups
      ?.find(item => item.projectAccessId === terminalAccessId)
      ?.create?.()
    store.setView('terminal')
    return
  }
  if (browserCount >= 12) return
  const browserProjectId =
    activeGroupId !== undefined && activeGroupId !== 'unassigned'
      ? activeGroupId
      : (projectId ?? snapshot.projects[0]?.id ?? 'unassigned')
  terminalTabs?.openBrowser(browserProjectId)
  store.setView('browser')
}

/** 计算当前活动工作区下的新建标签条目、创建动作与标签总览入口。 */
export function useTabCreateActions(): WorkspaceTabActions {
  const snapshot = useWorkspaceSnapshot()
  const store = useWorkspaceStore()
  const workspace = useProjectWorkspace()
  const terminalTabs = useWorkspaceTabs()
  const resources = useWorkTabs()
  const project = store.selectedProject?.()
  const allSpaces = snapshot.workProject
    ? [snapshot.workProject, ...(snapshot.projects ?? [])]
    : (snapshot.projects ?? [])
  const { activeGroup } = resolveWorkTabGroups(resources, allSpaces, project?.id)
  const activeGroupId = activeGroup?.id
  const terminalOwner = resolveTerminalOwner(allSpaces, activeGroupId, project)

  const terminalCount =
    terminalTabs?.terminalGroups?.reduce((count, group) => count + group.tabs.length, 0) ?? 0
  const browserCount = terminalTabs?.browserTabs?.length ?? 0
  const hostReady = snapshot.hostStatus?.kind === 'ready'
  const terminalAccessId = terminalOwner?.projectAccessId

  const items = useMemo<readonly CreatableWorkTabItem[]>(
    () =>
      buildCreatableTabItems({
        creatingSession: snapshot.creatingSession,
        hostReady,
        hasTerminalOwner: Boolean(terminalAccessId),
        terminalCount,
        browserCount,
      }),
    [browserCount, hostReady, snapshot.creatingSession, terminalAccessId, terminalCount],
  )

  const createTab = useCallback(
    (kind: CreatableWorkTabKind) => {
      dispatchTabCreation({
        kind,
        snapshot,
        store,
        workspace,
        terminalTabs,
        activeGroupId,
        terminalAccessId,
        terminalCount,
        browserCount,
        hostReady,
        projectId: project?.id,
      })
    },
    [
      activeGroupId,
      browserCount,
      hostReady,
      project?.id,
      snapshot,
      store,
      terminalAccessId,
      terminalCount,
      terminalTabs,
      workspace,
    ],
  )

  const openOverview = useCallback(() => {
    terminalTabs?.openOverview()
  }, [terminalTabs])

  return { items, tabCount: resources.length, createTab, openOverview }
}
