/**
 * 流式 Markdown 活跃块的文本淡入装饰器：仅将末尾活跃块内尚未落定的新增文本切片包裹为
 * WAAPI 淡入 span，跳过代码块与行内代码；落定或流结束后直接返回纯字符串，保持 DOM 轻盈。
 * 运行在 renderer；卸载时取消尚未结束的动画。
 */
import {
  Children,
  cloneElement,
  isValidElement,
  useLayoutEffect,
  useRef,
  type ReactElement,
  type ReactNode,
} from 'react'
import { cancelDeltaFade, type DeltaFadeLedger, type RevealWindowEntry } from './delta-fade.ts'

function DeltaFadeSpan({
  ledger,
  entry,
  children,
}: {
  readonly ledger: DeltaFadeLedger
  readonly entry: RevealWindowEntry
  readonly children: string
}) {
  const spanRef = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    const element = spanRef.current
    if (element === null) return
    ledger.animateElement(element, entry)
    return () => {
      cancelDeltaFade(element)
    }
  }, [entry, ledger])

  return (
    <span ref={spanRef} data-delta-fade="true">
      {children}
    </span>
  )
}
DeltaFadeSpan.isStreamingFadeBoundary = true

function shouldSkipElement(element: ReactElement): boolean {
  if ((element.type as { isStreamingFadeBoundary?: boolean })?.isStreamingFadeBoundary === true) {
    return true
  }
  const props = element.props as {
    readonly className?: unknown
    readonly node?: { readonly tagName?: unknown }
  } | null
  const tagName = typeof element.type === 'string' ? element.type : props?.node?.tagName
  if (tagName === 'code' || tagName === 'pre') return true
  if (typeof props?.className === 'string' && /katex|math/u.test(props.className)) {
    return true
  }
  return false
}

function decorateString(text: string, ledger: DeltaFadeLedger, runKey: string): ReactNode {
  if (!/\S/u.test(text)) return text
  const slices = ledger.sliceText(runKey, text)
  if (slices.every(slice => ledger.isSettled(slice.entry))) {
    return text
  }
  return slices.map(slice =>
    ledger.isSettled(slice.entry) ? (
      slice.text
    ) : (
      <DeltaFadeSpan key={`${runKey}:${String(slice.from)}`} ledger={ledger} entry={slice.entry}>
        {slice.text}
      </DeltaFadeSpan>
    ),
  )
}

/** 递归为活跃块内的新增文本切片挂载淡入 span；历史已落定片段保持纯文本。 */
export function decorateStreamingChildren(
  children: ReactNode,
  ledger: DeltaFadeLedger,
  pathKey: string,
): ReactNode {
  if (typeof children === 'string') {
    return decorateString(children, ledger, pathKey)
  }
  if (children === null || children === undefined || typeof children === 'boolean') {
    return children
  }
  return Children.map(children, (child, index) => {
    const childKey = `${pathKey}.${String(index)}`
    if (typeof child === 'string') {
      return decorateString(child, ledger, childKey)
    }
    if (!isValidElement<{ readonly children?: ReactNode }>(child) || shouldSkipElement(child)) {
      return child
    }
    if (child.props.children === undefined) return child
    return cloneElement(child, {
      children: decorateStreamingChildren(child.props.children, ledger, childKey),
    })
  })
}
