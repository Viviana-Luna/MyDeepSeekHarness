/**
 * 终端标签集合状态与生命周期管理 Hook：运行在 renderer。
 * 协调终端创建配额、非阻塞乐观关闭与失败回滚（保留原 PTY ID 不重复拉起 Shell）、
 * 任务标签复用/重启、一次性命令终端与状态更新；卸载时重置外部标签计数。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
import {
  DESKTOP_TERMINAL_LIMITS,
  type DesktopTerminalDescriptor,
} from '../../../../shared/terminal.ts'
import type { DesktopTerminalApi } from '../../platform/contracts.ts'
import type { ProjectTaskLaunchRequest } from '../project-tasks/ProjectTasksProvider.tsx'
import { resolveAdjacentItemAfterClose } from '../workspace-tabs/tab-order.ts'
import type { TerminalCommandRequest } from '../workspace-tabs/WorkspaceTabsProvider.tsx'
import {
  buildCommandTab,
  buildShellTab,
  buildTaskTab,
  createTerminalStatusPatch,
  formatTerminalError,
  type TerminalPaneActions,
  type TerminalStatus,
  type TerminalTab,
} from './terminal-model.ts'

/** `useTerminalTabs` 接收的配置选项。 */
export interface UseTerminalTabsOptions {
  readonly api: DesktopTerminalApi | undefined
  readonly canCreate: boolean
  readonly onTabCountChange?: ((count: number) => void) | undefined
}

interface TabRuntimeBag {
  nextSequence: number
  mounted: boolean
  readonly actionsMapRef: MutableRefObject<Map<string, TerminalPaneActions>>
  readonly closingSet: Set<string>
  readonly failedCloseIds: Map<string, string>
  readonly activatedRef: MutableRefObject<boolean>
  readonly tabsRef: MutableRefObject<readonly TerminalTab[]>
}

interface TabStateSetters {
  readonly setTabs: Dispatch<SetStateAction<TerminalTab[]>>
  readonly setClosingKeys: Dispatch<SetStateAction<ReadonlySet<string>>>
  readonly setActiveKey: Dispatch<SetStateAction<string>>
  readonly setError: Dispatch<SetStateAction<string | null>>
}

function removeKeyFromSet(current: ReadonlySet<string>, targetKey: string): ReadonlySet<string> {
  if (!current.has(targetKey)) return current
  const next = new Set(current)
  next.delete(targetKey)
  return next
}

async function performOptimisticTabClose(
  key: string,
  api: DesktopTerminalApi | undefined,
  bag: TabRuntimeBag,
  setters: TabStateSetters,
): Promise<void> {
  if (bag.closingSet.has(key)) return
  bag.closingSet.add(key)
  bag.activatedRef.current = true

  // 先同步接管 PTY 标识并立即摘除可见标签，避免 Windows 下等待 Shell 退出卡住切换；
  // 若关闭调用失败则回滚标签并归还 PTY 标识，不重复创建终端且允许再次尝试关闭。
  const closingId =
    bag.actionsMapRef.current.get(key)?.detachTerminalId() ?? bag.failedCloseIds.get(key) ?? null
  const visibleBefore = bag.tabsRef.current.filter(
    tab => tab.key === key || !bag.closingSet.has(tab.key),
  )
  const adjacent = resolveAdjacentItemAfterClose(
    visibleBefore,
    visibleBefore.findIndex(tab => tab.key === key),
  )
  setters.setClosingKeys(current => new Set([...current, key]))
  setters.setActiveKey(current => (current === key ? (adjacent?.key ?? '') : current))

  try {
    if (closingId !== null && api !== undefined) await api.close(closingId)
    bag.failedCloseIds.delete(key)
    bag.actionsMapRef.current.delete(key)
    const remaining = bag.tabsRef.current.filter(tab => tab.key !== key)
    bag.tabsRef.current = remaining
    if (bag.mounted) setters.setTabs(remaining)
  } catch (caught) {
    if (closingId !== null) {
      bag.failedCloseIds.set(key, closingId)
      bag.actionsMapRef.current.get(key)?.restoreTerminalId(closingId)
      if (bag.mounted) {
        setters.setTabs(current =>
          current.map(tab => (tab.key === key ? { ...tab, preservedTerminalId: closingId } : tab)),
        )
      }
    }
    if (bag.mounted) {
      setters.setError(formatTerminalError(caught))
      setters.setActiveKey(current => (current === '' ? key : current))
    }
  } finally {
    bag.closingSet.delete(key)
    if (bag.mounted) setters.setClosingKeys(current => removeKeyFromSet(current, key))
  }
}

