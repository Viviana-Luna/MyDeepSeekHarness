/**
 * 工作区标签协调 Provider：集中维护顶部混排标签顺序、双栏分屏组与焦点、内置浏览器标签、
 * 以及终端 / SSH / ACP / 只读命令观察标签组的导航描述与一次性终端命令请求。
 * 运行在 renderer；仅持有前端导航状态，不直接拥有 PTY 或浏览器原生视图生命周期。
 */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react'
import {
  MAX_WORKSPACE_BROWSER_TABS,
  appendSplitGroup,
  normalizeBrowserBridgeError,
  removeBrowserTabEntry,
  replaceSplitGroupMember,
  resolveNextActiveTerminalProject,
  swapSplitGroupMember,
  upsertBrowserTabEntry,
} from './workspace-tabs-helpers.ts'

/** 单个项目终端标签页的导航与运行状态描述。 */
export interface TerminalTabContribution {
  readonly key: string
  readonly number: number
  readonly title: string
  readonly status: 'starting' | 'running' | 'exited' | 'error'
  readonly description: string
}

/** 单个项目工作区暴露给顶栏与主区的终端标签组。 */
export interface TerminalTabGroup {
  readonly projectAccessId: string
  readonly activeKey: string
  readonly tabs: readonly TerminalTabContribution[]
  select(key: string): void
  close(key: string): void
  create?(): void
  render?(key: string, visible: boolean): ReactNode
}

/** 窗口级 SSH 标签的导航与呈现，由连接工作区负责建立和关闭通道。 */
export interface SshTabGroup {
  readonly activeId: string | null
  readonly busy: boolean
  readonly tabs: readonly { id: string; title: string; description: string }[]
  select(id: string | null): void
  close(id: string): void
  render(id: string, visible: boolean, focused: boolean): ReactNode
}

/** 项目归属的 ACP 会话标签导航与呈现，由 AcpProvider 管理外部 ACP 进程与事件订阅。 */
export interface AcpTabGroup {
  readonly activeId: string | null
  readonly busy: boolean
  readonly tabs: readonly {
    readonly id: string
    readonly projectId: string
    readonly title: string
    readonly description: string
    readonly running: boolean
    readonly unread: boolean
  }[]
  select(id: string | null): void
  close(id: string): void
  create?(): void
  render(id: string, visible: boolean, focused: boolean): ReactNode
}

/** 只读命令观察标签组的导航与呈现，由 CommandWatchProvider 管理，关闭标签绝不终止后台任务。 */
export interface CommandWatchTabGroup {
  readonly activeId: string | null
  readonly tabs: readonly {
    readonly id: string
    readonly projectId: string
    readonly title: string
    readonly description: string
    readonly running: boolean
  }[]
  select(id: string | null): void
  close(id: string): void
  render(id: string, visible: boolean): ReactNode
}

/** 子代理实时观察标签组的导航与呈现，由 SubagentWatchProvider 管理，关闭标签绝不中断子代理。 */
export type SubagentWatchTabGroup = CommandWatchTabGroup

/** 一次性在项目交互终端中重跑命令的请求。 */
export interface TerminalCommandRequest {
  readonly key: number
  readonly projectAccessId: string
  readonly projectName: string
  readonly command: string
}

/** 双标签左右分屏组状态：保存左右成员标识与左侧占比。 */
export interface WorkSplitGroup {
  readonly tabs: readonly [string, string]
  readonly ratio: number
}

/** 工作台内置浏览器标签描述：普通网页仅含标题，本地项目预览额外绑定项目访问标识与路径。 */
export interface BrowserTab {
  id: string
  projectId: string
  title: string
  previewTarget?: {
    readonly projectAccessId: string
    readonly relativePath: string
  }
}

/** 顶栏与工作区面板共用的统一工作标签契约。 */
export interface WorkTab {
  id: string
  kind:
    | 'session'
    | 'file'
    | 'terminal'
    | 'ssh'
    | 'browser'
    | 'diff'
    | 'acp'
    | 'command-watch'
    | 'subagent-watch'
  projectId: string
  title: string
  description: string
  active: boolean
  rawActive?: boolean
  navigate?(): void
  running?: boolean
  unread?: boolean
  preview?: boolean
  dirty?: boolean
  closeLabel?: string
  closeDisabled?: boolean
  select(): void
  close(): void
  pin?: () => void
}

interface BrowserFilePreviewTarget {
  readonly projectId: string
  readonly projectAccessId: string
  readonly relativePath: string
}

