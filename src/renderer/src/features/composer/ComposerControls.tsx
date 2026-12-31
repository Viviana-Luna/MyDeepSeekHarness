/**
 * 输入区底栏控制胶囊：提供 Plan 模式退出状态芯片、会话权限预设菜单及高风险权限二次确认弹窗，
 * 并统一转发 `ModelSelector` 供输入区装配。
 * 运行在 renderer；仅管理菜单开关、待确认权限与勾选状态，切换会话或目录撤回时自动重置。
 */
import { Checkbox, Modal } from 'antd'
import {
  AlertTriangle,
  Check,
  ChevronUp,
  Eye,
  ListChecks,
  LoaderCircle,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  PERMISSION_RISK_PRESETS,
  permissionPresetDescription,
  permissionPresetLabel,
  type PermissionPresetOption,
} from '../../domain/session-controls.ts'
import { useWorkspaceSnapshot, useWorkspaceStore } from '../../hooks/useWorkspace.ts'
import { AnchoredMenu } from '../../shared/ui/AnchoredMenu.tsx'
import { GlassControlLayer } from '../../shared/ui/GlassControlSurface.tsx'
import styles from './ComposerControls.module.css'

export { ModelSelector } from './ModelSelector.tsx'

function resolvePermissionLabel(
  option: PermissionPresetOption | undefined,
  currentValue: string,
): string {
  if (option === undefined) return permissionPresetLabel(currentValue, currentValue)
  return permissionPresetLabel(option.value, option.name)
}

function renderPermissionIcon(value: string): ReactNode {
  if (value === 'read-only') return <Eye size={15} aria-hidden="true" />
  if (value === 'danger-full-access' || value === 'auto') {
    return <ShieldAlert size={15} aria-hidden="true" />
  }
  return <ShieldCheck size={15} aria-hidden="true" />
}

function resolveRiskWarning(value: string): string {
  if (value === 'auto-review') {
    return '保留工作区沙箱，使用当前会话模型审核单次提权。低风险操作可能无需人工确认即可访问工作区外；高风险、判断不清或审核失败时仍需人工审批。审核会消耗额外 Token，AI 可能误判，不能替代安全隔离。'
  }
  if (value === 'auto') {
    return 'Auto review 不使用沙箱，并会消耗额外 token，可能误放行或误拒绝。'
  }
  return '启用后，当前会话可直接修改文件、执行命令并访问工作区外的内容，不再逐次请求审批。'
}

function resolveRiskConfirmText(value: string): string {
  if (value === 'auto-review') return '启用自动审核提权'
  if (value === 'auto') return '启用 Auto review'
  return '启用完全权限'
}

/** Plan 模式状态胶囊：常态隐藏不占位，处于 Plan 模式时显示并支持一键执行 `/plan off` 退出。 */
export function ModeSelector({ disabled = false }: { readonly disabled?: boolean }) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const rawPlan = snapshot.sessions.find(item => item.sessionId === snapshot.selectedSessionId)
    ?.projections?.values?.plan
  const isActive =
    typeof rawPlan === 'object' &&
    rawPlan !== null &&
    'active' in rawPlan &&
    rawPlan.active === true
  const isPending =
    typeof rawPlan === 'object' &&
    rawPlan !== null &&
    'pending' in rawPlan &&
    rawPlan.pending === true
  const isSelected = isPending ? !isActive : isActive
  const isExecuting =
    snapshot.sessionCommandExecution?.phase === 'submitting' ||
    snapshot.sessionCommandExecution?.phase === 'running'

  if (!isSelected) return null

  const exitPlanMode = async () => {
    const sessionId = snapshot.selectedSessionId
    if (sessionId === null || isExecuting) return
    await store.executeSessionCommand('/plan off', sessionId)
  }

  return (
    <div className={styles.control}>
      <button
        data-glass-host=""
        type="button"
        className={`${styles.planChip} ${styles.glassModelTrigger}`}
        aria-label="退出 Plan 模式"
        title={isPending ? 'Plan 模式将在下一步生效，点击退出' : '当前处于 Plan 模式，点击退出'}
        disabled={disabled || isExecuting}
        data-plan-active="true"
        onClick={() => {
          void exitPlanMode()
        }}
      >
        <GlassControlLayer disabled={disabled || isExecuting} active />
        {isExecuting && snapshot.sessionCommandExecution?.name === 'plan' ? (
          <LoaderCircle className="spin" size={14} aria-hidden="true" />
        ) : (
          <ListChecks size={14} aria-hidden="true" />
        )}
        <span>Plan</span>
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  )
}

