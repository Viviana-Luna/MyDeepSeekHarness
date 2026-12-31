/**
 * 设置中心公共原语：提供分组区块、设置项行、可复用卡片面板、状态提示条、状态圆点及统一表单控件导出。
 * 运行在 renderer，供各设置分类页复用；不持有后台连接或需要手动释放的资源。
 */
import { GlassFormRow, GlassFormSection, GlassPanel } from 'my-liquid-glass-ui'
import type { HTMLAttributes, ReactNode } from 'react'
import { joinSettingClasses } from './SettingsFormControls.tsx'

export {
  SettingsButton,
  SettingsInput,
  SettingsPasswordInput,
  SettingsSelect,
  SettingsSwitch,
  SettingsTabs,
  SettingsTextarea,
  type SettingsButtonProps,
  type SettingsButtonVariant,
  type SettingsInputProps,
  type SettingsSelectOption,
  type SettingsSelectProps,
  type SettingsSwitchProps,
  type SettingsTabOption,
  type SettingsTabsProps,
  type SettingsTextareaProps,
} from './SettingsFormControls.tsx'

/** 设置中心分组容器属性；支持标准内凹分组卡（`'card'`）与无外框分组（`'bare'`）。 */
export interface SettingsSectionProps {
  readonly title?: string
  readonly description?: string
  readonly action?: ReactNode
  readonly surface?: 'card' | 'bare'
  readonly layout?: 'rows' | 'grid' | 'stack'
  readonly className?: string
  readonly bodyClassName?: string
  readonly children: ReactNode
}

/** 渲染设置页的分组区块，卡片态委托给 `GlassFormSection` 统一内凹表面与行分隔节奏。 */
export function SettingsSection({
  title,
  description,
  action,
  surface = 'card',
  layout = 'rows',
  className,
  bodyClassName,
  children,
}: SettingsSectionProps) {
  if (surface === 'bare') {
    return (
      <section className={joinSettingClasses('settings-section', className)}>
        {(title !== undefined || description !== undefined || action !== undefined) && (
          <div className="settings-section__header-row">
            <header className="settings-section__header">
              {title !== undefined && <h3>{title}</h3>}
              {description !== undefined && <p>{description}</p>}
            </header>
            {action !== undefined && <div className="settings-section__action">{action}</div>}
          </div>
        )}
        <div className={joinSettingClasses('settings-section__body', bodyClassName)}>
          {children}
        </div>
      </section>
    )
  }

  return (
    <GlassFormSection
      title={title}
      description={description}
      action={action}
      layout={layout}
      className={joinSettingClasses('settings-section', className)}
      bodyClassName={joinSettingClasses(
        'settings-section__body settings-section__body--card',
        bodyClassName,
      )}
    >
      {children}
    </GlassFormSection>
  )
}

/**
 * 渲染分组卡片中的单条设置项；基于 `GlassFormRow` 并支持左右双列（默认）或上下堆叠（`layout="vertical"`）排布。
 */
export function SettingRow({
  title,
  description,
  children,
  warning,
  layout,
}: {
  readonly title: string
  readonly description?: ReactNode
  readonly children: ReactNode
  readonly warning?: boolean
  readonly layout?: 'horizontal' | 'vertical'
}) {
  const rowClasses = joinSettingClasses(
    'settings-row',
    layout === 'vertical' && 'settings-row--vertical',
    warning === true && 'settings-row--warning',
  )

  return (
    <GlassFormRow
      label={<strong>{title}</strong>}
      description={description}
      align={layout === 'vertical' ? 'start' : 'center'}
      className={rowClasses}
    >
      <div className="settings-row__control">{children}</div>
    </GlassFormRow>
  )
}

/** 设置中心轻量面板属性，对应 v0.3.0 的 `GlassPanel`。 */
export interface SettingsPanelProps extends HTMLAttributes<HTMLDivElement> {
  readonly padding?: 'none' | 'sm' | 'md'
  readonly subtle?: boolean
  readonly highlighted?: boolean
  readonly 'data-tone'?: string
  readonly children: ReactNode
}

/** 渲染设置中心内层辅助卡片面板，自动与 MyDSH 语义色及高对比度降级对齐。 */
export function SettingsPanel({
  padding = 'md',
  subtle = false,
  highlighted = false,
  className,
  children,
  ...rest
}: SettingsPanelProps) {
  return (
    <GlassPanel
      padding={padding}
      subtle={subtle}
      highlighted={highlighted}
      data-subtle={subtle ? 'true' : undefined}
      data-highlighted={highlighted ? 'true' : undefined}
      className={joinSettingClasses('settings-panel', className)}
      {...rest}
    >
      {children}
    </GlassPanel>
  )
}

/** 渲染运行时能力、只读提示或错误状态横幅；`tone="error"` 时使用 `role="alert"` 立即播报。 */
export function CapabilityNotice({
  title,
  children,
  tone = 'neutral',
}: {
  readonly title: string
  readonly children: ReactNode
  readonly tone?: 'neutral' | 'warning' | 'error'
}) {
  return (
    <SettingsPanel
      padding="sm"
      subtle
      className="settings-capability"
      data-tone={tone}
      role={tone === 'error' ? 'alert' : 'status'}
    >
      <strong>{title}</strong>
      <p>{children}</p>
    </SettingsPanel>
  )
}

/** 渲染 7px 状态指示圆点，仅用于视觉辅助，不进入无障碍朗读树。 */
export function StatusDot({
  state,
}: {
  readonly state: 'positive' | 'negative' | 'neutral' | 'warning'
}) {
  return <span className="settings-status-dot" data-state={state} aria-hidden="true" />
}
