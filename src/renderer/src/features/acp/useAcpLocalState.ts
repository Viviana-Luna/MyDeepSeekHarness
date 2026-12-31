/**
 * ACP 本地 UI 状态 Hook：集中持有配置、探测、目录、草稿选型、历史列表与弹窗开关，
 * 并在切换引擎或模型时保持草稿选型与推理等级合法回退。
 * 运行在 renderer；仅管理 React 本地状态，无外部副作用。
 */
import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import {
  resolveAcpModelEfforts,
  type AcpEngineProfile,
  type AcpHistorySessionItem,
  type AcpProbeResult,
  type AcpProfileCatalog,
} from './acp-types.ts'

function useSyncAcpDraftCatalog(input: {
  readonly selectedProfileId: string
  readonly activeCatalog: AcpProfileCatalog | undefined
  readonly draftModelId: string | null
  readonly setDraftModelId: Dispatch<SetStateAction<string | null>>
  readonly setDraftModeId: Dispatch<SetStateAction<string | null>>
  readonly setDraftThoughtLevelId: Dispatch<SetStateAction<string | null>>
}): void {
  const {
    selectedProfileId,
    activeCatalog,
    draftModelId,
    setDraftModelId,
    setDraftModeId,
    setDraftThoughtLevelId,
  } = input
  useEffect(() => {
    setDraftModelId(current => {
      const models = activeCatalog?.availableModels ?? []
      if (current && models.some(item => item.id === current)) return current
      return activeCatalog?.defaultModelId ?? models[0]?.id ?? null
    })
    setDraftModeId(current => {
      const modes = activeCatalog?.availableModes ?? []
      if (current && modes.some(item => item.id === current)) return current
      return activeCatalog?.defaultModeId ?? modes[0]?.id ?? null
    })
  }, [selectedProfileId, activeCatalog, setDraftModelId, setDraftModeId])

  useEffect(() => {
    setDraftThoughtLevelId(current => {
      const models = activeCatalog?.availableModels ?? []
      const targetModelId = draftModelId ?? activeCatalog?.defaultModelId ?? models[0]?.id ?? null
      const selectedModel = models.find(item => item.id === targetModelId)
      const efforts = resolveAcpModelEfforts(
        selectedModel,
        activeCatalog?.availableThoughtLevels ?? [],
      )
      if (efforts.length === 0) return null
      if (current && efforts.some(item => item.id === current)) return current
      const fallback = activeCatalog?.defaultThoughtLevelId
      if (fallback && efforts.some(item => item.id === fallback)) return fallback
      return efforts[0]?.id ?? null
    })
  }, [selectedProfileId, activeCatalog, draftModelId, setDraftThoughtLevelId])
}

function useAcpProfileModalState() {
  const [profileModalOpen, setProfileModalOpen] = useState(false)
  const [editingProfile, setEditingProfile] = useState<AcpEngineProfile | null>(null)
  const openProfileModal = useCallback((profile: AcpEngineProfile | null) => {
    setEditingProfile(profile)
    setProfileModalOpen(true)
  }, [])
  const closeProfileModal = useCallback(() => {
    setProfileModalOpen(false)
    setEditingProfile(null)
  }, [])
  return { profileModalOpen, editingProfile, openProfileModal, closeProfileModal }
}

/** 维护 ACP Provider 内部的引擎、草稿选型、历史、活动列表与错误状态集合。 */
export function useAcpLocalState() {
  const [enabled, setEnabledState] = useState(true)
  const [togglingEnabled, setTogglingEnabled] = useState(false)
  const [profiles, setProfiles] = useState<readonly AcpEngineProfile[]>([])
  const [probes, setProbes] = useState<Record<string, AcpProbeResult>>({})
  const [catalogs, setCatalogs] = useState<Record<string, AcpProfileCatalog>>({})
  const [selectedProfileId, setSelectedProfileId] = useState('builtin-antigravity')
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null)
  const [draftModelId, setDraftModelId] = useState<string | null>(null)
  const [draftThoughtLevelId, setDraftThoughtLevelId] = useState<string | null>(null)
  const [draftModeId, setDraftModeId] = useState<string | null>(null)
  const [draftTurbo, setDraftTurbo] = useState(false)
  const [history, setHistory] = useState<readonly AcpHistorySessionItem[]>([])
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [sessionOrder, setSessionOrder] = useState<readonly string[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [probingProfileId, setProbingProfileId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const modal = useAcpProfileModalState()

  useSyncAcpDraftCatalog({
    selectedProfileId,
    activeCatalog: catalogs[selectedProfileId],
    draftModelId,
    setDraftModelId,
    setDraftModeId,
    setDraftThoughtLevelId,
  })
  const clearError = useCallback(() => setError(null), [])

  return {
    enabled,
    setEnabledState,
    togglingEnabled,
    setTogglingEnabled,
    profiles,
    setProfiles,
    probes,
    setProbes,
    catalogs,
    setCatalogs,
    selectedProfileId,
    setSelectedProfileId,
    draftProjectId,
    setDraftProjectId,
    draftModelId,
    setDraftModelId,
    draftThoughtLevelId,
    setDraftThoughtLevelId,
    draftModeId,
    setDraftModeId,
    draftTurbo,
    setDraftTurbo,
    history,
    setHistory,
    loadingHistory,
    setLoadingHistory,
    sessionOrder,
    setSessionOrder,
    activeSessionId,
    setActiveSessionId,
    busy,
    setBusy,
    probingProfileId,
    setProbingProfileId,
    error,
    setError,
    ...modal,
    clearError,
  }
}