function resetTabForRestart(tab: TerminalTab): TerminalTab {
  const { preservedTerminalId: _discarded, ...base } = tab
  return {
    ...base,
    restart: tab.restart + 1,
    status: 'starting',
    processTitle: null,
    exitCode: null,
  }
}

function findReusableTaskTab(
  tabs: readonly TerminalTab[],
  closingSet: ReadonlySet<string>,
  request: ProjectTaskLaunchRequest,
): TerminalTab | undefined {
  if (request.allowConcurrent) return undefined
  return tabs.find(
    tab => !closingSet.has(tab.key) && tab.kind === 'task' && tab.taskId === request.taskId,
  )
}

function useTerminalLaunchers(options: {
  readonly canCreate: boolean
  readonly bag: TabRuntimeBag
  readonly setters: TabStateSetters
  readonly appendNewTab: (build: (seq: number) => TerminalTab) => void
  readonly restartTab: (key: string) => void
}) {
  const { canCreate, bag, setters, appendNewTab, restartTab } = options

  const isQuotaReached = useCallback(() => {
    const activeCount = bag.tabsRef.current.filter(tab => !bag.closingSet.has(tab.key)).length
    return !canCreate || activeCount >= DESKTOP_TERMINAL_LIMITS.maxTerminals
  }, [bag, canCreate])

  const launchTask = useCallback(
    (request: ProjectTaskLaunchRequest) => {
      const reusable = findReusableTaskTab(bag.tabsRef.current, bag.closingSet, request)
      if (reusable !== undefined) {
        setters.setActiveKey(reusable.key)
        if (reusable.status === 'exited' || reusable.status === 'error') {
          restartTab(reusable.key)
        } else {
          requestAnimationFrame(() => {
            bag.actionsMapRef.current.get(reusable.key)?.focus()
          })
        }
        return
      }
      if (isQuotaReached()) {
        setters.setError(
          `一个窗口最多同时打开 ${String(DESKTOP_TERMINAL_LIMITS.maxTerminals)} 个终端`,
        )
        return
      }
      appendNewTab(seq => buildTaskTab(seq, request))
    },
    [appendNewTab, bag, isQuotaReached, restartTab, setters],
  )

  const launchCommand = useCallback(
    (request: TerminalCommandRequest) => {
      if (isQuotaReached()) {
        setters.setError(
          `一个窗口最多同时打开 ${String(DESKTOP_TERMINAL_LIMITS.maxTerminals)} 个终端`,
        )
        return
      }
      appendNewTab(seq => buildCommandTab(seq, request))
    },
    [appendNewTab, isQuotaReached, setters],
  )

  return { isQuotaReached, launchTask, launchCommand }
}

function useTerminalTabHandlers(
  api: DesktopTerminalApi | undefined,
  bag: TabRuntimeBag,
  setters: TabStateSetters,
) {
  const selectTab = useCallback(
    (key: string) => {
      if (!bag.tabsRef.current.some(tab => tab.key === key && !bag.closingSet.has(tab.key))) return
      setters.setActiveKey(key)
      requestAnimationFrame(() => {
        bag.actionsMapRef.current.get(key)?.focus()
      })
    },
    [bag, setters],
  )

  const closeTab = useCallback(
    (key: string) => performOptimisticTabClose(key, api, bag, setters),
    [api, bag, setters],
  )

  const registerActions = useCallback(
    (key: string, value: TerminalPaneActions | null) => {
      if (value === null) bag.actionsMapRef.current.delete(key)
      else bag.actionsMapRef.current.set(key, value)
    },
    [bag],
  )

  const handleStatus = useCallback(
    (
      key: string,
      status: TerminalStatus,
      descriptor?: DesktopTerminalDescriptor,
      exitCode?: number,
    ) => {
      const existingTitle = bag.tabsRef.current.find(tab => tab.key === key)?.title
      const patch = createTerminalStatusPatch({ existingTitle, status, descriptor, exitCode })
      setters.setTabs(current => current.map(tab => (tab.key === key ? { ...tab, ...patch } : tab)))
    },
    [bag, setters],
  )

  return { selectTab, closeTab, registerActions, handleStatus }
}

