/**
 * 运行时插件清单与操作 Hook：封装 `mydshPlugins.*` IPC 调用、并发串行锁与前端插件变更订阅。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MydshPluginInfo } from '../../../../shared/plugins.ts'
import { getDesktopBridge } from '../../services/desktop.ts'

/** 运行时插件支持的生命周期操作类型。 */
export type PluginOperation = 'install' | 'enable' | 'disable' | 'rollback' | 'uninstall'

const messageOf = (error: unknown) =>
  error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    : '插件操作失败'

async function fetchRuntimePluginList(): Promise<MydshPluginInfo[]> {
  const result = await getDesktopBridge().host.call('mydshPlugins.list', {})
  if (!Array.isArray(result)) throw new Error('插件清单格式无效')
  return result as MydshPluginInfo[]
}

/** `useRuntimePlugins` 的运行选项。 */
export interface UseRuntimePluginsOptions {
  /** 是否启用加载与前端插件变更订阅；默认为 `true`，可由外层工作区延迟激活。 */
  readonly enabled?: boolean
}

/** 操作串行且由安装清单确认状态；订阅和迟到的读取随页面释放。 */
export function useRuntimePlugins(options?: UseRuntimePluginsOptions) {
  const enabled = options?.enabled ?? true
  const [plugins, setPlugins] = useState<readonly MydshPluginInfo[]>([])
  const [loading, setLoading] = useState(enabled)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const mounted = useRef(false)
  const generation = useRef(0)
  const operating = useRef(false)
  const clearError = useCallback(() => {
    setError(null)
  }, [])
  const clearNotice = useCallback(() => {
    setNotice('')
  }, [])
  const load = useCallback(async () => {
    const current = ++generation.current
    setLoading(true)
    try {
      const list = await fetchRuntimePluginList()
      if (mounted.current && current === generation.current) {
        setPlugins(list)
        setError(null)
      }
    } catch (reason) {
      if (mounted.current && current === generation.current) setError(messageOf(reason))
    } finally {
      if (mounted.current && current === generation.current) setLoading(false)
    }
  }, [])
  useEffect(() => {
    mounted.current = true
    if (!enabled) setLoading(false)
    else void load()
    const release = enabled
      ? getDesktopBridge().onFrontendPluginsChanged(() => {
          if (!operating.current) void load()
        })
      : undefined
    return () => {
      mounted.current = false
      generation.current++
      release?.()
    }
  }, [enabled, load])
  const operate = useCallback(
    async (
      operation: PluginOperation,
      payload: { id: string } | { path: string },
    ): Promise<boolean> => {
      if (operating.current) return false
      operating.current = true
      setBusy('id' in payload ? payload.id : 'install')
      setError(null)
      setNotice('')
      try {
        await getDesktopBridge().host.call(`mydshPlugins.${operation}`, payload)
        if (mounted.current) {
          await load()
          setNotice('插件清单已更新。')
        }
        return true
      } catch (reason) {
        if (mounted.current) setError(messageOf(reason))
        return false
      } finally {
        operating.current = false
        if (mounted.current) setBusy(null)
      }
    },
    [load],
  )
  return useMemo(
    () => ({ plugins, loading, error, busy, notice, load, operate, clearError, clearNotice }),
    [busy, clearError, clearNotice, error, load, loading, notice, operate, plugins],
  )
}

/** `useRuntimePlugins` 的返回句柄类型，供插件工作区上下文共享。 */
export type RuntimePluginsHandle = ReturnType<typeof useRuntimePlugins>
