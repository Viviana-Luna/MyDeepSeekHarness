/**
 * 跨引擎多 Agent 编排前端状态 Provider：运行在 renderer。
 * 订阅主进程转发的实时子代理状态流，维护配置快照、按父会话索引的运行卡片与手动中止操作。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import {
  DEFAULT_ORCHESTRATION_SETTINGS,
  type OrchestratedSubagentRun,
  type OrchestrationSettings,
  type OrchestrationSettingsPatch,
} from '../../../../shared/multi-agent.ts'

/** 全局多 Agent 编排上下文契约。 */
export interface OrchestrationContextValue {
  readonly settings: OrchestrationSettings
  readonly runs: readonly OrchestratedSubagentRun[]
  readonly saving: boolean
  readonly error: string | null
  runsForParent(parentSessionId: string | null | undefined): readonly OrchestratedSubagentRun[]
  updateSettings(patch: OrchestrationSettingsPatch): Promise<void>
  cancelRun(runId: string): Promise<boolean>
  refresh(): Promise<void>
}

const OrchestrationContext = createContext<OrchestrationContextValue | null>(null)

function upsertRun(
  current: readonly OrchestratedSubagentRun[],
  incoming: OrchestratedSubagentRun,
): readonly OrchestratedSubagentRun[] {
  const index = current.findIndex(item => item.runId === incoming.runId)
  if (index < 0) return [...current, incoming]
  const next = [...current]
  next[index] = incoming
  return next
}

/** 挂载跨引擎多 Agent 编排实时事件订阅与配置状态。 */
export function OrchestrationProvider({ children }: { readonly children: ReactNode }) {
  const api = window.dshDesktop?.orchestration
  const [settings, setSettings] = useState<OrchestrationSettings>(DEFAULT_ORCHESTRATION_SETTINGS)
  const [runs, setRuns] = useState<readonly OrchestratedSubagentRun[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (api === undefined) return
    try {
      const [loadedSettings, loadedRuns] = await Promise.all([api.readSettings(), api.listRuns()])
      if (loadedSettings && typeof loadedSettings === 'object') setSettings(loadedSettings)
      setRuns(Array.isArray(loadedRuns) ? loadedRuns : [])
      setError(null)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '读取多 Agent 编排状态失败')
    }
  }, [api])

  useEffect(() => {
    if (api === undefined) return
    void refresh()
    return api.onEvent(event => {
      if (event.type === 'settings-changed') setSettings(event.settings)
      else if (event.type === 'run-upsert') setRuns(current => upsertRun(current, event.run))
      else if (event.type === 'run-removed') {
        setRuns(current => current.filter(item => item.runId !== event.runId))
      }
    })
  }, [api, refresh])

  const updateSettings = useCallback(
    async (patch: OrchestrationSettingsPatch) => {
      if (api === undefined) return
      setSaving(true)
      setError(null)
      try {
        const next = await api.updateSettings(patch)
        setSettings(next)
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : '保存编排设置失败')
      } finally {
        setSaving(false)
      }
    },
    [api],
  )

  const cancelRun = useCallback(
    async (runId: string): Promise<boolean> => {
      if (api === undefined) return false
      try {
        return await api.cancelRun(runId)
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : '中止子代理失败')
        return false
      }
    },
    [api],
  )

  const runsForParent = useCallback(
    (parentSessionId: string | null | undefined): readonly OrchestratedSubagentRun[] => {
      if (!parentSessionId || !Array.isArray(runs)) return []
      return runs.filter(item => item.parentSessionId === parentSessionId)
    },
    [runs],
  )

  const value = useMemo<OrchestrationContextValue>(
    () => ({
      settings,
      runs,
      saving,
      error,
      runsForParent,
      updateSettings,
      cancelRun,
      refresh,
    }),
    [cancelRun, error, refresh, runs, runsForParent, saving, settings, updateSettings],
  )

  return <OrchestrationContext.Provider value={value}>{children}</OrchestrationContext.Provider>
}

/** 可选读取多 Agent 编排上下文；未挂载时安全返回 null。 */
export function useOptionalOrchestration(): OrchestrationContextValue | null {
  return useContext(OrchestrationContext)
}
