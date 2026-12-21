/**
 * 对话与 ACP 列表共享的吸底跟随与「回到最新」按钮显隐策略：
 * 将「是否继续自动追底」与「是否浮出回到最新按钮」解耦，区分用户主动上滚与布局收缩引发的
 * `scrollTop` 钳位，并过滤嵌套滚动子容器（代码块、工具输出）内部滚轮事件。
 * 运行在 renderer；无状态纯计算模块。
 */

/** 默认吸底跟随判定阈值（px）。 */
export const DEFAULT_BOTTOM_THRESHOLD = 36

/** 静止阅读态下浮出「回到最新」按钮所需的最小离底距离（px），避免轻碰滚轮或贴底误触。 */
export const LATEST_BUTTON_SHOW_DISTANCE = 160

/** 有新消息未读时提前浮出「有新内容，回到最新」按钮的最小离底距离（px）。 */
export const LATEST_BUTTON_UNREAD_SHOW_DISTANCE = 48

/** 靠近底部后隐藏「回到最新」按钮的滞回阈值（px）。 */
export const LATEST_BUTTON_HIDE_DISTANCE = 36

/** 可视为存在实际纵向溢出滚动空间的最小可滚动距离（px）。 */
export const MIN_SCROLLABLE_OVERFLOW = 2

/** 计算滚动容器的最大可滚动偏移量与当前距底部的像素距离。 */
export function measureScrollDistance(
  element: Pick<HTMLElement, 'scrollHeight' | 'clientHeight' | 'scrollTop'>,
): {
  readonly maxScrollTop: number
  readonly distanceToBottom: number
} {
  const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight)
  const distanceToBottom = Math.max(0, maxScrollTop - element.scrollTop)
  return { maxScrollTop, distanceToBottom }
}

/**
 * 判断 `scrollTop` 下降是否由内容或视口收缩引发的浏览器自动钳位（例如收起工具卡、关闭读数条或窗口变宽），
 * 而非用户主动向上滚动。
 */
export function isLayoutShrinkClamp(input: {
  readonly currentMaxScroll: number
  readonly previousMaxScroll: number
  readonly distanceToBottom: number
  readonly threshold: number
}): boolean {
  return (
    input.currentMaxScroll < input.previousMaxScroll - 0.5 &&
    input.distanceToBottom <= input.threshold
  )
}

/**
 * 带双阈值滞回的「回到最新」按钮显隐判定：
 * - 处于跟随态、无溢出滚动空间、或已在底部缓冲区内时绝不展示；
 * - 离底后需跨过滞回门槛（常态 160px / 未读态 48px）才浮出，已浮出时保持至回到 36px 内再收起。
 */
export function shouldShowLatestButton(input: {
  readonly isAtBottom: boolean
  readonly hasUnread: boolean
  readonly distanceToBottom: number
  readonly maxScrollTop: number
  readonly currentlyShown: boolean
  readonly hideThreshold?: number | undefined
}): boolean {
  const hideThreshold = input.hideThreshold ?? LATEST_BUTTON_HIDE_DISTANCE
  if (
    input.isAtBottom ||
    input.maxScrollTop <= MIN_SCROLLABLE_OVERFLOW ||
    input.distanceToBottom <= hideThreshold
  ) {
    return false
  }
  if (input.currentlyShown) return true
  if (input.hasUnread && input.distanceToBottom >= LATEST_BUTTON_UNREAD_SHOW_DISTANCE) return true
  return input.distanceToBottom >= LATEST_BUTTON_SHOW_DISTANCE
}

/**
 * 检查 `wheel` 事件是否命中文内可独立纵向滚动的后代容器（如代码块或展开的工具输出框），
 * 且该容器在当前滚轮方向上仍有可滚余量；命中时外层对话流不应解除吸底。
 */
export function hasNestedScrollableWheelTarget(
  target: EventTarget | null,
  boundary: HTMLElement,
  deltaY: number,
): boolean {
  if (!(target instanceof HTMLElement) || deltaY === 0) return false
  let node: HTMLElement | null = target
  while (node !== null && node !== boundary) {
    const overflowY = getComputedStyle(node).overflowY
    const scrollable =
      (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
      node.scrollHeight > node.clientHeight + 1
    if (scrollable) {
      const canScrollInDirection =
        deltaY < 0
          ? node.scrollTop > 0.5
          : node.scrollTop + node.clientHeight < node.scrollHeight - 0.5
      if (canScrollInDirection) return true
    }
    node = node.parentElement
  }
  return false
}
