/**
 * 设置中心表单控件原语：基于 my-liquid-glass-ui v0.3.0 克制内层表面提供选择器、开关、输入框、密码框与按钮。
 * 运行在 renderer；不持有后台连接或订阅资源，供设置中心各页面与弹窗复用。
 */
import { Eye, EyeOff, LoaderCircle } from 'lucide-react'
import {
  GlassButton,
  GlassInput,
  GlassSelect,
  GlassTextarea,
  Switch,
  type GlassButtonVariant,
} from 'my-liquid-glass-ui'
import {
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEventHandler,
  type ClipboardEventHandler,
  type FocusEventHandler,
  type KeyboardEvent,
  type ReactNode,
} from 'react'

/** 拼接 CSS 类名，跳过空值或未启用的条件项。 */
export function joinSettingClasses(
  ...parts: readonly (string | false | null | undefined)[]
): string {
  return parts.filter((part): part is string => typeof part === 'string' && part !== '').join(' ')
}

/** 设置下拉选择器的单个选项数据结构，支持可选分组标签与禁用态。 */
export interface SettingsSelectOption {
  readonly value: string
  readonly label: string
  readonly group?: string
  readonly disabled?: boolean
}

/** 设置中心下拉选择器属性。 */
export interface SettingsSelectProps {
  readonly label: string
  readonly value: string | null | undefined
  readonly options: readonly SettingsSelectOption[]
  readonly placeholder?: string
  readonly disabled?: boolean
  readonly allowClear?: boolean
  readonly clearLabel?: string | undefined
  readonly className?: string | undefined
  onChange(value: string): void
}

function buildEffectiveSelectOptions(
  options: readonly SettingsSelectOption[],
  allowClear: boolean,
  clearText: string,
): readonly SettingsSelectOption[] {
  if (!allowClear || options.length === 0 || options.some(option => option.value === '')) {
    return options
  }
  return [{ value: '', label: clearText }, ...options]
}

function resolveSelectedSelectValue(
  value: string | null | undefined,
  options: readonly SettingsSelectOption[],
  allowClear: boolean,
): string | null {
  if (value === null || value === undefined) return null
  const usesSyntheticClear = allowClear && !options.some(option => option.value === '')
  if (usesSyntheticClear && value === '') return null
  return options.some(option => option.value === value) ? value : null
}

/**
 * 渲染设置中心统一下拉选择器；内部固定采用 v0.3.0 的克制内凹字段模式（`surface="field"`）。
 * 当下拉弹层已展开时按 Escape 仅收起列表并阻断向设置弹窗继续冒泡。
 */
export function SettingsSelect({
  label,
  value,
  options,
  placeholder = '请选择',
  disabled = false,
  allowClear = false,
  clearLabel,
  className,
  onChange,
}: SettingsSelectProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const blockEscapeRef = useRef(false)
  const effectiveOptions = buildEffectiveSelectOptions(
    options,
    allowClear,
    clearLabel ?? placeholder,
  )
  const selectedValue = resolveSelectedSelectValue(value, options, allowClear)

  return (
    <div
      ref={hostRef}
      className={joinSettingClasses('settings-select-host', className)}
      onKeyDownCapture={event => {
        if (event.key !== 'Escape') {
          blockEscapeRef.current = false
          return
        }
        const combobox = hostRef.current?.querySelector('[role="combobox"]')
        blockEscapeRef.current = combobox?.getAttribute('aria-expanded') === 'true'
      }}
      onKeyDown={event => {
        if (event.key === 'Escape' && blockEscapeRef.current) {
          blockEscapeRef.current = false
          event.stopPropagation()
        }
      }}
    >
      <GlassSelect
        surface="field"
        size="sm"
        tempo="quick"
        aria-label={label}
        value={selectedValue}
        options={effectiveOptions}
        placeholder={placeholder}
        disabled={disabled || effectiveOptions.length === 0}
        className="settings-select-field w-full"
        triggerClassName="settings-select"
        contentClassName="settings-select-popup"
        onValueChange={next => {
          onChange(next ?? '')
        }}
      />
    </div>
  )
}

function readAccentHex(): string | undefined {
  if (typeof document === 'undefined') return undefined
  const value = document.documentElement.style.getPropertyValue('--accent').trim()
  return value === '' ? undefined : value
}

/** 设置中心液态玻璃开关属性。 */
export interface SettingsSwitchProps {
  readonly 'aria-label'?: string
  readonly 'aria-labelledby'?: string
  readonly checked: boolean
  readonly disabled?: boolean
  readonly className?: string | undefined
  onChange(checked: boolean): void
}

