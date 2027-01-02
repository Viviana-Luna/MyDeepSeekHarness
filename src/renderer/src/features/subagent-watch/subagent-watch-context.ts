/**
 * 子代理观察标签与当前会话子代理聚合上下文定义（运行在 renderer）：
 * 单独抽离 React Context 与消费 Hook，避免右侧「子代理」浮岛组件经 `SubagentWatchProvider`
 * 间接引入 `ConversationView` 与前端插件入口造成模块初始化循环依赖。
 */
import { createContext, useContext } from 'react'
import type { SubagentWatchTab } from './SubagentWatchView.tsx'
import type { UnifiedSubagentSummary } from './subagent-extractor.ts'
import type { ActiveSessionSubagentsState } from './useSessionSubagents.ts'

/** 打开子代理观察标签页的输入请求。 */
export interface OpenSubagentWatchRequest {
  readonly summary: UnifiedSubagentSummary
  readonly besideCurrent?: boolean | undefined
}

/** 子代理观察上下文暴露的只读快照与动作。 */
export interface SubagentWatchContextValue {
  readonly watchTabs: readonly SubagentWatchTab[]
  readonly activeWatchId: string | null
  openSubagentTab(request: OpenSubagentWatchRequest): string
  closeSubagentTab(id: string): void
}

/** 顶栏子代理观察标签上下文对象（由 `SubagentWatchProvider` 注入）。 */
export const SubagentWatchContext = createContext<SubagentWatchContextValue | null>(null)

/** 当前活动会话子代理聚合上下文对象（由 `SubagentWatchProvider` 注入）。 */
export const SessionSubagentsContext = createContext<ActiveSessionSubagentsState | null>(null)

/** 在可能脱离工作台 Provider 的测试或独立场景中安全获取子代理观察上下文。 */
export function useOptionalSubagentWatch(): SubagentWatchContextValue | null {
  return useContext(SubagentWatchContext)
}

/** 在右侧浮岛图标与子代理面板中安全获取当前活动会话的统一子代理列表与停止控制。 */
export function useOptionalSessionSubagents(): ActiveSessionSubagentsState | null {
  return useContext(SessionSubagentsContext)
}
