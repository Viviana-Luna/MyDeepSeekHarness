/**
 * 全平台统一按钮组件：封装 Ant Design Button，映射 MyDSH 语义变体、胶囊形态与弹性按压交互。
 * 运行在 renderer；启用弹性按压时由 ElasticPress 管理动画句柄并在卸载时释放。
 */
import { Button, type ButtonProps } from 'antd'
import type { Ref } from 'react'

import { ElasticPress } from './ElasticPress.tsx'

/** 平台按钮支持的语义外观变体。 */
export type AppButtonVariant = 'default' | 'primary' | 'danger' | 'danger-solid' | 'ghost' | 'text'

/** 统一按钮组件属性，在透传标准 Ant Design Button 参数的基础上提供语义变体与弹性开关。 */
export interface AppButtonProps extends Omit<ButtonProps, 'variant' | 'type' | 'danger' | 'ghost'> {
  /** 语义变体，默认 `default`。 */
  readonly variant?: AppButtonVariant | undefined
  /** 是否呈现为胶囊圆角按钮。 */
  readonly pill?: boolean | undefined
  /** 是否启用 ElasticPress 弹性按压；设为 `false` 时自动添加全局避让标记。 */
  readonly elastic?: boolean | undefined
  /** 转发至底层按钮或链接元素的引用。 */
  readonly ref?: Ref<HTMLButtonElement | HTMLAnchorElement> | undefined
}

interface AntButtonMapping {
  readonly antType: NonNullable<ButtonProps['type']>
  readonly isDanger: boolean
  readonly isGhost: boolean
}

const VARIANT_MAPPINGS: Readonly<Record<AppButtonVariant, AntButtonMapping>> = {
  default: { antType: 'default', isDanger: false, isGhost: false },
  primary: { antType: 'primary', isDanger: false, isGhost: false },
  danger: { antType: 'default', isDanger: true, isGhost: false },
  'danger-solid': { antType: 'primary', isDanger: true, isGhost: false },
  ghost: { antType: 'default', isDanger: false, isGhost: true },
  text: { antType: 'text', isDanger: false, isGhost: false },
}

function composeButtonClasses(
  variant: AppButtonVariant,
  pill: boolean,
  extraClassName: string,
): string {
  return ['mydsh-btn', `mydsh-btn--${variant}`, pill ? 'mydsh-btn--pill' : '', extraClassName]
    .filter(Boolean)
    .join(' ')
}

/** 渲染与发送/停止按钮同源嵌压视觉体系的平台按钮。 */
export function AppButton({
  variant = 'default',
  pill = false,
  elastic = true,
  className = '',
  shape,
  ref,
  ...rest
}: AppButtonProps) {
  const mapping = VARIANT_MAPPINGS[variant]
  const resolvedShape = pill ? (shape ?? 'round') : shape
  const extraProps: Partial<ButtonProps> & { 'data-no-elastic-press'?: string } = {}
  if (resolvedShape !== undefined) extraProps.shape = resolvedShape
  if (!elastic) extraProps['data-no-elastic-press'] = 'true'

  const buttonElement = (
    <Button
      {...rest}
      {...extraProps}
      {...(ref !== undefined ? { ref } : {})}
      type={mapping.antType}
      danger={mapping.isDanger}
      ghost={mapping.isGhost}
      className={composeButtonClasses(variant, pill, className)}
      data-mydsh-variant={variant}
    />
  )

  if (!elastic) return buttonElement
  return (
    <ElasticPress disabled={Boolean(rest.disabled || rest.loading)}>{buttonElement}</ElasticPress>
  )
}
