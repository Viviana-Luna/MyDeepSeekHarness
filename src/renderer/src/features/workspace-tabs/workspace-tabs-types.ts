/**
 * 工作区标签契约与类型声明（运行在 renderer）：
 * 集中定义顶栏混排标签 `WorkTab`、分屏组 `WorkSplitGroup` 以及终端/SSH/ACP/命令观察/子代理观察/轨迹标签组接口，
 * 供 `WorkspaceTabsProvider`、顶栏、工作区面板及各业务 Provider 共享。
 */
import type { ReactNode } from 'react'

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

/** 独立会话轨迹标签组的导航与呈现，由 TrajectoryTabsProvider 管理，关闭标签仅释放视图不关闭原会话。 */
export interface TrajectoryTabGroup {
  readonly activeSessionId: string | null
  readonly tabs: readonly {
    readonly sessionId: string
    readonly projectId: string
    readonly title: string
    readonly description: string
    readonly running: boolean
  }[]
  select(sessionId: string | null): void
  close(sessionId: string): void
  render(sessionId: string, visible: boolean): ReactNode
}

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
    | 'trajectory'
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
