/**
 * ACP 输入区控件集合：
 * - `AcpComposerBar`：位于输入框正上方的 ACP 引擎选择器，仅草稿阶段展示，进入活动会话后隐藏；
 * - `AcpModeSelector`：位于底栏左侧的权限与 Turbo 模式选择器，开启 Turbo 前需经风险确认弹窗；
 * - 转发 `AcpModelSelector` 与 `AcpComposerReadings`。
 */
import { Checkbox, Modal } from 'antd'
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  LoaderCircle,
  ShieldCheck,
  Zap,
} from 'lucide-react'
import { GlassTextSwap } from 'my-liquid-glass-ui'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AnchoredMenu } from '../../shared/ui/AnchoredMenu.tsx'
import { GlassControlLayer } from '../../shared/ui/GlassControlSurface.tsx'
import styles from '../composer/ComposerControls.module.css'
import barStyles from '../composer/ComposerWorkspaceBar.module.css'
import { useAcp } from './AcpProvider.tsx'
import {
  localizeAcpMode,
  type AcpEngineProfile,
  type AcpOptionItem,
  type AcpProbeResult,
} from './acp-types.ts'

export { AcpComposerReadings } from './AcpComposerReadings.tsx'
export { AcpModelSelector } from './AcpModelSelector.tsx'

function joinClasses(...names: readonly (string | undefined | false)[]): string {
  return names.filter(Boolean).join(' ')
}

function probeSummaryText(
  probe: AcpProbeResult | undefined,
  probing: boolean,
  installing = false,
): string {
  if (installing) return '正在自动安装 CLI…'
  if (probing) return '正在探测…'
  if (probe?.available) {
    const label = probe.agentName ?? '已就绪'
    return probe.agentVersion ? `${label} ${probe.agentVersion}` : label
  }
  if (probe && !probe.available) return probe.error ?? '未检测到可用 CLI'
  return '尚未探测'
}

function isTurboModeItem(mode: AcpOptionItem): boolean {
  const key = mode.id.trim().toLowerCase()
  const nameKey = mode.name.trim().toLowerCase()
  return key === 'turbo' || nameKey === 'turbo'
}

/**
 * 输入框正上方的 ACP 引擎栏：仅草稿阶段展示并允许自由选择 ACP 引擎，进入活动会话后不再占用空间。
 */