interface WorkspaceTabsState {
  readonly error: string | null
  clearError(): void
  readonly browserTabs: readonly BrowserTab[]
  readonly activeBrowserId: string | null
  readonly tabOrder: readonly string[]
  setTabOrder: Dispatch<SetStateAction<readonly string[]>>
  readonly splitGroups: readonly WorkSplitGroup[]
  readonly split: readonly [string, string] | null
  readonly splitRatio: number
  setSplitRatio(ratio: number): void
  readonly focusedTabId: string | null
  focus(id: string | null): void
  splitTab(id: string, beside: string, side: 'left' | 'right'): boolean
  swapSplit(id: string, side: 'left' | 'right'): boolean
  merge(id?: string): void
  removeTab(id: string): void
  replaceSplitTab(fromId: string, toId: string): boolean
  openBrowser(projectId: string): void
  ensureBrowserTab(
    id: string,
    projectId: string,
    title?: string,
    reassignProject?: boolean,
  ): boolean
  removeBrowserTab(id: string): void
  openBrowserFile(target: BrowserFilePreviewTarget): Promise<boolean>
  selectBrowser(id: string): void
  closeBrowser(id: string): Promise<void>
  updateBrowser(id: string, title: string): void
  readonly terminalGroups: readonly TerminalTabGroup[]
  readonly activeTerminalProjectAccessId: string | null
  selectTerminalProject(projectAccessId: string | null): void
  publishTerminalGroup(group: TerminalTabGroup): void
  removeTerminalGroup(projectAccessId: string): void
  readonly sshGroup: SshTabGroup | null
  publishSshGroup(group: SshTabGroup | null): void
  readonly acpGroup: AcpTabGroup | null
  publishAcpGroup(group: AcpTabGroup | null): void
  readonly commandWatchGroup?: CommandWatchTabGroup | null
  publishCommandWatchGroup(group: CommandWatchTabGroup | null): void
  readonly subagentWatchGroup?: SubagentWatchTabGroup | null
  publishSubagentWatchGroup(group: SubagentWatchTabGroup | null): void
  readonly terminalCommandRequest?: TerminalCommandRequest | null
  requestTerminalCommand(input: Omit<TerminalCommandRequest, 'key'>): void
  consumeTerminalCommand(key: number): void
}

const WorkspaceTabsContext = createContext<WorkspaceTabsState | null>(null)

function useSplitGroupsController() {
  const [splitGroups, setSplitGroups] = useState<readonly WorkSplitGroup[]>([])
  const splitGroupsRef = useRef(splitGroups)
  splitGroupsRef.current = splitGroups
  const [focusedTabId, setFocusedTabId] = useState<string | null>(null)
  const focusedTabIdRef = useRef(focusedTabId)
  focusedTabIdRef.current = focusedTabId

  const commitGroups = useCallback((nextGroups: readonly WorkSplitGroup[]) => {
    splitGroupsRef.current = nextGroups
    setSplitGroups(nextGroups)
  }, [])

  const focus = useCallback((id: string | null) => {
    focusedTabIdRef.current = id
    setFocusedTabId(id)
  }, [])

  const setSplitRatio = useCallback(
    (ratio: number) => {
      const activeId = focusedTabIdRef.current
      commitGroups(
        splitGroupsRef.current.map(group =>
          activeId !== null && group.tabs.includes(activeId) ? { ...group, ratio } : group,
        ),
      )
    },
    [commitGroups],
  )

  const splitTab = useCallback(
    (id: string, beside: string, side: 'left' | 'right') => {
      const nextGroups = appendSplitGroup(splitGroupsRef.current, id, beside, side)
      if (nextGroups === null) return false
      commitGroups(nextGroups)
      focus(id)
      return true
    },
    [commitGroups, focus],
  )

  const swapSplit = useCallback(
    (id: string, side: 'left' | 'right') => {
      const nextGroups = swapSplitGroupMember(splitGroupsRef.current, id, side)
      if (nextGroups === null) return false
      commitGroups(nextGroups)
      focus(id)
      return true
    },
    [commitGroups, focus],
  )

  const merge = useCallback(
    (id = focusedTabIdRef.current) => {
      commitGroups(splitGroupsRef.current.filter(group => id === null || !group.tabs.includes(id)))
    },
    [commitGroups],
  )

  const removeTab = useCallback(
    (id: string) => {
      commitGroups(splitGroupsRef.current.filter(group => !group.tabs.includes(id)))
      if (focusedTabIdRef.current === id) focus(null)
    },
    [commitGroups, focus],
  )

  const replaceSplitTab = useCallback(
    (fromId: string, toId: string): boolean => {
      const previousGroups = splitGroupsRef.current
      const result = replaceSplitGroupMember(previousGroups, fromId, toId)
      const changed = result.nextGroups !== previousGroups
      if (changed) {
        commitGroups(result.nextGroups)
      }
      if (!result.replaced) {
        if (changed && focusedTabIdRef.current === fromId) {
          focus(null)
        }
        return false
      }
      if (focusedTabIdRef.current === fromId) focus(toId)
      return true
    },
    [commitGroups, focus],
  )

  const activeGroup = splitGroups.find(
    group => focusedTabId !== null && group.tabs.includes(focusedTabId),
  )

  return {
    splitGroups,
    splitGroupsRef,
    split: activeGroup?.tabs ?? null,
    splitRatio: activeGroup?.ratio ?? 0.5,
    focusedTabId,
    focus,
    setSplitRatio,
    splitTab,
    swapSplit,
    merge,
    removeTab,
    replaceSplitTab,
  }
}

