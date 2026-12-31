/**
 * 跨引擎会话交接全局 Provider：运行在 renderer。
 * 向会话列表、顶栏标签右键菜单等入口暴露 `openHandoff(source)`，统一装配可选原生 Preset/模型与 ACP 代理，
 * 调用后台 `buildHandoff` 生成受限上下文，并支持单目标或多目标并行启动承接会话。
 */
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { useOptionalAcp } from '../acp/AcpProvider.tsx'
import { parseAgentPresetRoster, type AgentPresetRoster } from '../settings/settings-model.ts'
import {
  SessionHandoffDialog,
  type HandoffModelOption,
  type HandoffSourceDescriptor,
  type HandoffSubmitPayload,
  type HandoffTargetOption,
} from './SessionHandoffDialog.tsx'

/** 跨引擎会话交接上下文接口。 */
export interface SessionHandoffContextValue {
  openHandoff(source: HandoffSourceDescriptor): void
}

const SessionHandoffContext = createContext<SessionHandoffContextValue | null>(null)

/** 挂载全局「在新会话中继续」弹窗与并行交接编排器。 */
export function SessionHandoffProvider({ children }: { readonly children: ReactNode }) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const acp = useOptionalAcp()
  const [source, setSource] = useState<HandoffSourceDescriptor | null>(null)
  const [presetRoster, setPresetRoster] = useState<AgentPresetRoster | null>(null)

  const openHandoff = useCallback(
    (descriptor: HandoffSourceDescriptor) => {
      setSource(descriptor)
      void store.loadSessionModels(false, snapshot.selectedSessionId ?? undefined)
      if (typeof store.callHost === 'function') {
        void store
          .callHost('listAgentPresets', {})
          .then(raw => setPresetRoster(parseAgentPresetRoster(raw)))
          .catch(() => undefined)
      }
    },
    [snapshot.selectedSessionId, store],
  )

  const targets = useMemo<readonly HandoffTargetOption[]>(() => {
    const list: HandoffTargetOption[] = [
      {
        id: 'native:default',
        kind: 'native',
        label: 'MyDSH 原生智能体',
        badge: '原生 · 默认预设',
      },
    ]
    const presets = presetRoster?.presets ?? []
    for (const preset of presets) {
      if (preset.broken !== undefined || preset.isDefault) continue
      list.push({
        id: `native:preset:${preset.id}`,
        kind: 'native',
        label: preset.name ?? preset.id,
        badge: '原生预设',
        agentPreset: preset.id,
      })
    }
    if (acp?.enabled) {
      for (const profile of acp.profiles) {
        if (profile.disabled) continue
        list.push({
          id: `acp:${profile.id}`,
          kind: 'acp',
          label: profile.name,
          badge: 'ACP 代理',
          profileId: profile.id,
        })
      }
    }
    return list
  }, [acp?.enabled, acp?.profiles, presetRoster?.presets])

  const nativeModels = useMemo<readonly HandoffModelOption[]>(() => {
    const groups = snapshot.sessionModels?.groups ?? []
    const options: HandoffModelOption[] = []
    for (const group of groups) {
      for (const model of group.models) {
        options.push({
          key: `${group.id}::${model.id}`,
          provider: group.id,
          model: model.id,
          label: `${group.name} / ${model.name}`,
        })
      }
    }
    return options
  }, [snapshot.sessionModels?.groups])

  const defaultModelKey = useMemo(() => {
    const current = snapshot.sessionModels?.current
    return current ? `${current.provider}::${current.model}` : ''
  }, [snapshot.sessionModels?.current])

  const handleLaunch = useCallback(
    async (payload: HandoffSubmitPayload) => {
      const api = window.dshDesktop?.sessionHandoff
      if (!api) throw new Error('当前环境暂不支持会话交接服务')
      const built = await api.buildHandoff({
        sourceRefId: payload.source.refId,
        projectId: payload.source.projectId,
        cwd: payload.source.cwd ?? null,
        elements: payload.elements,
        ...(payload.instructions ? { instructions: payload.instructions } : {}),
      })
      const launches = payload.targets.map(async (target, index) => {
        if (target.kind === 'native') {
          const createdId = await store.launchHandoffSession({
            projectId: payload.source.projectId,
            cwd: payload.source.cwd ?? null,
            ...(target.agentPreset ? { agentPreset: target.agentPreset } : {}),
            ...(target.modelSelection ? { modelSelection: target.modelSelection } : {}),
            prompt: built.prompt,
            activate: index === 0,
          })
          if (createdId === null) throw new Error(`启动原生交接会话「${target.label}」失败`)
          return
        }
        if (!acp || !target.profileId) {
          throw new Error(`ACP 引擎「${target.label}」当前不可用`)
        }
        const ok = await acp.startNewSession({
          ...(payload.source.projectId ? { projectId: payload.source.projectId } : {}),
          profileId: target.profileId,
          initialPrompt: built.prompt,
        })
        if (!ok) throw new Error(`启动 ACP 交接会话「${target.label}」失败`)
      })
      const settled = await Promise.allSettled(launches)
      const firstError = settled.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      )
      if (firstError !== undefined && settled.every(item => item.status === 'rejected')) {
        throw firstError.reason instanceof Error
          ? firstError.reason
          : new Error(String(firstError.reason))
      }
    },
    [acp, store],
  )

  const value = useMemo<SessionHandoffContextValue>(() => ({ openHandoff }), [openHandoff])

  return (
    <SessionHandoffContext.Provider value={value}>
      {children}
      <SessionHandoffDialog
        open={source !== null}
        source={source}
        targets={targets}
        nativeModels={nativeModels}
        defaultModelKey={defaultModelKey}
        onCancel={() => setSource(null)}
        onLaunch={handleLaunch}
      />
    </SessionHandoffContext.Provider>
  )
}

/** 安全读取全局会话交接入口（脱离 Provider 时返回 `null`）。 */
export function useOptionalSessionHandoff(): SessionHandoffContextValue | null {
  return useContext(SessionHandoffContext)
}
