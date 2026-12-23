/**
 * 输入框上方贴底模式使用的紧凑预设/ACP 合并下拉选择器：
 * 与工作区、Git 分支胶囊保持同高（28px）与同材质，靠右对齐，点击后向上展开分组菜单切换原生预设或 ACP 智能体。
 * 运行在 renderer；仅维护菜单展开状态，依赖可选 `useOptionalAcp()` 上下文。
 */
import { Bot, Check, ChevronDown, LoaderCircle, Sparkles } from 'lucide-react'
import { useCallback, useId, useRef, useState } from 'react'
import { isAcpProbeAuthRequired } from '../../../../../features/acp/acp-auth.ts'
import { useOptionalAcp } from '../../../../../features/acp/AcpProvider.tsx'
import type { AcpEngineProfile, AcpProbeResult } from '../../../../../features/acp/acp-types.ts'
import barStyles from '../../../../../features/composer/ComposerWorkspaceBar.module.css'
import type { AgentPresetRoster } from '../../../../../features/settings/settings-model.ts'
import { AnchoredMenu } from '../../../../../shared/ui/AnchoredMenu.tsx'
import { GlassControlLayer } from '../../../../../shared/ui/GlassControlSurface.tsx'
import styles from './SessionPresetPicker.module.css'

function joinClasses(...names: readonly (string | undefined | false)[]): string {
  return names.filter(Boolean).join(' ')
}