export function AcpComposerBar(props: {
  readonly sessionId: string | null
  readonly sessionProfileId?: string | null | undefined
  readonly sessionProfileName?: string | undefined
  readonly disabled: boolean
}) {
  const { sessionId, sessionProfileId = null, sessionProfileName, disabled } = props
  const acp = useAcp()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const dismiss = useCallback(() => setOpen(false), [])

  const isLocked = sessionId !== null
  useEffect(() => {
    if (isLocked || disabled) setOpen(false)
  }, [disabled, isLocked])

  // 已进入具体 ACP 会话时引擎已确定，不再在输入框上方保留锁定胶囊。
  if (isLocked) return null

  const selectableProfiles = acp.profiles.filter(profile => !profile.disabled)
  const currentId = sessionProfileId ?? acp.selectedProfileId
  const activeProfile: AcpEngineProfile | undefined =
    acp.profiles.find(item => item.id === currentId) ?? selectableProfiles[0] ?? acp.profiles[0]
  const activeProbe = activeProfile ? acp.probes[activeProfile.id] : undefined
  const isProbing = activeProfile !== undefined && acp.probingProfileId === activeProfile.id
  const isInstalling = activeProfile !== undefined && acp.installingProfileId === activeProfile.id
  const engineLabel = sessionProfileName ?? activeProfile?.name ?? 'ACP 引擎'

  const handleSelectProfile = (profile: AcpEngineProfile): void => {
    acp.selectProfile(profile.id)
    if (!acp.probes[profile.id]) void acp.probeProfile(profile.id)
    dismiss()
    triggerRef.current?.focus()
  }

  return (
    <div
      className={joinClasses('composer-workspace-bar', barStyles.bar, 'acp-composer-bar')}
      data-acp-composer-bar="true"
      data-acp-engine-locked="false"
      role="group"
      aria-label="当前 ACP 引擎"
    >
      <button
        ref={triggerRef}
        data-glass-host=""
        type="button"
        className={joinClasses(barStyles.pill, 'acp-engine-pill')}
        aria-label="选择 ACP 引擎"
        title={probeSummaryText(activeProbe, isProbing, isInstalling)}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(value => !value)}
      >
        <GlassControlLayer disabled={disabled} active={open} />
        {isProbing || isInstalling ? (
          <LoaderCircle className="spin" size={13} aria-hidden="true" />
        ) : (
          <Bot size={13} aria-hidden="true" />
        )}
        <span className={barStyles.label}>
          <GlassTextSwap text={engineLabel} />
        </span>
        {!isProbing && !isInstalling && activeProbe && (
          <i
            className={activeProbe.available ? 'acp-dot acp-dot--ok' : 'acp-dot acp-dot--err'}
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
        open={open}
        anchorRef={triggerRef}
        side="top"
        align="start"
        motion="morph"
        onDismiss={dismiss}
        label="ACP 引擎"
        className={joinClasses(styles.menu, styles.modelMenu)}
      >
        <div className={styles.modelList}>
          {selectableProfiles.length === 0 ? (
            <p className={styles.empty}>暂无可用引擎，请前往插件管理 → ACP 外部代理启用。</p>
          ) : (
            selectableProfiles.map(profile => {
              const selected = profile.id === currentId
              const probe = acp.probes[profile.id]
              const probing = acp.probingProfileId === profile.id
              const installing = acp.installingProfileId === profile.id
              return (
                <button
                  key={profile.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className={styles.modelOption}
                  onClick={() => handleSelectProfile(profile)}
                >
                  <span className="acp-menu-row">
                    <span className="acp-menu-row__main">
                      <strong>{profile.name}</strong>
                      <small>{probeSummaryText(probe, probing, installing)}</small>
                    </span>
                    {selected && <Check size={14} aria-hidden="true" />}
                  </span>
                </button>
              )
            })
          )}
        </div>
      </AnchoredMenu>
    </div>
  )
}

function AcpTurboConfirmModal(props: {
  readonly open: boolean
  readonly disabled: boolean
  readonly acknowledged: boolean
  readonly onAcknowledgedChange: (checked: boolean) => void
  readonly onCancel: () => void
  readonly onConfirm: () => void
}) {
  const { open, disabled, acknowledged, onAcknowledgedChange, onCancel, onConfirm } = props
  return (
    <Modal
      className={styles.permissionDialog!}
      classNames={{
        container: 'mydsh-glass-dialog',
        mask: 'mydsh-glass-mask',
        header: styles.permissionHeader!,
        footer: styles.permissionFooter!,
      }}
      title={
        <span className={styles.riskTitle}>
          <AlertTriangle size={20} aria-hidden="true" />
          启用 Turbo 模式？
        </span>
      }
      open={open}
      centered
      width="min(440px, calc(100vw - 32px))"
      destroyOnHidden
      mask={{ closable: false }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      okText="启用 Turbo 模式"
      cancelText="取消"
      cancelButtonProps={{ 'aria-label': '取消', className: styles.permissionCancel! }}
      okButtonProps={{
        danger: true,
        className: styles.permissionConfirm!,
        disabled: !acknowledged || disabled,
      }}
      onCancel={onCancel}
      onOk={onConfirm}
    >
      <p className={styles.riskDescription}>
        启用后，当前 ACP
        会话会自动批准外部引擎发起的文件编辑与终端命令权限请求，不再逐次弹窗打断；MyDSH
        桥接的数据库写入、SSH 高危命令等确认底线仍会保留。
      </p>
      <Checkbox
        className={styles.riskAcknowledgement!}
        checked={acknowledged}
        onChange={event => onAcknowledgedChange(event.target.checked)}
      >
        我已了解风险，并愿意继续
      </Checkbox>
    </Modal>
  )
}

function AcpModeMenuItems(props: {
  readonly regularModes: readonly AcpOptionItem[]
  readonly currentModeId: string | undefined
  readonly turbo: boolean
  readonly onSelectMode: (modeId: string) => void
  readonly onDisableTurbo: () => void
  readonly onRequestTurbo: () => void
}) {
  const { regularModes, currentModeId, turbo, onSelectMode, onDisableTurbo, onRequestTurbo } = props
  return (
    <div className={styles.modelList}>
      {regularModes.length > 0 ? (
        regularModes.map(mode => {
          const selected = !turbo && mode.id === currentModeId
          const copy = localizeAcpMode(mode)
          return (
            <button
              key={mode.id}
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              className={styles.modelOption}
              onClick={() => onSelectMode(mode.id)}
            >
              <span className="acp-menu-row">
                <span className="acp-menu-row__main">
                  <strong>{copy.label}</strong>
                  {copy.description && <small>{copy.description}</small>}
                </span>
                {selected && <Check size={14} aria-hidden="true" />}
              </span>
            </button>
          )
        })
      ) : (
        <button
          type="button"
          role="menuitemradio"
          aria-checked={!turbo}
          className={styles.modelOption}
          onClick={onDisableTurbo}
        >
          <span className="acp-menu-row">
            <span className="acp-menu-row__main">
              <strong>默认询问</strong>
              <small>编辑文件和执行命令前均先询问确认。</small>
            </span>
            {!turbo && <Check size={14} aria-hidden="true" />}
          </span>
        </button>
      )}
      <hr className="acp-menu-divider" />
      <button
        type="button"
        role="menuitemradio"
        aria-checked={turbo}
        className={styles.modelOption}
        onClick={onRequestTurbo}
      >
        <span className="acp-menu-row">
          <span className="acp-menu-row__main">
            <strong className="acp-turbo-option-title">
              <Zap size={13} aria-hidden="true" />
              Turbo 模式
            </strong>
            <small>自动批准 ACP 引擎的编辑与命令权限（保留 MyDSH 高危确认）。</small>
          </span>
          {turbo && <Check size={14} aria-hidden="true" />}
        </span>
      </button>
    </div>
  )
}

/** 底部输入框左侧的中文化 ACP 权限与 Turbo 模式选择器（支持草稿新建与活动会话）。 */
export function AcpModeSelector(props: {
  readonly sessionKey: string
  readonly currentModeId: string | null
  readonly modes: readonly AcpOptionItem[]
  readonly turbo: boolean
  readonly disabled: boolean
  readonly onSelectMode: (modeId: string) => void
  readonly onToggleTurbo: (enabled: boolean) => void
}) {
  const { sessionKey, currentModeId, modes, turbo, disabled, onSelectMode, onToggleTurbo } = props
  const [open, setOpen] = useState(false)
  const [confirmingTurbo, setConfirmingTurbo] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const dismiss = useCallback(() => setOpen(false), [])

  useEffect(() => {
    setOpen(false)
    setConfirmingTurbo(false)
    setAcknowledged(false)
  }, [sessionKey, disabled])

  const regularModes = modes.filter(mode => !isTurboModeItem(mode))
  const current = regularModes.find(item => item.id === currentModeId) ?? regularModes[0]
  const currentCopy = current
    ? localizeAcpMode(current)
    : { label: '默认询问', description: '编辑文件和执行命令前均先询问确认。' }
  const triggerLabel = turbo ? 'Turbo' : currentCopy.label
  const triggerTitle = turbo
    ? 'Turbo 模式：自动批准 ACP 引擎的编辑与命令权限（保留 MyDSH 高危确认）'
    : (currentCopy.description ?? currentCopy.label)

  const requestEnableTurbo = (): void => {
    dismiss()
    if (turbo) return
    triggerRef.current?.focus()
    setAcknowledged(false)
    setConfirmingTurbo(true)
  }

  return (
    <div className={styles.control}>
      <button
        ref={triggerRef}
        data-glass-host=""
        type="button"
        className={joinClasses(
          styles.trigger,
          styles.glassModelTrigger,
          turbo && 'acp-turbo-trigger',
        )}
        aria-label="切换 ACP 权限模式"
        title={triggerTitle}
        aria-haspopup="menu"
        aria-expanded={open}
        data-acp-turbo={turbo ? 'true' : 'false'}
        disabled={disabled}
        onClick={() => setOpen(value => !value)}
      >
        <GlassControlLayer disabled={disabled} active={open || turbo} />
        {turbo ? (
          <Zap size={14} aria-hidden="true" />
        ) : (
          <ShieldCheck size={14} aria-hidden="true" />
        )}
        <span>
          <GlassTextSwap text={triggerLabel} />
        </span>
        <ChevronUp size={12} className={open ? styles.chevronOpen : undefined} aria-hidden="true" />
      </button>
      <AnchoredMenu
        open={open}
        anchorRef={triggerRef}
        motion="morph"
        onDismiss={dismiss}
        label="ACP 权限模式"
        className={joinClasses(styles.menu, styles.modelMenu)}
      >
        <AcpModeMenuItems
          regularModes={regularModes}
          currentModeId={current?.id}
          turbo={turbo}
          onSelectMode={modeId => {
            onSelectMode(modeId)
            dismiss()
          }}
          onDisableTurbo={() => {
            onToggleTurbo(false)
            dismiss()
          }}
          onRequestTurbo={requestEnableTurbo}
        />
      </AnchoredMenu>
      <AcpTurboConfirmModal
        open={confirmingTurbo}
        disabled={disabled}
        acknowledged={acknowledged}
        onAcknowledgedChange={setAcknowledged}
        onCancel={() => {
          setConfirmingTurbo(false)
          setAcknowledged(false)
        }}
        onConfirm={() => {
          if (!acknowledged || disabled) return
          setConfirmingTurbo(false)
          setAcknowledged(false)
          onToggleTurbo(true)
        }}
      />
    </div>
  )
}
