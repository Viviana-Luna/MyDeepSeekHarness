/**
 * 通用图标按钮组件：统一承载 `icon-button` 视觉类与弹性按压手势绑定。
 * 运行在 renderer；弹性按压句柄随组件卸载由 useElasticPress 回收。
 */
import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react'

import { useElasticPress } from './useElasticPress.ts'

/** 图标按钮组件属性。 */
export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** 按钮的无障碍名称，同时用作未显式指定 `title` 时的默认提示。 */
  label: string
  /** 按钮内部渲染的图标节点。 */
  children: ReactNode
  /** 转发到底层原生 `<button>` 元素的引用。 */
  ref?: Ref<HTMLButtonElement> | undefined
}

/** 渲染带统一样式与弹性按压反馈的图标按钮。 */
export function IconButton({
  label,
  children,
  className = '',
  ref,
  type = 'button',
  title,
  ...rest
}: IconButtonProps) {
  const binding = useElasticPress<HTMLButtonElement>({
    ref,
    disabled: rest.disabled,
    onPointerDown: rest.onPointerDown,
    onPointerEnter: rest.onPointerEnter,
    onPointerLeave: rest.onPointerLeave,
    onClickCapture: rest.onClickCapture,
  })

  const classes = ['icon-button', className].filter(Boolean).join(' ')

  return (
    <button
      {...rest}
      {...binding.handlers}
      ref={binding.ref}
      type={type}
      className={classes}
      aria-label={label}
      title={title ?? label}
    >
      {children}
    </button>
  )
}
