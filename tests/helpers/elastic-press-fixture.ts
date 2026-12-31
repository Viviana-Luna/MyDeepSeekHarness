/**
 * 弹性按压交互测试通用夹具（运行在 Vitest jsdom 环境）：
 * 提供虚拟指针事件派发、指针捕获桩、单帧推进以及按压收敛轮询辅助，不持有持久外部资源。
 */
import { fireEvent } from '@testing-library/react'

/** 派发虚拟指针事件的可选参数。 */
export interface PointerEventInitOptions {
  readonly pointerId?: number
  readonly pointerType?: string
  readonly clientX?: number
  readonly clientY?: number
  readonly button?: number
  readonly relatedTarget?: EventTarget | null
}

/** 指针捕获记录项。 */
export interface PointerCaptureRecord {
  readonly element: Element
  readonly pointerId: number
}

/** 挂载 jsdom 缺失的指针捕获与元素几何桩；返回读取与清空捕获日志的句柄。 */
export function stubElasticDomEnvironment(options: {
  readonly defaultWidth: number
  readonly defaultHeight: number
  readonly respectMockDataset?: boolean
}): {
  readonly readCaptureLog: () => readonly PointerCaptureRecord[]
  readonly clearCaptureLog: () => void
} {
  const captureLog: PointerCaptureRecord[] = []
  const { defaultWidth, defaultHeight, respectMockDataset = false } = options

  Object.defineProperties(window.HTMLElement.prototype, {
    setPointerCapture: {
      configurable: true,
      value(this: Element, pointerId: number) {
        captureLog.push({ element: this, pointerId })
      },
    },
    releasePointerCapture: { configurable: true, value: () => undefined },
    hasPointerCapture: { configurable: true, value: () => false },
  })

  Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get() {
      if (respectMockDataset) {
        return Number((this as HTMLElement).dataset.mockWidth ?? defaultWidth)
      }
      return defaultWidth
    },
  })

  Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      if (respectMockDataset) {
        return Number((this as HTMLElement).dataset.mockHeight ?? defaultHeight)
      }
      return defaultHeight
    },
  })

  Object.defineProperty(window.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      left: 0,
      top: 0,
      right: defaultWidth,
      bottom: defaultHeight,
      width: defaultWidth,
      height: defaultHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  })

  return {
    readCaptureLog: () => captureLog,
    clearCaptureLog: () => {
      captureLog.length = 0
    },
  }
}

/** 等待下一帧 animationFrame 执行完成。 */
export async function nextAnimationFrame(): Promise<void> {
  await new Promise(resolve => window.requestAnimationFrame(() => resolve(undefined)))
}

/** 持续推帧直至目标元素的按压标记与行内 transform 全部清除或达到帧上限。 */
export async function waitUntilPressSettled(element: HTMLElement, maxFrames = 150): Promise<void> {
  if (maxFrames <= 0) return
  await nextAnimationFrame()
  if (element.dataset.press === undefined && element.style.transform === '') return
  await waitUntilPressSettled(element, maxFrames - 1)
}

/** 按帧轮询给定条件直至成立或达到最大帧数。 */
export async function waitForFrameCondition(
  predicate: () => boolean,
  maxFrames = 60,
): Promise<boolean> {
  if (predicate()) return true
  if (maxFrames <= 0) return false
  await nextAnimationFrame()
  return waitForFrameCondition(predicate, maxFrames - 1)
}

/** 在 jsdom 中合成带 pointerId / pointerType / isPrimary 属性的指针事件并派发。 */
export function dispatchVirtualPointer(
  target: Window | Document | Node | Element,
  type:
    'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'pointerover' | 'pointerout',
  options: PointerEventInitOptions = {},
): void {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: options.clientX ?? 16,
    clientY: options.clientY ?? 16,
    button: options.button ?? 0,
    relatedTarget: options.relatedTarget ?? null,
  })
  Object.defineProperties(event, {
    pointerId: { value: options.pointerId ?? 1 },
    pointerType: { value: options.pointerType ?? 'mouse' },
    isPrimary: { value: true },
  })
  fireEvent(target, event)
}
