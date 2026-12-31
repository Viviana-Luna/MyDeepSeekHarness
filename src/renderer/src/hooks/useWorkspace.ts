/**
 * 工作台全局状态接入 Hook：运行于 renderer，提供会话作用域上下文、唯一 `WorkspaceStore`
 * 访问入口及直接快照订阅。通过 `useSyncExternalStore` 自动建立与释放监听。
 */
import { useModel } from '@umijs/max'
import { createContext, useCallback, useContext, useSyncExternalStore } from 'react'

import type { WorkspaceSnapshot, WorkspaceStore } from '../models/workspace/store.ts'

/** 局部子树覆盖当前活动会话的上下文；为 null 时回退到工作台全局选中会话。 */
export const SessionScope = createContext<string | null>(null)

/** 获取 Umi 全局 Model 持有的唯一 `WorkspaceStore` 实例，组件不应自行新建 Store。 */
export function useWorkspaceStore(): WorkspaceStore {
  return useModel('workspace', model => model.store)
}

/** 直接订阅当前作用域对应的工作台快照，避免将 Host 事件复制到第二份 React 状态。 */
export function useWorkspaceSnapshot(): WorkspaceSnapshot {
  const store = useWorkspaceStore()
  const scopedSessionId = useContext(SessionScope)
  const getSnapshot = useCallback(
    () => (scopedSessionId === null ? store.getSnapshot() : store.sessionSnapshot(scopedSessionId)),
    [scopedSessionId, store],
  )
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
}