async function executeOpenBrowserFile(options: {
  readonly target: BrowserFilePreviewTarget
  readonly browserTabsRef: { readonly current: readonly BrowserTab[] }
  readonly commitBrowserTabs: (nextTabs: readonly BrowserTab[]) => void
  readonly selectBrowser: Dispatch<SetStateAction<string | null>>
  readonly reportError: (message: string) => void
}): Promise<boolean> {
  const { target, browserTabsRef, commitBrowserTabs, selectBrowser, reportError } = options
  const bridge = window.dshDesktop?.browser
  if (!bridge) {
    reportError('内置浏览器需要在 MyDSH 桌面应用中使用')
    return false
  }
  const existing = browserTabsRef.current.find(
    tab =>
      tab.previewTarget?.projectAccessId === target.projectAccessId &&
      tab.previewTarget.relativePath === target.relativePath,
  )
  if (existing !== undefined) {
    selectBrowser(existing.id)
    try {
      await bridge.request({
        action: 'openFile',
        tabId: existing.id,
        projectId: target.projectAccessId,
        relativePath: target.relativePath,
      })
      return true
    } catch (cause) {
      reportError(normalizeBrowserBridgeError(cause, '无法在内置浏览器中打开文件'))
      return false
    }
  }
  if (browserTabsRef.current.length >= MAX_WORKSPACE_BROWSER_TABS) {
    reportError('一个窗口最多打开 12 个浏览器标签')
    return false
  }
  const id = crypto.randomUUID()
  const fileName = target.relativePath.split('/').at(-1) ?? target.relativePath
  const nextTab: BrowserTab = {
    id,
    projectId: target.projectId,
    title: fileName,
    previewTarget: {
      projectAccessId: target.projectAccessId,
      relativePath: target.relativePath,
    },
  }
  commitBrowserTabs([...browserTabsRef.current, nextTab])
  selectBrowser(id)
  try {
    await bridge.request({
      action: 'openFile',
      tabId: id,
      projectId: target.projectAccessId,
      relativePath: target.relativePath,
    })
    return true
  } catch (cause) {
    const rolledBack = browserTabsRef.current.filter(tab => tab.id !== id)
    commitBrowserTabs(rolledBack)
    selectBrowser(current => (current === id ? (rolledBack.at(-1)?.id ?? null) : current))
    reportError(normalizeBrowserBridgeError(cause, '无法在内置浏览器中打开文件'))
    return false
  }
}