function UnavailablePermissionControl({
  disabled,
  error,
  onRetry,
}: {
  readonly disabled: boolean
  readonly error: string
  readonly onRetry: () => void
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  return (
    <div className={styles.control}>
      <button
        ref={triggerRef}
        data-glass-host=""
        className={`${styles.trigger} ${styles.glassModelTrigger}`}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="权限不可用"
        title={error}
        disabled={disabled}
        onClick={() => {
          setOpen(current => !current)
        }}
      >
        <GlassControlLayer disabled={disabled} active={open} />
        <ShieldAlert size={15} aria-hidden="true" />
        <span>权限不可用</span>
        <ChevronUp className={open ? styles.chevronOpen : undefined} size={13} aria-hidden="true" />
      </button>
      <AnchoredMenu
        open={open}
        anchorRef={triggerRef}
        motion="morph"
        className={`${styles.menu} ${styles.permissionMenu}`}
        label="选择访问模式"
        onDismiss={() => {
          setOpen(false)
        }}
      >
        <div className={styles.menuError} role="alert">
          <span>权限预设不可用：{error}</span>
          <button type="button" role="menuitem" onClick={onRetry}>
            <RefreshCw size={13} aria-hidden="true" />
            重试
          </button>
        </div>
      </AnchoredMenu>
    </div>
  )
}

interface PermissionRiskDialogProps {
  readonly confirmingValue: string | null
  readonly acknowledged: boolean
  readonly canSubmit: boolean
  readonly onAcknowledgeChange: (checked: boolean) => void
  readonly onCancel: () => void
  readonly onConfirm: () => void
}

function PermissionRiskDialog({
  confirmingValue,
  acknowledged,
  canSubmit,
  onAcknowledgeChange,
  onCancel,
  onConfirm,
}: PermissionRiskDialogProps) {
  const actionLabel =
    confirmingValue === null ? '确认启用' : resolveRiskConfirmText(confirmingValue)
  const headingText =
    confirmingValue === null ? '确认访问模式' : `${resolveRiskConfirmText(confirmingValue)}？`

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
          {headingText}
        </span>
      }
      open={confirmingValue !== null}
      centered
      width="min(440px, calc(100vw - 32px))"
      destroyOnHidden
      mask={{ closable: false }}
      focusable={{ trap: true, focusTriggerAfterClose: true }}
      okText={actionLabel}
      cancelText="取消"
      cancelButtonProps={{ 'aria-label': '取消', className: styles.permissionCancel! }}
      okButtonProps={{
        danger: true,
        className: styles.permissionConfirm!,
        disabled: !acknowledged || !canSubmit,
      }}
      onCancel={onCancel}
      onOk={onConfirm}
    >
      <p className={styles.riskDescription}>
        {confirmingValue === null ? '' : resolveRiskWarning(confirmingValue)}
      </p>
      <Checkbox
        className={styles.riskAcknowledgement!}
        checked={acknowledged}
        onChange={event => {
          onAcknowledgeChange(event.target.checked)
        }}
      >
        我已了解风险，并愿意继续
      </Checkbox>
    </Modal>
  )
}

function PermissionMenuOptions({
  options,
  selectedValue,
  blocked,
  onSelect,
}: {
  readonly options: readonly PermissionPresetOption[]
  readonly selectedValue: string | undefined
  readonly blocked: boolean
  readonly onSelect: (value: string) => void
}) {
  return (
    <>
      {options.map(option => {
        const isSelected = option.value === selectedValue
        const optionLabel = resolvePermissionLabel(option, option.value)
        const optionDescription = permissionPresetDescription(option)
        return (
          <div className={styles.permissionOption} key={option.value}>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isSelected}
              aria-label={optionLabel}
              disabled={!option.selectable || blocked}
              onClick={() => {
                onSelect(option.value)
              }}
            >
              <span className={styles.optionMark}>
                {isSelected && <Check size={14} aria-hidden="true" />}
              </span>
              <span>
                <strong>{optionLabel}</strong>
                {optionDescription !== undefined && <small>{optionDescription}</small>}
              </span>
            </button>
          </div>
        )
      })}
    </>
  )
}

/**
 * 会话访问权限预设选择器：目录或当前投影未到达时不渲染；加载失败时展示可重试入口；
 * 切换至高风险预设（完全权限、Auto review、自动审核提权）前强制弹出独立风险确认框。
 */
