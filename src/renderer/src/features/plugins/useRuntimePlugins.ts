/**
 * 运行时插件清单与生命周期操作 Hook：运行在 renderer。
 * 封装 `mydshPlugins.*` IPC 调用、并发串行锁、最新读取代次校验与前端插件变更订阅；
 * 卸载或禁用时自动取消事件订阅并丢弃迟到的异步响应。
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
import type { MydshPluginInfo } from '../../../../shared/plugins.ts'
import { getDesktopBridge } from '../../services/desktop.ts'

/** 运行时插件支持的生命周期操作类型。 */
export type PluginOperation = 'install' | 'enable' | 'disable' | 'rollback' | 'uninstall'

/** `useRuntimePlugins` 的运行选项。 */
export interface UseRuntimePluginsOptions {
  /** 是否启用加载与前端插件变更订阅；默认为 `true`，可由外层工作区延迟激活。 */
  readonly enabled?: boolean
}

function formatPluginError(error: unknown): string {
  if (!(error instanceof Error)) return '插件操作失败'
  return error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '')
}

async function requestRuntimePluginList(): Promise<readonly MydshPluginInfo[]> {
  const payload = await getDesktopBridge().host.call('mydshPlugins.list', {})
  if (!Array.isArray(payload)) throw new Error('插件清单格式无效')
  return payload as MydshPluginInfo[]
}

interface PluginMutationContext {
  readonly operation: PluginOperation
  readonly payload: { id: string } | { path: string }
  readonly operatingRef: MutableRefObject<boolean>
  readonly mountedRef: MutableRefObject<boolean>
  readonly reload: () => Promise<void>
  readonly setBusy: Dispatch<SetStateAction<string | null>>
  readonly setError: Dispatch<SetStateAction<string | null>>
  readonly setNotice: Dispatch<SetStateAction<string>>
}

async function runSerializedPluginMutation(ctx: PluginMutationContext): Promise<boolean> {
  if (ctx.operatingRef.current) return false
  ctx.operatingRef.current = true
  ctx.setBusy('id' in ctx.payload ? ctx.payload.id : 'install')
  ctx.setError(null)
  ctx.setNotice('')
  try {
    await getDesktopBridge().host.call(`mydshPlugins.${ctx.operation}`, ctx.payload)
    if (ctx.mountedRef.current) {
      await ctx.reload()
      ctx.setNotice('插件清单已更新。')
    }
    return true
  } catch (caught) {
    if (ctx.mountedRef.current) ctx.setError(formatPluginError(caught))
    return false
  } finally {
    ctx.operatingRef.current = false
    if (ctx.mountedRef.current) ctx.setBusy(null)
  }
}

/**
 * 订阅并操作主进程运行时插件清单。
 * 同一时刻只允许一个写操作执行，写操作完成后重新拉取清单确认最新状态；
 * 卸载时注销 `onFrontendPluginsChanged` 订阅并使未决读取失效。
 */
export function useRuntimePlugins(options?: UseRuntimePluginsOptions) {
  const enabled = options?.enabled ?? true
  const [plugins, setPlugins] = useState<readonly MydshPluginInfo[]>([])
  const [loading, setLoading] = useState(enabled)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState('')

  const mountedRef = useRef(false)
  const loadTokenRef = useRef(0)
  const operatingRef = useRef(false)

  const clearError = useCallback(() => {
    setError(null)
  }, [])
  const clearNotice = useCallback(() => {
    setNotice('')
  }, [])

  const load = useCallback(async (): Promise<void> => {
    const token = loadTokenRef.current + 1
    loadTokenRef.current = token
    setLoading(true)
    try {
      const nextPlugins = await requestRuntimePluginList()
      if (!mountedRef.current || loadTokenRef.current !== token) return
      setPlugins(nextPlugins)
      setError(null)
    } catch (caught) {
      if (mountedRef.current && loadTokenRef.current === token) setError(formatPluginError(caught))
    } finally {
      if (mountedRef.current && loadTokenRef.current === token) setLoading(false)
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    if (!enabled) setLoading(false)
    else void load()
    const unsubscribe = enabled
      ? getDesktopBridge().onFrontendPluginsChanged(() => {
          if (!operatingRef.current) void load()
        })
      : undefined
    return () => {
      mountedRef.current = false
      loadTokenRef.current += 1
      unsubscribe?.()
    }
  }, [enabled, load])

  const operate = useCallback(
    (operation: PluginOperation, payload: { id: string } | { path: string }) =>
      runSerializedPluginMutation({
        operation,
        payload,
        operatingRef,
        mountedRef,
        reload: load,
        setBusy,
        setError,
        setNotice,
      }),
    [load],
  )

  return useMemo(
    () => ({ plugins, loading, error, busy, notice, load, operate, clearError, clearNotice }),
    [busy, clearError, clearNotice, error, load, loading, notice, operate, plugins],
  )
}

/** `useRuntimePlugins` 的返回句柄类型，供插件工作区上下文共享。 */
export type RuntimePluginsHandle = ReturnType<typeof useRuntimePlugins>