/**
 * 渲染设置中心液态玻璃开关。
 * 在受控父级拒绝变更或异步保存失败时自动把内部状态同步回真实 `checked` 值，并保留原按钮 DOM 引用。
 */
export function SettingsSwitch({
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  checked,
  disabled = false,
  className,
  onChange,
}: SettingsSwitchProps) {
  const hostRef = useRef<HTMLSpanElement>(null)
  const [attempt, setAttempt] = useState(0)
  const [resyncOverride, setResyncOverride] = useState<boolean | null>(null)
  const prevDisabledRef = useRef(disabled)
  const timerRef = useRef<number | null>(null)

  const syncDomChecked = () => {
    setAttempt(0)
    const button = hostRef.current?.querySelector<HTMLElement>('[role="switch"]')
    const domChecked = button?.getAttribute('aria-checked')
    if (domChecked === 'true' || domChecked === 'false') {
      if (domChecked !== String(checked)) {
        setResyncOverride(!checked)
      }
    }
  }

  useLayoutEffect(() => {
    if (resyncOverride !== null) {
      setResyncOverride(null)
      return
    }
    const wasDisabled = prevDisabledRef.current
    prevDisabledRef.current = disabled
    if (disabled) return
    // 异步操作结束恢复可交互时立即校对；无禁用态的拒绝变更在短暂异步帧后兜底回弹。
    if (wasDisabled) {
      syncDomChecked()
      return
    }
    if (attempt === 0) return
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      syncDomChecked()
    }, 80)
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [attempt, checked, disabled, resyncOverride])

  const accent = readAccentHex()

  return (
    <span ref={hostRef} className={joinSettingClasses('settings-switch-host', className)}>
      <Switch
        {...(ariaLabel === undefined ? {} : { 'aria-label': ariaLabel })}
        {...(ariaLabelledBy === undefined ? {} : { 'aria-labelledby': ariaLabelledBy })}
        size="sm"
        checked={resyncOverride ?? checked}
        disabled={disabled}
        {...(accent === undefined ? {} : { color: accent })}
        onChange={next => {
          setAttempt(current => current + 1)
          onChange(next)
        }}
      />
    </span>
  )
}

/** 设置中心克制内凹输入框属性。 */
export interface SettingsInputProps {
  readonly id?: string
  readonly type?: string
  readonly 'aria-label'?: string
  readonly value: string
  readonly placeholder?: string
  readonly disabled?: boolean
  readonly readOnly?: boolean
  readonly clearable?: boolean
  readonly status?: 'error' | ''
  readonly size?: 'sm' | 'md'
  readonly maxLength?: number
  readonly autoComplete?: string
  readonly autoFocus?: boolean
  readonly spellCheck?: boolean
  readonly start?: ReactNode
  readonly end?: ReactNode
  readonly className?: string | undefined
  readonly inputClassName?: string | undefined
  readonly onChange?: ChangeEventHandler<HTMLInputElement>
  readonly onValueChange?: (value: string) => void
  readonly onPressEnter?: () => void
  readonly onPaste?: ClipboardEventHandler<HTMLInputElement>
  readonly onBlur?: FocusEventHandler<HTMLInputElement>
}

/** 渲染设置中心内凹槽输入框；固定使用 `surface="field"` 避免设置页内部过曝玻璃效果。 */
export function SettingsInput({
  id,
  type = 'text',
  'aria-label': ariaLabel,
  value,
  placeholder,
  disabled = false,
  readOnly = false,
  clearable = false,
  status = '',
  size = 'sm',
  maxLength,
  autoComplete,
  autoFocus,
  spellCheck,
  start,
  end,
  className,
  inputClassName,
  onChange,
  onValueChange,
  onPressEnter,
  onPaste,
  onBlur,
}: SettingsInputProps) {
  const lastValueRef = useRef(value)

  useLayoutEffect(() => {
    lastValueRef.current = value
  }, [value])

  const emitValue = (next: string) => {
    if (next === lastValueRef.current) return
    lastValueRef.current = next
    onValueChange?.(next)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (onPressEnter !== undefined && event.key === 'Enter' && !event.nativeEvent.isComposing) {
      onPressEnter()
    }
  }

  return (
    <span className="settings-input-host" data-invalid={status === 'error' ? 'true' : undefined}>
      <GlassInput
        id={id}
        type={type}
        surface="field"
        size={size}
        aria-label={ariaLabel}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        readOnly={readOnly}
        clearable={clearable}
        clearLabel="清空"
        shake={false}
        maxLength={maxLength}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        spellCheck={spellCheck}
        start={start}
        end={end}
        className={joinSettingClasses('settings-glass-input w-full', className)}
        inputClassName={joinSettingClasses('settings-glass-input__native', inputClassName)}
        onChange={event => {
          onChange?.(event)
          emitValue(event.target.value)
        }}
        onValueChange={next => {
          emitValue(next)
        }}
        onKeyDown={handleKeyDown}
        onPaste={onPaste}
        onBlur={onBlur}
      />
    </span>
  )
}

