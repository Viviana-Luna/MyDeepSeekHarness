/**
 * 空会话预设栏右侧的独立「ACP 智能体」入口按钮：与原生预设滑块物理分离，
 * 点击展开已启用的 ACP 智能体菜单并切换至对应外部代理草稿，在 ACP 草稿态下高亮显示当前智能体。
 * 运行在 renderer；仅依赖可选 `useOptionalAcp()` 上下文，脱离 `AcpProvider` 时安全静默隐藏。
 */
import { Bot, Check, ChevronDown, LoaderCircle } from 'lucide-react'
import { GlassTextSwap } from 'my-liquid-glass-ui'
import { useCallback, useId, useRef, useState } from 'react'
import { isAcpProbeAuthRequired } from '../../../../../features/acp/acp-auth.ts'
import { useOptionalAcp } from '../../../../../features/acp/AcpProvider.tsx'
import type { AcpEngineProfile, AcpProbeResult } from '../../../../../features/acp/acp-types.ts'
import { AnchoredMenu } from '../../../../../shared/ui/AnchoredMenu.tsx'
import { GlassControlLayer } from '../../../../../shared/ui/GlassControlSurface.tsx'
import styles from './SessionPresetPicker.module.css'

function probeSummaryText(
  probe: AcpProbeResult | undefined,
  flags: {
    readonly probing: boolean
    readonly installing: boolean
    readonly authenticating: boolean
    readonly loggingOut: boolean
  },
): string {
  if (flags.installing) return '正在自动安装 CLI…'
  if (flags.authenticating) return '正在登录授权…'
  if (flags.loggingOut) return '正在退出登录…'
  if (flags.probing) return '正在探测…'
  if (probe?.available) {
    const label = probe.agentName ?? '已就绪'
    return probe.agentVersion ? `${label} ${probe.agentVersion}` : label
  }
  if (isAcpProbeAuthRequired(probe)) return '等待登录授权'
  if (probe && !probe.available) return probe.error ?? '未检测到可用 CLI'
  return '选择后连接'
}

/** 渲染位于空会话预设滑块右侧的独立「ACP 智能体」下拉按钮。 */
export function AcpPresetTrigger({
  active,
  projectId,
  disabled,
}: {
  readonly active: boolean
  readonly projectId: string | null
  readonly disabled: boolean
}) {
  const acp = useOptionalAcp()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  const dismiss = useCallback(() => setOpen(false), [])

  if (acp === null || !acp.enabled) return null

  const selectableProfiles = acp.profiles.filter(profile => !profile.disabled)
  const activeProfile: AcpEngineProfile | undefined =
    acp.profiles.find(item => item.id === acp.selectedProfileId) ??
    selectableProfiles[0] ??
    acp.profiles[0]
  const activeProbe = activeProfile ? acp.probes[activeProfile.id] : undefined
  const isProbing = activeProfile !== undefined && acp.probingProfileId === activeProfile.id
  const isInstalling = activeProfile !== undefined && acp.installingProfileId === activeProfile.id
  const isAuthenticating =
    activeProfile !== undefined && acp.authenticatingProfileId === activeProfile.id
  const isLoggingOut = activeProfile !== undefined && acp.loggingOutProfileId === activeProfile.id
  const isBusyActive = isProbing || isInstalling || isAuthenticating || isLoggingOut
  const triggerDisabled = disabled || acp.busy
  const triggerLabel = active ? (activeProfile?.name ?? 'ACP 智能体') : 'ACP 智能体'

  const handleToggle = (): void => {
    if (triggerDisabled) return
    setOpen(current => {
      const next = !current
      if (next && activeProfile && !acp.probes[activeProfile.id] && !acp.probingProfileId) {
        void acp.probeProfile(activeProfile.id)
      }
      return next
    })
  }

  const handleSelectProfile = (profile: AcpEngineProfile): void => {
    acp.selectProfile(profile.id)
    if (!acp.probes[profile.id]) void acp.probeProfile(profile.id)
    if (!active) acp.openNewDraft(projectId ?? undefined)
    dismiss()
    triggerRef.current?.focus()
  }

  return (
    <>
      <button
        ref={triggerRef}
        data-glass-host=""
        type="button"
        className={styles.acpTrigger}
        data-acp-preset-trigger="true"
        data-active={active ? 'true' : undefined}
        aria-label="ACP 智能体"
        aria-pressed={active}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={triggerDisabled}
        title={
          active
            ? `当前 ACP 智能体：${triggerLabel}（${probeSummaryText(activeProbe, {
                probing: isProbing,
                installing: isInstalling,
                authenticating: isAuthenticating,
                loggingOut: isLoggingOut,
              })}）`
            : '选择 ACP 智能体开始对话'
        }
        onClick={handleToggle}
      >
        <GlassControlLayer disabled={triggerDisabled} active={active || open} />
        {isBusyActive ? (
          <LoaderCircle className={styles.acpSpinner} size={14} aria-hidden="true" />
        ) : (
          <Bot size={14} aria-hidden="true" />
        )}
        <span className={styles.acpTriggerLabel}>
          <GlassTextSwap text={triggerLabel} />
        </span>
        {active && !isBusyActive && activeProbe && (
          <i
            className={activeProbe.available ? styles.acpDotOk : styles.acpDotErr}
            aria-hidden="true"
          />
        )}
        <ChevronDown
          size={12}
          className={open ? styles.acpChevronOpen : styles.acpChevron}
          aria-hidden="true"
        />
      </button>
      <AnchoredMenu
        id={menuId}
        open={open && !triggerDisabled}
        anchorRef={triggerRef}
        side="bottom"
        align="end"
        motion="morph"
        className={styles.menu!}
        label="选择 ACP 智能体"
        onDismiss={dismiss}
      >
        {selectableProfiles.length === 0 ? (
          <span className={styles.acpEmpty}>暂无可用 ACP 智能体，请前往插件管理启用。</span>
        ) : (
          selectableProfiles.map(profile => {
            const selected = active && profile.id === acp.selectedProfileId
            const probe = acp.probes[profile.id]
            const probing = acp.probingProfileId === profile.id
            const installing = acp.installingProfileId === profile.id
            const authenticating = acp.authenticatingProfileId === profile.id
            const loggingOut = acp.loggingOutProfileId === profile.id
            return (
              <button
                key={profile.id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => handleSelectProfile(profile)}
              >
                <span className={styles.acpOptionMain}>
                  <strong>{profile.name}</strong>
                  <small>
                    {probeSummaryText(probe, { probing, installing, authenticating, loggingOut })}
                  </small>
                </span>
                {selected && <Check size={14} aria-hidden="true" />}
              </button>
            )
          })
        )}
      </AnchoredMenu>
    </>
  )
}