function acpProbeSummary(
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

function resolveCompactTriggerTitle(input: {
  readonly triggerLabel: string
  readonly acpDraft: boolean
  readonly acpEnabled: boolean
  readonly error: string | null
}): string {
  const { triggerLabel, acpDraft, acpEnabled, error } = input
  if (error) return `${triggerLabel}（${error}）`
  if (acpDraft) return `当前 ACP 智能体：${triggerLabel}，点击切换预设或智能体`
  const suffix = acpEnabled ? '或 ACP 智能体' : ''
  return `当前会话预设：${triggerLabel}，点击切换预设${suffix}`
}

function CompactTriggerIcon(props: { readonly busy: boolean; readonly acpDraft: boolean }) {
  if (props.busy) return <LoaderCircle className="spin" size={13} aria-hidden="true" />
  if (props.acpDraft) return <Bot size={13} aria-hidden="true" />
  return <Sparkles size={13} aria-hidden="true" />
}

/** 贴底同栏紧凑预设下拉触发器属性。 */
export interface SessionPresetCompactTriggerProps {
  readonly roster: AgentPresetRoster | null
  readonly selectedPresetId: string | undefined
  readonly acpDraft: boolean
  readonly projectId: string | null
  readonly disabled: boolean
  readonly acpDisabled: boolean
  readonly saving: boolean
  readonly error: string | null
  readonly onSelectPreset: (id: string) => void
}

function SessionPresetCompactMenuContent(props: {
  readonly presets: AgentPresetRoster['presets']
  readonly selectedPresetId: string | undefined
  readonly acpDraft: boolean
  readonly disabled: boolean
  readonly acpDisabled: boolean
  readonly acp: ReturnType<typeof useOptionalAcp>
  readonly selectableProfiles: readonly AcpEngineProfile[]
  readonly onSelectPreset: (id: string) => void
  readonly onSelectProfile: (profile: AcpEngineProfile) => void
}) {
  const {
    presets,
    selectedPresetId,
    acpDraft,
    disabled,
    acpDisabled,
    acp,
    selectableProfiles,
    onSelectPreset,
    onSelectProfile,
  } = props
  const acpEnabled = acp !== null && acp.enabled
  return (
    <>
      {presets.length > 0 && (
        <>
          <span className={styles.menuSectionLabel}>会话预设</span>
          {presets.map(preset => {
            const checked = !acpDraft && preset.id === selectedPresetId
            return (
              <button
                key={preset.id}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                disabled={disabled || preset.broken !== undefined}
                title={preset.broken ?? preset.description ?? preset.name ?? preset.id}
                onClick={() => onSelectPreset(preset.id)}
              >
                <span className={styles.acpOptionMain}>
                  <strong>{preset.name ?? preset.id}</strong>
                  {(preset.broken ?? preset.description) && (
                    <small>{preset.broken ?? preset.description}</small>
                  )}
                </span>
                {checked && <Check size={14} aria-hidden="true" />}
              </button>
            )
          })}
        </>
      )}
      {acpEnabled && (
        <>
          {presets.length > 0 && <hr className={styles.menuDivider} />}
          <span className={styles.menuSectionLabel}>ACP 智能体</span>
          {selectableProfiles.length === 0 ? (
            <span className={styles.acpEmpty}>暂无可用 ACP 智能体，请前往插件管理启用。</span>
          ) : (
            selectableProfiles.map(profile => {
              const checked = acpDraft && profile.id === acp.selectedProfileId
              const summary = acpProbeSummary(acp.probes[profile.id], {
                probing: acp.probingProfileId === profile.id,
                installing: acp.installingProfileId === profile.id,
                authenticating: acp.authenticatingProfileId === profile.id,
                loggingOut: acp.loggingOutProfileId === profile.id,
              })
              return (
                <button
                  key={profile.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  disabled={acpDisabled || acp.busy}
                  onClick={() => onSelectProfile(profile)}
                >
                  <span className={styles.acpOptionMain}>
                    <strong>{profile.name}</strong>
                    <small>{summary}</small>
                  </span>
                  {checked && <Check size={14} aria-hidden="true" />}
                </button>
              )
            })
          )}
        </>
      )}
    </>
  )
}

/** 渲染与工作区/分支同行的紧凑预设与 ACP 下拉胶囊，点击向上展开分组选择菜单。 */
export function SessionPresetCompactTrigger({
  roster,
  selectedPresetId,
  acpDraft,
  projectId,
  disabled,
  acpDisabled,
  saving,
  error,
  onSelectPreset,
}: SessionPresetCompactTriggerProps) {
  const acp = useOptionalAcp()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  const dismiss = useCallback(() => setOpen(false), [])

  const acpEnabled = acp !== null && acp.enabled
  const selectableProfiles = acpEnabled ? acp.profiles.filter(profile => !profile.disabled) : []
  const activeProfile: AcpEngineProfile | undefined = acpEnabled
    ? (acp.profiles.find(item => item.id === acp.selectedProfileId) ??
      selectableProfiles[0] ??
      acp.profiles[0])
    : undefined
  const activeProbe = activeProfile && acpEnabled ? acp.probes[activeProfile.id] : undefined
  const isBusyAcp =
    acpEnabled &&
    activeProfile !== undefined &&
    (acp.probingProfileId === activeProfile.id ||
      acp.installingProfileId === activeProfile.id ||
      acp.authenticatingProfileId === activeProfile.id ||
      acp.loggingOutProfileId === activeProfile.id)

  const selectedPreset = roster?.presets.find(item => item.id === selectedPresetId)
  const triggerLabel = acpDraft
    ? (activeProfile?.name ?? 'ACP 智能体')
    : (selectedPreset?.name ?? selectedPresetId ?? '会话预设')
  const presets = roster?.presets ?? []
  const hasAnyOptions = presets.length > 0 || acpEnabled
  const triggerDisabled =
    !hasAnyOptions || (disabled && (!acpEnabled || acpDisabled || acp.busy)) || saving

  const handleToggle = (): void => {
    if (triggerDisabled) return
    setOpen(current => {
      const next = !current
      if (
        next &&
        acpEnabled &&
        activeProfile &&
        !acp.probes[activeProfile.id] &&
        !acp.probingProfileId
      ) {
        void acp.probeProfile(activeProfile.id)
      }
      return next
    })
  }

  const handleSelectProfile = (profile: AcpEngineProfile): void => {
    if (!acpEnabled) return
    acp.selectProfile(profile.id)
    if (!acp.probes[profile.id]) void acp.probeProfile(profile.id)
    if (!acpDraft) acp.openNewDraft(projectId ?? undefined)
    dismiss()
    triggerRef.current?.focus()
  }

  const handleSelectNativePreset = (id: string): void => {
    dismiss()
    triggerRef.current?.focus()
    onSelectPreset(id)
  }

  const triggerTitle = resolveCompactTriggerTitle({ triggerLabel, acpDraft, acpEnabled, error })

  return (
    <>
      <button
        ref={triggerRef}
        data-glass-host=""
        type="button"
        className={joinClasses(barStyles.pill, styles.compactTrigger)}
        data-preset-compact-trigger="true"
        data-acp-active={acpDraft ? 'true' : undefined}
        aria-label={`会话预设：${triggerLabel}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-busy={saving || undefined}
        disabled={triggerDisabled}
        title={triggerTitle}
        onClick={handleToggle}
      >
        <GlassControlLayer disabled={triggerDisabled} active={open || acpDraft} />
        <CompactTriggerIcon busy={saving || (acpDraft && isBusyAcp)} acpDraft={acpDraft} />
        <span className={barStyles.label}>{triggerLabel}</span>
        {acpDraft && !isBusyAcp && activeProbe && (
          <i
            className={activeProbe.available ? styles.acpDotOk : styles.acpDotErr}
            aria-hidden="true"
          />
        )}
        <ChevronDown
          size={12}
          className={joinClasses(barStyles.chevron, open && barStyles.chevronOpen)}
          aria-hidden="true"
        />
      </button>
      <AnchoredMenu
        id={menuId}
        open={open && !triggerDisabled}
        anchorRef={triggerRef}
        side="top"
        align="end"
        motion="morph"
        className={joinClasses(styles.menu, styles.compactMenu)}
        label="选择会话预设"
        onDismiss={dismiss}
      >
        <SessionPresetCompactMenuContent
          presets={presets}
          selectedPresetId={selectedPresetId}
          acpDraft={acpDraft}
          disabled={disabled}
          acpDisabled={acpDisabled}
          acp={acp}
          selectableProfiles={selectableProfiles}
          onSelectPreset={handleSelectNativePreset}
          onSelectProfile={handleSelectProfile}
        />
      </AnchoredMenu>
    </>
  )
}