/** 渲染带显隐切换按钮的密钥输入框，替代 Ant Design `Input.Password`。 */
export function SettingsPasswordInput(props: Omit<SettingsInputProps, 'type' | 'end'>) {
  const [visible, setVisible] = useState(false)
  const toggleLabel = visible ? '隐藏密钥' : '显示密钥'

  return (
    <SettingsInput
      {...props}
      type={visible ? 'text' : 'password'}
      end={
        <button
          type="button"
          className="settings-password-toggle"
          aria-label={toggleLabel}
          aria-pressed={visible}
          disabled={props.disabled}
          onClick={() => {
            setVisible(current => !current)
          }}
        >
          {visible ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
        </button>
      }
    />
  )
}

/** 设置中心非玻璃克制按钮变体（禁止使用高反光 `'glass'`）。 */
export type SettingsButtonVariant = Exclude<GlassButtonVariant, 'glass'>

/** 设置中心按钮属性。 */
export interface SettingsButtonProps {
  readonly children?: ReactNode
  readonly variant?: SettingsButtonVariant
  readonly size?: 'sm' | 'md'
  readonly shape?: 'default' | 'circle'
  readonly type?: 'button' | 'submit' | 'reset'
  readonly icon?: ReactNode
  readonly loading?: boolean
  readonly disabled?: boolean
  readonly className?: string | undefined
  readonly title?: string | undefined
  readonly 'aria-label'?: string
  readonly 'data-vendor-key'?: string
  readonly 'data-skill-detail-key'?: string
  onClick?: () => void
}

/** 渲染设置中心克制非玻璃按钮，不挂载 `[data-glass-host]`，支持主题主色、次级描边、纯文本与危险态。 */
export function SettingsButton({
  children,
  variant = 'subtle',
  size = 'sm',
  shape = 'default',
  type = 'button',
  icon,
  loading = false,
  disabled = false,
  className,
  title,
  'aria-label': ariaLabel,
  'data-vendor-key': dataVendorKey,
  'data-skill-detail-key': dataSkillDetailKey,
  onClick,
}: SettingsButtonProps) {
  const effectiveIcon = loading ? (
    <LoaderCircle size={13} className="spin" aria-hidden="true" />
  ) : (
    icon
  )
  const isIconOnly = children === undefined || children === null || children === false

  return (
    <GlassButton
      variant={variant}
      size={size}
      type={type}
      icon={effectiveIcon}
      iconPosition="start"
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      aria-label={ariaLabel}
      title={title}
      data-settings-button=""
      data-variant={variant}
      data-shape={shape}
      data-icon-only={isIconOnly ? 'true' : undefined}
      data-vendor-key={dataVendorKey}
      data-skill-detail-key={dataSkillDetailKey}
      className={joinSettingClasses('settings-glass-btn', className)}
      {...(onClick === undefined ? {} : { onClick })}
    >
      {children}
    </GlassButton>
  )
}

/** 设置与业务弹窗共用的多行文本域属性（封装 my-liquid-glass-ui `GlassTextarea`）。 */
export interface SettingsTextareaProps {
  readonly id?: string
  readonly 'aria-label'?: string
  readonly value: string
  readonly placeholder?: string
  readonly rows?: number
  readonly disabled?: boolean
  readonly maxLength?: number
  readonly autoResize?: boolean
  readonly className?: string | undefined
  readonly onValueChange: (value: string) => void
}

/** 渲染与设置表单同源的多行文本域，统一边框、焦点态与明暗主题对比度。 */
export function SettingsTextarea({
  id,
  'aria-label': ariaLabel,
  value,
  placeholder,
  rows = 3,
  disabled = false,
  maxLength,
  autoResize = true,
  className,
  onValueChange,
}: SettingsTextareaProps) {
  return (
    <span className="settings-textarea-host">
      <GlassTextarea
        id={id}
        surface="flat"
        aria-label={ariaLabel}
        value={value}
        placeholder={placeholder}
        rows={rows}
        disabled={disabled}
        maxLength={maxLength}
        autoResize={autoResize}
        className={joinSettingClasses('settings-glass-textarea', className)}
        onValueChange={onValueChange}
      />
    </span>
  )
}

export { SettingsTabs, type SettingsTabOption, type SettingsTabsProps } from './SettingsTabs.tsx'