function useTabCoreState(onTabCountChange?: ((count: number) => void) | undefined) {
  const actionsMapRef = useRef(new Map<string, TerminalPaneActions>())
  const activatedRef = useRef(false)
  const [tabs, setTabs] = useState<TerminalTab[]>([])
  const [closingKeys, setClosingKeys] = useState<ReadonlySet<string>>(() => new Set())
  const [activeKey, setActiveKey] = useState('')
  const [error, setError] = useState<string | null>(null)
  const tabsRef = useRef<readonly TerminalTab[]>(tabs)
  tabsRef.current = tabs

  const bag = useRef<TabRuntimeBag>({
    nextSequence: 0,
    mounted: true,
    actionsMapRef,
    closingSet: new Set<string>(),
    failedCloseIds: new Map<string, string>(),
    activatedRef,
    tabsRef,
  }).current
  const setters = useMemo<TabStateSetters>(
    () => ({ setTabs, setClosingKeys, setActiveKey, setError }),
    [],
  )
  const countListenerRef = useRef(onTabCountChange)
  countListenerRef.current = onTabCountChange
  const visibleTabs = useMemo(
    () => tabs.filter(tab => !closingKeys.has(tab.key)),
    [closingKeys, tabs],
  )

  useEffect(() => {
    bag.mounted = true
    return () => {
      bag.mounted = false
    }
  }, [bag])
  useEffect(() => {
    countListenerRef.current?.(visibleTabs.length)
  }, [visibleTabs.length])
  useEffect(() => () => countListenerRef.current?.(0), [])

  return {
    tabs,
    tabsRef,
    visibleTabs,
    closingKeys,
    activeKey,
    error,
    setError,
    activatedRef,
    actionsMapRef,
    bag,
    setters,
  }
}

/**
 * 管理单个项目终端组内的全部标签状态、动作句柄与乐观关闭回滚逻辑。
 * 返回稳定的控制回调与当前可见标签列表供 `TerminalView` 与统一工作标签共享。
 */
export function useTerminalTabs({ api, canCreate, onTabCountChange }: UseTerminalTabsOptions) {
  const core = useTabCoreState(onTabCountChange)
  const clearError = useCallback(() => {
    core.setError(null)
  }, [core.setError])

  const appendNewTab = useCallback(
    (build: (sequence: number) => TerminalTab) => {
      core.bag.nextSequence += 1
      const created = build(core.bag.nextSequence)
      core.setters.setTabs(current => [...current, created])
      core.setters.setActiveKey(created.key)
    },
    [core.bag, core.setters],
  )
  const restartTab = useCallback(
    (key: string) => {
      clearError()
      core.bag.failedCloseIds.delete(key)
      core.setters.setTabs(current =>
        current.map(tab => (tab.key === key ? resetTabForRestart(tab) : tab)),
      )
    },
    [clearError, core.bag, core.setters],
  )

  const { isQuotaReached, launchTask, launchCommand } = useTerminalLaunchers({
    canCreate,
    bag: core.bag,
    setters: core.setters,
    appendNewTab,
    restartTab,
  })
  const createTab = useCallback(() => {
    if (isQuotaReached()) return
    core.activatedRef.current = true
    appendNewTab(buildShellTab)
  }, [appendNewTab, core.activatedRef, isQuotaReached])
  const handlers = useTerminalTabHandlers(api, core.bag, core.setters)

  return {
    tabs: core.tabs,
    tabsRef: core.tabsRef,
    visibleTabs: core.visibleTabs,
    closingKeys: core.closingKeys,
    activeKey: core.activeKey,
    error: core.error,
    setError: core.setError,
    clearError,
    activatedRef: core.activatedRef,
    actionsMapRef: core.actionsMapRef,
    createTab,
    restartTab,
    launchTask,
    launchCommand,
    ...handlers,
  }
}
