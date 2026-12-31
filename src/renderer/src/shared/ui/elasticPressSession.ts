/**
 * 弹性按压的指针会话管理器：负责延迟指针捕获、全局中断保护、静态点击范围反算与误触点击抑制。
 * 运行在 renderer；持有全局事件监听与点击抑制定时器，在会话结束或 `dispose()` 时全部释放。
 */
import type { ElasticPressMotion } from './elasticPressMotion.ts'

/** 拖动超过该距离才请求指针捕获，避免短点抢占目标而破坏原生 click 派发。 */
const POINTER_CAPTURE_THRESHOLD_PX = 4

/** 拖动峰值超过该距离或松手超出控件范围时，在捕获阶段吞掉随后的误触点击。 */
const CLICK_CANCEL_TRAVEL_PX = 16
const BOUNDS_HIT_SLOP_PX = 2
const NATIVE_INTERACTIVE_SELECTOR = 'button, a, input, summary, [role="button"]'

interface StaticHitBox {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

interface ActiveGesture {
  readonly element: HTMLElement
  readonly motion: ElasticPressMotion
  readonly pointerId: number
  readonly captureNode: Element
  readonly originX: number
  readonly originY: number
  readonly staticBounds: StaticHitBox | null
  peakTravel: number
  readonly detachListeners: () => void
}

/** 指针按下事件的最小结构，兼容 React 合成事件与原生 PointerEvent。 */
export interface PointerDownPayload {
  readonly isPrimary: boolean
  readonly button: number
  readonly defaultPrevented: boolean
  readonly pointerId: number
  readonly clientX: number
  readonly clientY: number
  readonly target: EventTarget | null
}

/** 启动一次按压会话时的可选参数。 */
export interface PressBeginOptions {
  readonly disabled?: boolean | undefined
  readonly mirror?: HTMLElement | null | undefined
}

/** 捕获阶段点击拦截所需的最小事件契约。 */
export interface ClickInterceptEvent {
  readonly target: EventTarget | null
  preventDefault(): void
  stopPropagation(): void
}

/** 查询当前环境是否要求减弱动态效果；不支持 `matchMedia` 时默认允许动效。 */
export function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

/** 判断元素自身或其内部交互控件是否处于禁用态。 */
export function isPressDisabled(element: HTMLElement, disabledProp?: boolean): boolean {
  if (disabledProp) return true
  if (element.matches(':disabled, [aria-disabled="true"]')) return true
  return element.querySelector('button:disabled, [aria-disabled="true"]') !== null
}

/**
 * 选取可安全调用 `setPointerCapture` 的节点：绝不在包裹按钮的外壳容器上捕获，
 * 防止 Chromium 重定向 `pointerup` 导致内部按钮丢失原生 `click` 事件。
 */
function pickSafeCaptureNode(element: HTMLElement, eventTarget: EventTarget | null): Element {
  if (element.matches(NATIVE_INTERACTIVE_SELECTOR)) return element
  const nestedInteractive = element.querySelector(NATIVE_INTERACTIVE_SELECTOR)
  if (nestedInteractive === null) return element
  if (eventTarget instanceof Element) {
    const closestInteractive = eventTarget.closest(NATIVE_INTERACTIVE_SELECTOR)
    if (closestInteractive !== null && element.contains(closestInteractive)) {
      return closestInteractive
    }
    if (element.contains(eventTarget)) return eventTarget
  }
  return nestedInteractive
}

/** 剔除尚未归零的弹性偏移，还原控件静态布局包围盒。 */
function estimateStaticHitBox(
  element: HTMLElement,
  motion: ElasticPressMotion,
): StaticHitBox | null {
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  const offset = motion.getOffset()
  const width = element.offsetWidth > 0 ? element.offsetWidth : rect.width
  const height = element.offsetHeight > 0 ? element.offsetHeight : rect.height
  const centerX = rect.left + rect.width / 2 - offset.x
  const centerY = rect.top + rect.height / 2 - offset.y
  return {
    left: centerX - width / 2,
    right: centerX + width / 2,
    top: centerY - height / 2,
    bottom: centerY + height / 2,
  }
}

function pointInsideHitBox(clientX: number, clientY: number, box: StaticHitBox): boolean {
  return (
    clientX >= box.left - BOUNDS_HIT_SLOP_PX &&
    clientX <= box.right + BOUNDS_HIT_SLOP_PX &&
    clientY >= box.top - BOUNDS_HIT_SLOP_PX &&
    clientY <= box.bottom + BOUNDS_HIT_SLOP_PX
  )
}

function isUnrelatedPointerEvent(event: Event | undefined, activePointerId: number): boolean {
  return (
    typeof PointerEvent !== 'undefined' &&
    event instanceof PointerEvent &&
    event.pointerId !== activePointerId
  )
}

function safeAcquireCapture(node: Element, pointerId: number): void {
  try {
    if (!node.hasPointerCapture?.(pointerId)) {
      node.setPointerCapture(pointerId)
    }
  } catch {
    // 节点已脱离文档或非标准测试环境不支持捕获时，继续依赖 window 捕获监听。
  }
}

function safeReleaseCapture(node: Element, pointerId: number): void {
  try {
    if (node.hasPointerCapture?.(pointerId)) {
      node.releasePointerCapture(pointerId)
    }
  } catch {
    // 节点被提前移除时浏览器可能抛错，静默忽略即可。
  }
}

class ClickSuppressionGate {
  private suppressedTarget: HTMLElement | null = null
  private resetTimer: number | null = null

