/**
 * 内置 Antigravity CLI 自动安装与首次缺失自动触发 Hook：运行在 renderer。
 * 当用户进入 ACP 视图且探测发现本机未安装默认 `agy` CLI 时，每个应用会话至多自动安装一次；
 * 同时暴露手动一键安装/重试入口，安装完成后立即同步最新的探测结果与目录缓存。
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { catalogFromProbe, mergeCatalogMap } from './acp-catalog-merge.ts'
import { installBuiltinAcpCli } from './acp-client.ts'
import {
  canAutoInstallAcpProfile,
  formatAcpError,
  type AcpEngineProfile,
  type AcpInstallBuiltinResult,
  type AcpProbeResult,
  type AcpProfileCatalog,
} from './acp-types.ts'

/** 驱动内置 Antigravity CLI 自动安装所需的受控状态依赖。 */
export interface UseAcpBuiltinInstallInput {
  readonly hostReady: boolean
  readonly enabled: boolean
  readonly inAcpView: boolean
  readonly profiles: readonly AcpEngineProfile[]
  readonly probes: Readonly<Record<string, AcpProbeResult>>
  readonly probingProfileId: string | null
  readonly setProbes: Dispatch<SetStateAction<Record<string, AcpProbeResult>>>
  readonly setCatalogs: Dispatch<SetStateAction<Record<string, AcpProfileCatalog>>>
  readonly setError: (message: string | null) => void
}

/** 管理内置 Antigravity CLI 的安装中状态、单次自动触发保护与手动重试动作。 */
export function useAcpBuiltinInstall(input: UseAcpBuiltinInstallInput): {
  readonly installingProfileId: string | null
  readonly installBuiltinCli: (profileId: string) => Promise<AcpInstallBuiltinResult | null>
} {
  const {
    hostReady,
    enabled,
    inAcpView,
    profiles,
    probes,
    probingProfileId,
    setProbes,
    setCatalogs,
    setError,
  } = input
  const [installingProfileId, setInstallingProfileId] = useState<string | null>(null)
  const installingRef = useRef<string | null>(null)
  const autoAttemptedRef = useRef(new Set<string>())
  const mountedRef = useRef(true)

  useEffect(
    () => () => {
      mountedRef.current = false
    },
    [],
  )

  const installBuiltinCli = useCallback(
    async (profileId: string): Promise<AcpInstallBuiltinResult | null> => {
      if (installingRef.current === profileId) return null
      autoAttemptedRef.current.add(profileId)
      installingRef.current = profileId
      setInstallingProfileId(profileId)
      setError(null)
      try {
        const result = await installBuiltinAcpCli(profileId)
        if (!mountedRef.current) return result
        setProbes(prev => ({ ...prev, [result.probe.profileId]: result.probe }))
        const catalog = catalogFromProbe(result.probe)
        if (catalog) setCatalogs(prev => mergeCatalogMap(prev, [catalog]))
        return result
      } catch (cause) {
        if (mountedRef.current) {
          setError(formatAcpError(cause, '自动安装 Antigravity CLI 失败'))
        }
        return null
      } finally {
        if (installingRef.current === profileId) installingRef.current = null
        if (mountedRef.current) {
          setInstallingProfileId(current => (current === profileId ? null : current))
        }
      }
    },
    [setCatalogs, setError, setProbes],
  )

  useEffect(() => {
    if (!hostReady || !enabled || !inAcpView) return
    if (probingProfileId !== null || installingRef.current !== null) return
    const missing = profiles.find(
      profile =>
        !profile.disabled &&
        !autoAttemptedRef.current.has(profile.id) &&
        canAutoInstallAcpProfile(profile, probes[profile.id]),
    )
    if (!missing) return
    void installBuiltinCli(missing.id)
  }, [enabled, hostReady, inAcpView, installBuiltinCli, probes, probingProfileId, profiles])

  return { installingProfileId, installBuiltinCli }
}