function useBrowserTabsController(options: {
  readonly splitGroupsRef: { readonly current: readonly WorkSplitGroup[] }
  readonly removeTab: (id: string) => void
  readonly reportError: (message: string) => void
}) {
  const { splitGroupsRef, removeTab, reportError } = options
  const [browserTabs, setBrowserTabs] = useState<readonly BrowserTab[]>([])
  const browserTabsRef = useRef(browserTabs)
  browserTabsRef.current = browserTabs
  const [activeBrowserId, selectBrowser] = useState<string | null>(null)

  const commitBrowserTabs = useCallback((nextTabs: readonly BrowserTab[]) => {
    browserTabsRef.current = nextTabs
    setBrowserTabs(nextTabs)
  }, [])

  const openBrowser = useCallback(
    (projectId: string) => {
      if (browserTabsRef.current.length >= MAX_WORKSPACE_BROWSER_TABS) return
      const id = crypto.randomUUID()
      commitBrowserTabs([...browserTabsRef.current, { id, projectId, title: '新网页' }])
      selectBrowser(id)
    },
    [commitBrowserTabs],
  )

  const ensureBrowserTab = useCallback(
    (id: string, projectId: string, title?: string, reassignProject = false): boolean => {
      const result = upsertBrowserTabEntry({
        tabs: browserTabsRef.current,
        splitGroups: splitGroupsRef.current,
        id,
        projectId,
        title,
        reassignProject,
      })
      if (result.nextTabs !== browserTabsRef.current) {
        commitBrowserTabs(result.nextTabs)
      }
      return result.accepted
    },
    [commitBrowserTabs, splitGroupsRef],
  )

  const removeBrowserTab = useCallback(
    (id: string) => {
      const removed = removeBrowserTabEntry(browserTabsRef.current, id)
      if (!removed.found) return
      commitBrowserTabs(removed.remaining)
      selectBrowser(current => (current === id ? removed.nextActiveId : current))
      removeTab(`browser:${id}`)
    },
    [commitBrowserTabs, removeTab],
  )

  const openBrowserFile = useCallback(
    (target: BrowserFilePreviewTarget) =>
      executeOpenBrowserFile({
        target,
        browserTabsRef,
        commitBrowserTabs,
        selectBrowser,
        reportError,
      }),
    [commitBrowserTabs, reportError],
  )

  const closeBrowser = useCallback(
    async (id: string) => {
      try {
        await window.dshDesktop?.browser?.request({ action: 'close', tabId: id })
      } catch (cause) {
        reportError(normalizeBrowserBridgeError(cause, '关闭网页失败，请重试'))
        return
      }
      const removed = removeBrowserTabEntry(browserTabsRef.current, id)
      commitBrowserTabs(removed.remaining)
      selectBrowser(current => (current === id ? removed.nextActiveId : current))
      removeTab(`browser:${id}`)
    },
    [commitBrowserTabs, removeTab, reportError],
  )

  const updateBrowser = useCallback(
    (id: string, title: string) => {
      const currentTabs = browserTabsRef.current
      if (!currentTabs.some(tab => tab.id === id && tab.title !== title)) return
      const nextTabs: BrowserTab[] = []
      for (const tab of currentTabs) {
        nextTabs.push(tab.id === id ? { ...tab, title } : tab)
      }
      commitBrowserTabs(nextTabs)
    },
    [commitBrowserTabs],
  )

  return {
    browserTabs,
    activeBrowserId,
    openBrowser,
    ensureBrowserTab,
    removeBrowserTab,
    openBrowserFile,
    selectBrowser,
    closeBrowser,
    updateBrowser,
  }
}

function useTerminalGroupsController() {
  const [terminalGroups, setTerminalGroups] = useState<readonly TerminalTabGroup[]>([])
  const terminalGroupsRef = useRef(terminalGroups)
  terminalGroupsRef.current = terminalGroups
  const [activeTerminalProjectAccessId, selectTerminalProject] = useState<string | null>(null)
  const commandSeqRef = useRef(0)
  const [terminalCommandRequest, setTerminalCommandRequest] =
    useState<TerminalCommandRequest | null>(null)

  const requestTerminalCommand = useCallback((input: Omit<TerminalCommandRequest, 'key'>) => {
    commandSeqRef.current += 1
    setTerminalCommandRequest({ ...input, key: commandSeqRef.current })
  }, [])

  const consumeTerminalCommand = useCallback((key: number) => {
    setTerminalCommandRequest(current => (current?.key === key ? null : current))
  }, [])

  const publishTerminalGroup = useCallback((group: TerminalTabGroup) => {
    const nextGroups = [
      ...terminalGroupsRef.current.filter(item => item.projectAccessId !== group.projectAccessId),
      group,
    ]
    terminalGroupsRef.current = nextGroups
    setTerminalGroups(nextGroups)
    selectTerminalProject(current =>
      resolveNextActiveTerminalProject(
        current,
        group.projectAccessId,
        nextGroups,
        group.tabs.length > 0,
      ),
    )
  }, [])

  const removeTerminalGroup = useCallback((projectAccessId: string) => {
    const nextGroups = terminalGroupsRef.current.filter(
      item => item.projectAccessId !== projectAccessId,
    )
    terminalGroupsRef.current = nextGroups
    setTerminalGroups(nextGroups)
    selectTerminalProject(current =>
      resolveNextActiveTerminalProject(current, projectAccessId, nextGroups, false),
    )
  }, [])

  return {
    terminalGroups,
    activeTerminalProjectAccessId,
    selectTerminalProject,
    publishTerminalGroup,
    removeTerminalGroup,
    terminalCommandRequest,
    requestTerminalCommand,
    consumeTerminalCommand,
  }
}