  arm(target: HTMLElement): void {
    this.clear()
    this.suppressedTarget = target
    // 松手后若浏览器未派发 click（例如在窗口外释放），下一宏任务自动解除，避免吞掉下次点击。
    this.resetTimer = window.setTimeout(() => {
      this.suppressedTarget = null
      this.resetTimer = null
    }, 0)
  }

  consume(event: ClickInterceptEvent): boolean {
    if (this.suppressedTarget === null) return false
    const matched =
      event.target instanceof Node &&
      (event.target === this.suppressedTarget || this.suppressedTarget.contains(event.target))
    if (!matched) return false
    this.clear()
    event.preventDefault()
    event.stopPropagation()
    return true
  }

  clear(): void {
    this.suppressedTarget = null
    if (this.resetTimer !== null) {
      window.clearTimeout(this.resetTimer)
      this.resetTimer = null
    }
  }
}

/**
 * 协调单次按压交互的全生命周期，防止拖离、失焦或 Escape 导致形变卡死或误触点击。
 */
export class PressSession {
  private readonly clickGate = new ClickSuppressionGate()
  private active: ActiveGesture | null = null
  private lastMotion: ElasticPressMotion | null = null
  private disabledFlag = false

  /** 同步控件禁用状态；若正在按压期间变为禁用则立刻中止并回弹。 */
  setDisabled(disabled: boolean): void {
    this.disabledFlag = disabled
    if (disabled) this.cancel()
  }

  /** 开始一次按压会话并挂载窗口级拖动与中断监听。 */
  begin(
    event: PointerDownPayload,
    element: HTMLElement,
    motion: ElasticPressMotion,
    options: PressBeginOptions = {},
  ): void {
    if (event.defaultPrevented || event.isPrimary === false || event.button !== 0) return
    if (prefersReducedMotion() || this.active !== null || !element.isConnected) return
    if (isPressDisabled(element, options.disabled ?? this.disabledFlag)) return

    this.clickGate.clear()
    this.disabledFlag = options.disabled ?? false
    this.lastMotion = motion
    const captureNode = pickSafeCaptureNode(element, event.target)
    const detachListeners = this.attachWindowListeners(captureNode, event.pointerId)

    this.active = {
      element,
      motion,
      pointerId: event.pointerId,
      captureNode,
      originX: event.clientX,
      originY: event.clientY,
      staticBounds: estimateStaticHitBox(element, motion),
      peakTravel: 0,
      detachListeners,
    }
    motion.begin(options.mirror ?? null)
  }

