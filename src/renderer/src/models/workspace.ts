/**
 * 工作台 Umi Model 入口：在 renderer 应用生命周期内托管唯一的 WorkspaceStore 实例。
 * 拥有 Store 的初始化与 Host 事件订阅；根组件卸载时通过 store.dispose() 统一清理。
 */

import { useEffect, useMemo } from 'react'
import { getDesktopBridge } from '../services/desktop.ts'
import { WorkspaceStore } from './workspace/store.ts'

/**
 * Umi 自动注册的工作台 Model Hook。应用运行期间只实例化一次 WorkspaceStore，
 * 在挂载时启动桌面桥订阅与基线同步，卸载时释放全部监听与缓存资源。
 */
export default function useWorkspaceModel(): { readonly store: WorkspaceStore } {
  const store = useMemo(() => new WorkspaceStore(getDesktopBridge(), window.localStorage), [])
  useEffect(() => {
    void store.initialize()
    return () => {
      store.dispose()
    }
  }, [store])
  return { store }
}
