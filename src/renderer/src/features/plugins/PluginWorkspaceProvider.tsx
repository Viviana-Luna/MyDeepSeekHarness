/**
 * 插件工作区共享上下文：协调左侧导航栏与主区管理页之间的三分区切换（插件 / Skills / MCP 服务）、
 * 选中插件键、运行时插件清单及本地安装弹窗触发，避免两侧状态脱节。
 * 运行在 renderer；仅在首次进入插件视图或侧栏时惰性激活插件清单读取，不增加冷启动开销。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { WORK_PROJECT_ID } from '../../domain/project.ts'
import { useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { shallowEqual, useWorkspaceSelector } from '../../hooks/useWorkspaceSelector.ts'
import { useRuntimePlugins, type RuntimePluginsHandle } from './useRuntimePlugins.ts'

/** 插件管理中心一级分区标识。 */
export type PluginCenterSection = 'plugins' | 'skills' | 'mcp'

/** 插件工作区共享句柄契约。 */
export interface PluginWorkspaceContextValue {
  /** 当前激活的一级分区（插件 / Skills / MCP 服务）。 */
  readonly activeSection: PluginCenterSection
  /** 切换当前激活的一级分区。 */
  readonly setActiveSection: (section: PluginCenterSection) => void
  /** 从侧栏切入指定分区，并在主区位于其他视图时切回插件工作区。 */
  readonly openSection: (section: PluginCenterSection) => void
  /** 当前选中的插件键；`null` 表示显示全部插件总览。 */
  readonly selectedKey: string | null
  /** 更新当前选中的插件键。 */
  readonly setSelectedKey: (key: string | null) => void
  /** 从侧栏打开指定插件或总览，并在主区位于其他标签时切回插件工作区。 */
  readonly openPlugin: (key: string | null) => void
  /** 是否存在尚未被主区消费的「添加插件」弹窗请求。 */
  readonly pendingInstall: boolean
  /** 请求主区打开「添加插件」安装弹窗。 */
  readonly requestInstall: () => void
  /** 标记侧栏发起的安装弹窗请求已被主区消费，避免卸载重建后重复弹出。 */
  readonly consumeInstallRequest: () => void
  /** 当前激活的代码项目根目录；无已打开代码项目时为 `null`。 */
  readonly activeProjectCwd: string | null
  /** 共享的运行时插件清单与安装/启停操作句柄。 */
  readonly runtime: RuntimePluginsHandle
}

const PluginWorkspaceContext = createContext<PluginWorkspaceContextValue | null>(null)

/** 为工作台提供插件模式的左右双向同步上下文。 */
export function PluginWorkspaceProvider({ children }: { readonly children: ReactNode }) {
  const store = useWorkspaceStore()
  const { activeView, navigationView, activeProjectCwd } = useWorkspaceSelector(state => {
    const project =
      state.selectedProjectId && state.selectedProjectId !== WORK_PROJECT_ID
        ? state.projects.find(item => item.id === state.selectedProjectId)
        : state.projects.find(item => item.id !== WORK_PROJECT_ID)
    const cwd = project?.activeCwd ?? project?.cwd ?? project?.paths?.[0]?.cwd ?? null
    return {
      activeView: state.activeView,
      navigationView: state.navigationView,
      activeProjectCwd: cwd,
    }
  }, shallowEqual)
  const inPluginsMode = activeView === 'plugins' || navigationView === 'plugins'
  const [activated, setActivated] = useState(inPluginsMode)
  useEffect(() => {
    if (inPluginsMode && !activated) setActivated(true)
  }, [activated, inPluginsMode])

  const runtime = useRuntimePlugins({ enabled: activated })
  const [activeSection, setActiveSection] = useState<PluginCenterSection>('plugins')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [pendingInstall, setPendingInstall] = useState(false)
  const previousActiveView = useRef(activeView)

  useEffect(() => {
    const enteringPlugins = previousActiveView.current !== 'plugins' && activeView === 'plugins'
    previousActiveView.current = activeView
    if (!enteringPlugins) return
    runtime.clearNotice()
    runtime.clearError()
    if (activated) void runtime.load()
  }, [activated, activeView, runtime])

  const openSection = useCallback(
    (section: PluginCenterSection) => {
      setActivated(true)
      setActiveSection(section)
      if (store.getSnapshot().activeView !== 'plugins') {
        store.setView('plugins')
      }
    },
    [store],
  )

  const openPlugin = useCallback(
    (key: string | null) => {
      setActivated(true)
      setActiveSection('plugins')
      setSelectedKey(key)
      if (store.getSnapshot().activeView !== 'plugins') {
        store.setView('plugins')
      }
    },
    [store],
  )

  const requestInstall = useCallback(() => {
    setActivated(true)
    setActiveSection('plugins')
    if (store.getSnapshot().activeView !== 'plugins') {
      store.setView('plugins')
    }
    setPendingInstall(true)
  }, [store])

  const consumeInstallRequest = useCallback(() => {
    setPendingInstall(false)
  }, [])

  const value = useMemo<PluginWorkspaceContextValue>(
    () => ({
      activeSection,
      setActiveSection,
      openSection,
      selectedKey,
      setSelectedKey,
      openPlugin,
      pendingInstall,
      requestInstall,
      consumeInstallRequest,
      activeProjectCwd,
      runtime,
    }),
    [
      activeProjectCwd,
      activeSection,
      consumeInstallRequest,
      openPlugin,
      openSection,
      pendingInstall,
      requestInstall,
      runtime,
      selectedKey,
    ],
  )

  return <PluginWorkspaceContext.Provider value={value}>{children}</PluginWorkspaceContext.Provider>
}

/** 读取可选的插件工作区上下文；在独立单测或弹窗中未挂载 Provider 时返回 `null`。 */
export function useOptionalPluginWorkspace(): PluginWorkspaceContextValue | null {
  return useContext(PluginWorkspaceContext)
}
