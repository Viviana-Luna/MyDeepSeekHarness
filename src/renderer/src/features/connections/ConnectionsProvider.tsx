/**
 * 连接工作区导航上下文：运行在 renderer，在左侧导航浮岛与主连接浮岛之间建立 Portal 宿主协调。
 * 不持有 SSH 或数据库连接实例，连接生命周期归对应工作区所有。
 */
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useWorkspaceSnapshot } from '../../plugins/sdk.ts'

type ConnectionSurfaceGroup = 'servers' | 'databases'

interface ConnectionsNavigationContextValue {
  readonly group: ConnectionSurfaceGroup
  readonly sidebarGroup: ConnectionSurfaceGroup
  readonly host: HTMLDivElement | null
  setHost(host: HTMLDivElement | null): void
}

const ConnectionsNavigationContext = createContext<ConnectionsNavigationContextValue | null>(null)

function resolveGroupFromView(view: string | null | undefined): ConnectionSurfaceGroup {
  return view === 'database' ? 'databases' : 'servers'
}

/** 协调左右连接浮岛的分组视图与 Portal 容器引用，状态随工作台视图同步。 */
export function ConnectionsProvider({ children }: { children: ReactNode }) {
  const { activeView, navigationView } = useWorkspaceSnapshot()
  const group = resolveGroupFromView(activeView)
  const sidebarGroup = resolveGroupFromView(navigationView ?? activeView)
  const [host, setHost] = useState<HTMLDivElement | null>(null)

  const contextValue = useMemo(
    () => ({ group, sidebarGroup, host, setHost }),
    [group, sidebarGroup, host],
  )

  return (
    <ConnectionsNavigationContext.Provider value={contextValue}>
      {children}
    </ConnectionsNavigationContext.Provider>
  )
}

/**
 * 读取当前连接工作区的导航分组与侧栏宿主元素。
 * @throws 未包裹在 ConnectionsProvider 内部调用时抛出错误。
 */
export function useConnectionsNavigation(): ConnectionsNavigationContextValue {
  const context = useContext(ConnectionsNavigationContext)
  if (!context) throw new Error('连接工作区需要 ConnectionsProvider')
  return context
}

/** 渲染左侧导航浮岛内的连接侧栏挂载容器。 */
export function ConnectionsSidebar() {
  const { sidebarGroup, setHost } = useConnectionsNavigation()
  return (
    <section
      className="connections-navigation"
      aria-label={sidebarGroup === 'databases' ? '数据库导航' : 'SSH 导航'}
    >
      <div className="connections-navigation-list" ref={setHost} />
    </section>
  )
}

/** 将指定分组（SSH 或数据库）的侧栏树内容挂载到左侧导航浮岛中。 */
export function ConnectionsSidebarContent({
  group,
  children,
}: {
  group: ConnectionSurfaceGroup
  children: ReactNode
}) {
  const navigation = useConnectionsNavigation()
  if (!navigation.host || navigation.sidebarGroup !== group) return null
  return createPortal(children, navigation.host)
}
