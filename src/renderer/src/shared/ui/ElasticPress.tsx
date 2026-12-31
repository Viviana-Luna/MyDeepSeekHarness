/**
 * 弹性按压声明式包装组件：单元素子节点时通过 `cloneElement` 零包裹透传 ref、类名与事件，
 * 避免额外 DOM 层破坏 CSS 子选择器与点击命中；多节点内容时自动回退为行内 `<span>` 外壳。
 * 运行在 renderer；底层手势会话与动画句柄由 `useElasticPress` 在卸载时释放。
 */
import {
  cloneElement,
  isValidElement,
  useMemo,
  type HTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react'

import styles from './ElasticPress.module.css'
import { mergeRefs, useElasticPress } from './useElasticPress.ts'

/** `ElasticPress` 包装组件属性定义。 */
export interface ElasticPressProps extends HTMLAttributes<HTMLElement> {
  /** 待增强的交互内容；为单个 React 元素时保持零额外 DOM 包装。 */
  readonly children: ReactNode
  /** 外部传入的节点引用（例如 Tooltip 触发器），透明合并并转发给目标元素。 */
  readonly ref?: Ref<HTMLElement> | undefined
  /** 交互期间同步形变的镜像元素引用。 */
  readonly mirrorRef?: RefObject<HTMLElement | null> | undefined
  /** 显式禁用标记；未指定时自动从子元素的 `disabled` 与 `aria-disabled` 推导。 */
  readonly disabled?: boolean | undefined
  /** 是否开启悬停预抬升，默认关闭以维持紧凑工具栏静止占位。 */
  readonly hoverSwell?: boolean | undefined
}

type CloneableElementProps = Record<string, unknown> & {
  readonly ref?: Ref<HTMLElement>
  readonly className?: string
  readonly disabled?: boolean
  readonly 'aria-disabled'?: boolean | 'true' | 'false'
  readonly onPointerDown?: (event: ReactPointerEvent<HTMLElement>) => void
  readonly onPointerEnter?: (event: ReactPointerEvent<HTMLElement>) => void
  readonly onPointerLeave?: (event: ReactPointerEvent<HTMLElement>) => void
  readonly onClickCapture?: (event: ReactMouseEvent<HTMLElement>) => void
}

type GenericHandler = (...args: unknown[]) => void

function isEventHandlerPair(
  key: string,
  outerValue: unknown,
  innerValue: unknown,
): outerValue is GenericHandler {
  return (
    key.startsWith('on') && typeof outerValue === 'function' && typeof innerValue === 'function'
  )
}

/** 合并外层注入属性与子元素原有属性，保证同名事件回调按「子元素优先、外层跟进」串联执行。 */
function combineElementProps(
  outer: Record<string, unknown>,
  inner: Record<string, unknown>,
): Record<string, unknown> {
  const combined: Record<string, unknown> = { ...outer, ...inner }
  for (const [key, outerValue] of Object.entries(outer)) {
    const innerValue = inner[key]
    if (!isEventHandlerPair(key, outerValue, innerValue)) continue
    const invokeInner = innerValue as GenericHandler
    combined[key] = (...args: unknown[]) => {
      invokeInner(...args)
      outerValue(...args)
    }
  }
  return combined
}

function resolveChildDisabled(
  explicitDisabled: boolean | undefined,
  childProps: CloneableElementProps,
): boolean {
  if (explicitDisabled !== undefined) return explicitDisabled
  return (
    Boolean(childProps.disabled) ||
    childProps['aria-disabled'] === true ||
    childProps['aria-disabled'] === 'true'
  )
}

/** 为子控件附加弹性按压与跟手回弹能力，单元素子节点保持原始 DOM 结构不变。 */
export function ElasticPress({
  children,
  className = '',
  ref: outerRef,
  mirrorRef,
  disabled,
  hoverSwell,
  ...rest
}: ElasticPressProps) {
  const singleChild = isValidElement(children)
    ? (children as ReactElement<CloneableElementProps>)
    : null
  const childProps: CloneableElementProps = singleChild ? singleChild.props : {}
  const mergedProps = combineElementProps(rest, childProps)
  const childRef = childProps.ref
  const forwardedRef = useMemo(
    () =>
      outerRef === undefined && childRef === undefined ? undefined : mergeRefs(childRef, outerRef),
    [childRef, outerRef],
  )

  const binding = useElasticPress<HTMLElement>({
    ref: forwardedRef,
    mirrorRef,
    disabled: resolveChildDisabled(disabled, childProps),
    hoverSwell,
    onPointerDown: mergedProps.onPointerDown as
      ((event: ReactPointerEvent<HTMLElement>) => void) | undefined,
    onPointerEnter: mergedProps.onPointerEnter as
      ((event: ReactPointerEvent<HTMLElement>) => void) | undefined,
    onPointerLeave: mergedProps.onPointerLeave as
      ((event: ReactPointerEvent<HTMLElement>) => void) | undefined,
    onClickCapture: mergedProps.onClickCapture as
      ((event: ReactMouseEvent<HTMLElement>) => void) | undefined,
  })

  if (singleChild === null) {
    const fallbackClass = [styles.press, className].filter(Boolean).join(' ')
    return (
      <span ref={binding.ref} className={fallbackClass} {...mergedProps} {...binding.handlers}>
        {children}
      </span>
    )
  }

  const targetClass = [styles.pressTarget, childProps.className, className]
    .filter(Boolean)
    .join(' ')

  return cloneElement(singleChild, {
    ...mergedProps,
    ref: binding.ref,
    className: targetClass,
    onPointerDown: binding.handlers.onPointerDown,
    onPointerEnter: binding.handlers.onPointerEnter,
    onPointerLeave: binding.handlers.onPointerLeave,
    onClickCapture: binding.handlers.onClickCapture,
  })
}