/** 顶栏与工作区共享的标签导航上下文提供方；底层 PTY 与视图生命周期仍归各业务容器所有。 */
export function WorkspaceTabsProvider({ children }: { children: ReactNode }) {
  const [error, setError] = useState<string | null>(null)
  const clearError = useCallback(() => {
    setError(null)
  }, [])
  const [tabOrder, setTabOrder] = useState<readonly string[]>([])
  const [sshGroup, publishSshGroup] = useState<SshTabGroup | null>(null)
  const [acpGroup, publishAcpGroup] = useState<AcpTabGroup | null>(null)
  const [commandWatchGroup, publishCommandWatchGroup] = useState<CommandWatchTabGroup | null>(null)
  const [subagentWatchGroup, publishSubagentWatchGroup] = useState<SubagentWatchTabGroup | null>(
    null,
  )

  const splits = useSplitGroupsController()
  const browsers = useBrowserTabsController({
    splitGroupsRef: splits.splitGroupsRef,
    removeTab: splits.removeTab,
    reportError: setError,
  })
  const terminals = useTerminalGroupsController()

  const value = useMemo<WorkspaceTabsState>(
    () => ({
      error,
      clearError,
      tabOrder,
      setTabOrder,
      sshGroup,
      publishSshGroup,
      acpGroup,
      publishAcpGroup,
      commandWatchGroup,
      publishCommandWatchGroup,
      subagentWatchGroup,
      publishSubagentWatchGroup,
      terminalGroups: terminals.terminalGroups,
      activeTerminalProjectAccessId: terminals.activeTerminalProjectAccessId,
      selectTerminalProject: terminals.selectTerminalProject,
      publishTerminalGroup: terminals.publishTerminalGroup,
      removeTerminalGroup: terminals.removeTerminalGroup,
      terminalCommandRequest: terminals.terminalCommandRequest,
      requestTerminalCommand: terminals.requestTerminalCommand,
      consumeTerminalCommand: terminals.consumeTerminalCommand,
      browserTabs: browsers.browserTabs,
      activeBrowserId: browsers.activeBrowserId,
      openBrowser: browsers.openBrowser,
      ensureBrowserTab: browsers.ensureBrowserTab,
      removeBrowserTab: browsers.removeBrowserTab,
      openBrowserFile: browsers.openBrowserFile,
      selectBrowser: browsers.selectBrowser,
      closeBrowser: browsers.closeBrowser,
      updateBrowser: browsers.updateBrowser,
      splitGroups: splits.splitGroups,
      split: splits.split,
      splitRatio: splits.splitRatio,
      setSplitRatio: splits.setSplitRatio,
      focusedTabId: splits.focusedTabId,
      focus: splits.focus,
      splitTab: splits.splitTab,
      swapSplit: splits.swapSplit,
      merge: splits.merge,
      removeTab: splits.removeTab,
      replaceSplitTab: splits.replaceSplitTab,
    }),
    [
      acpGroup,
      browsers.activeBrowserId,
      browsers.browserTabs,
      browsers.closeBrowser,
      browsers.ensureBrowserTab,
      browsers.openBrowser,
      browsers.openBrowserFile,
      browsers.removeBrowserTab,
      browsers.selectBrowser,
      browsers.updateBrowser,
      clearError,
      commandWatchGroup,
      error,
      splits.focus,
      splits.focusedTabId,
      splits.merge,
      splits.removeTab,
      splits.replaceSplitTab,
      splits.setSplitRatio,
      splits.split,
      splits.splitGroups,
      splits.splitRatio,
      splits.splitTab,
      splits.swapSplit,
      sshGroup,
      subagentWatchGroup,
      tabOrder,
      terminals.activeTerminalProjectAccessId,
      terminals.consumeTerminalCommand,
      terminals.publishTerminalGroup,
      terminals.removeTerminalGroup,
      terminals.requestTerminalCommand,
      terminals.selectTerminalProject,
      terminals.terminalCommandRequest,
      terminals.terminalGroups,
    ],
  )

  return <WorkspaceTabsContext.Provider value={value}>{children}</WorkspaceTabsContext.Provider>
}

/** 读取当前工作区标签协调上下文；在未包裹 Provider 的独立单测中返回 `null`。 */
export function useWorkspaceTabs() {
  return useContext(WorkspaceTabsContext)
}