export function PermissionSelector({ disabled = false }: { readonly disabled?: boolean }) {
  const store = useWorkspaceStore()
  const snapshot = useWorkspaceSnapshot()
  const [menuOpen, setMenuOpen] = useState(false)
  const [optimisticValue, setOptimisticValue] = useState<string | null>(null)
  const [confirmingValue, setConfirmingValue] = useState<string | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const selection = snapshot.sessionPermission

  useEffect(() => {
    setMenuOpen(false)
    setOptimisticValue(null)
    setConfirmingValue(null)
    setAcknowledged(false)
  }, [snapshot.selectedSessionId])

  useEffect(() => {
    const confirmingStillValid =
      confirmingValue === null ||
      (selection !== null &&
        selection.options.some(option => option.value === confirmingValue && option.selectable))
    if (!disabled && selection !== null && confirmingStillValid) return
    setMenuOpen(false)
    setConfirmingValue(null)
    setAcknowledged(false)
  }, [confirmingValue, disabled, selection])

  if (selection === null) {
    const catalogError = snapshot.permissionCatalogError ?? null
    if (catalogError === null || !snapshot.selectedSessionId) return null
    return (
      <UnavailablePermissionControl
        disabled={disabled}
        error={catalogError}
        onRetry={() => {
          void store.loadPermissionCatalog(true)
        }}
      />
    )
  }

  const projectedOption = selection.options.find(option => option.value === selection.currentValue)
  const hasValidOptimistic =
    optimisticValue !== null && selection.options.some(option => option.value === optimisticValue)
  const displayedValue = hasValidOptimistic ? optimisticValue : selection.currentValue
  const displayedOption = selection.options.find(option => option.value === displayedValue)
  const displayedLabel = resolvePermissionLabel(displayedOption, displayedValue)
  const displayedDescription =
    displayedOption === undefined ? undefined : permissionPresetDescription(displayedOption)
  const isBlocked = disabled || snapshot.switchingPermissionPreset || optimisticValue !== null

  const applyPreset = (value: string) => {
    setOptimisticValue(value)
    void store
      .selectPermissionPreset(value, snapshot.selectedSessionId)
      .catch(() => false)
      .then(() => {
        setOptimisticValue(null)
      })
  }

  const handleOptionSelect = (value: string) => {
    setMenuOpen(false)
    if (value === projectedOption?.value) return
    if (PERMISSION_RISK_PRESETS.has(value)) {
      // 风险确认独立于菜单呈现，提前把焦点归还常驻触发器以便弹窗关闭后可恢复焦点。
      triggerRef.current?.focus()
      setAcknowledged(false)
      setConfirmingValue(value)
      return
    }
    applyPreset(value)
  }

  const confirmOption =
    confirmingValue === null
      ? undefined
      : selection.options.find(option => option.value === confirmingValue)

  return (
    <div className={styles.control}>
      <button
        ref={triggerRef}
        data-glass-host=""
        className={`${styles.trigger} ${styles.glassModelTrigger}`}
        type="button"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={`访问模式，当前：${displayedLabel}`}
        title={
          displayedDescription === undefined
            ? displayedLabel
            : `${displayedLabel}：${displayedDescription}`
        }
        disabled={disabled || snapshot.switchingPermissionPreset}
        onClick={() => {
          setMenuOpen(current => !current)
        }}
      >
        <GlassControlLayer
          disabled={disabled || snapshot.switchingPermissionPreset}
          active={menuOpen}
        />
        {snapshot.switchingPermissionPreset ? (
          <LoaderCircle className="spin" size={15} aria-hidden="true" />
        ) : (
          renderPermissionIcon(displayedValue)
        )}
        <span>{displayedLabel}</span>
        <ChevronUp
          className={menuOpen ? styles.chevronOpen : undefined}
          size={13}
          aria-hidden="true"
        />
      </button>
      <AnchoredMenu
        open={menuOpen}
        anchorRef={triggerRef}
        motion="morph"
        className={`${styles.menu} ${styles.permissionMenu}`}
        label="选择访问模式"
        onDismiss={() => {
          setMenuOpen(false)
        }}
      >
        <PermissionMenuOptions
          options={selection.options}
          selectedValue={projectedOption?.value}
          blocked={isBlocked}
          onSelect={handleOptionSelect}
        />
      </AnchoredMenu>
      <PermissionRiskDialog
        confirmingValue={confirmingValue}
        acknowledged={acknowledged}
        canSubmit={!isBlocked && confirmOption?.selectable === true}
        onAcknowledgeChange={setAcknowledged}
        onCancel={() => {
          setConfirmingValue(null)
          setAcknowledged(false)
        }}
        onConfirm={() => {
          if (!acknowledged || isBlocked || confirmOption?.selectable !== true) return
          const targetValue = confirmOption.value
          setConfirmingValue(null)
          setAcknowledged(false)
          applyPreset(targetValue)
        }}
      />
    </div>
  )
}