  /** 在捕获阶段拦截大幅拖动或越界松手后派发的残留点击事件。 */
  interceptClick(event: ClickInterceptEvent): boolean {
    return this.clickGate.consume(event)
  }

  /** 异常中断时立即结束当前按压会话并通知运动机回弹。 */
  cancel(): void {
    if (this.active === null) return
    this.finishGesture(true, null)
  }

  /** 释放监听、捕获与抑制定时器，可选同步销毁关联的弹性运动状态机。 */
  dispose(disposeMotion = true): void {
    if (this.active !== null) {
      safeReleaseCapture(this.active.captureNode, this.active.pointerId)
      this.active.detachListeners()
      this.active = null
    }
    this.clickGate.clear()
    if (disposeMotion) {
      this.lastMotion?.dispose()
    }
    this.lastMotion = null
  }

  private finishGesture(cancelled: boolean, releaseEvent: PointerEvent | null): void {
    const gesture = this.active
    if (gesture === null) return
    this.active = null

    if (!cancelled && releaseEvent !== null) {
      const releasedOutside =
        gesture.staticBounds !== null &&
        !pointInsideHitBox(releaseEvent.clientX, releaseEvent.clientY, gesture.staticBounds)
      if (releasedOutside || gesture.peakTravel > CLICK_CANCEL_TRAVEL_PX) {
        this.clickGate.arm(gesture.element)
      }
    }

    safeReleaseCapture(gesture.captureNode, gesture.pointerId)
    gesture.detachListeners()
    gesture.motion.release(cancelled)
  }

  private onPointerMove(event: PointerEvent): void {
    const gesture = this.active
    if (gesture === null || event.pointerId !== gesture.pointerId) return
    if (!gesture.element.isConnected || isPressDisabled(gesture.element, this.disabledFlag)) {
      this.finishGesture(true, null)
      return
    }
    const deltaX = event.clientX - gesture.originX
    const deltaY = event.clientY - gesture.originY
    const travel = Math.hypot(deltaX, deltaY)
    gesture.peakTravel = Math.max(gesture.peakTravel, travel)
    if (travel > POINTER_CAPTURE_THRESHOLD_PX) {
      safeAcquireCapture(gesture.captureNode, event.pointerId)
    }
    gesture.motion.pull(deltaX, deltaY)
  }

  private onPointerUp(event: PointerEvent): void {
    const gesture = this.active
    if (gesture === null || event.pointerId !== gesture.pointerId) return
    const invalid =
      !gesture.element.isConnected || isPressDisabled(gesture.element, this.disabledFlag)
    this.finishGesture(invalid, invalid ? null : event)
  }

  private attachWindowListeners(captureNode: Element, pointerId: number): () => void {
    const handleMove = (event: PointerEvent) => this.onPointerMove(event)
    const handleUp = (event: PointerEvent) => this.onPointerUp(event)
    const handleInterrupt = (event?: Event) => {
      if (isUnrelatedPointerEvent(event, pointerId)) return
      this.finishGesture(true, null)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') this.finishGesture(true, null)
    }

    window.addEventListener('pointermove', handleMove, true)
    window.addEventListener('pointerup', handleUp, true)
    window.addEventListener('pointercancel', handleInterrupt, true)
    window.addEventListener('blur', handleInterrupt, true)
    window.addEventListener('contextmenu', handleInterrupt, true)
    window.addEventListener('keydown', handleKeyDown, true)
    captureNode.addEventListener('lostpointercapture', handleInterrupt)

    return () => {
      window.removeEventListener('pointermove', handleMove, true)
      window.removeEventListener('pointerup', handleUp, true)
      window.removeEventListener('pointercancel', handleInterrupt, true)
      window.removeEventListener('blur', handleInterrupt, true)
      window.removeEventListener('contextmenu', handleInterrupt, true)
      window.removeEventListener('keydown', handleKeyDown, true)
      captureNode.removeEventListener('lostpointercapture', handleInterrupt)
    }
  }
}
