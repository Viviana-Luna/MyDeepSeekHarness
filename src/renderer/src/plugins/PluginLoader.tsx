/**
 * 前端插件加载宿主组件：运行于 renderer，负责将 `MydshSlots` 的占用原因同步给主进程，
 * 并驱动 `FrontendPluginLoader` 按后台清单装卸用户扩展。卸载时清空占用原因并释放加载器。
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import { getDesktopBridge } from '../services/desktop.ts'
import { FrontendPluginLoader } from './loader.ts'
import { useUiRuntime } from './react.tsx'
import type { UiRuntime } from './registry.ts'

function useSyncPluginBusyReasons(
  runtime: UiRuntime,
  onError: (message: string) => void,
): () => Promise<void> {
  const syncChainRef = useRef(Promise.resolve())

  useEffect(() => {
    const bridge = getDesktopBridge()
    const pushReasons = (reasons: readonly string[]) => {
      syncChainRef.current = syncChainRef.current
        .then(() => bridge.setPluginBusyReasons([...reasons]))
        .catch(cause => {
          onError(cause instanceof Error ? cause.message : '无法同步插件占用状态')
        })
    }

    const unsubscribe = runtime.slots.subscribeBusy(() => {
      pushReasons(runtime.slots.busyReasons)
    })
    pushReasons(runtime.slots.busyReasons)
    return () => {
      unsubscribe()
      pushReasons([])
    }
  }, [onError, runtime])

  return useCallback(() => syncChainRef.current, [])
}

/** 挂载于工作台外壳的扩展加载组件；扩展加载失败只显示顶部提示，不阻塞内置界面运行。 */
export function PluginLoader() {
  const runtime = useUiRuntime()
  const [error, setError] = useState<string | null>(null)
  const flushBusy = useSyncPluginBusyReasons(runtime, setError)

  useEffect(() => {
    let loader: FrontendPluginLoader
    try {
      loader = new FrontendPluginLoader(runtime, getDesktopBridge(), setError, flushBusy)
      loader.start()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '界面插件加载失败')
      return
    }
    return () => {
      void loader.dispose()
    }
  }, [flushBusy, runtime])

  if (error === null) return null
  return (
    <div className="project-workspace-alert">
      <div role="alert" className="app-alert">
        界面扩展加载失败：{error}
      </div>
    </div>
  )
}
