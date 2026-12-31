/**
 * 弹性按压运动状态机：以四通道阻尼弹簧驱动单个控件（及可选镜像节点）的按压鼓起、悬停预抬升与拖动回弹。
 * 运行在 renderer；持有 requestAnimationFrame 句柄并管理内联 `transform` 与 `data-press` 属性，由 `dispose()` 统一清理。
 */
import {
  combineLift,
  elasticTransform,
  HOVER_SWELL,
  LIFT_SNAP,
  PRESS_GROWTH_CEILING,
  PRESS_SPRING,
  pullLimit,
  rubberBand,
  SETTLE_SPRING,
  stepSpring,
  TRACK_SPRING,
  type SpringStep,
} from './elasticPressMath.ts'

const LIFT_POSITION_EPSILON = 0.003
const LIFT_SPEED_EPSILON = 0.02
const PULL_POSITION_EPSILON = 0.08
const PULL_SPEED_EPSILON = 1.5
const MAX_STEP_DELTA_S = 1 / 30
const INITIAL_STEP_DELTA_S = 1 / 60

type VisualPressPhase = 'hover' | 'active'
type StepStatus = 'running' | 'hover-paused' | 'idle'

interface MotionChannels {
  press: SpringStep
  hover: SpringStep
  pullX: SpringStep
  pullY: SpringStep
}

/** 创建弹性运动状态机时的可选配置。 */
export interface ElasticPressMotionOptions {
  /** 所有通道彻底回零并释放后触发的回调，供全局管理器回收实例。 */
  readonly onIdle?: () => void
  /** 满压鼓起的最大增量像素上限，默认 16px。 */
  readonly maxGrowth?: number
}

/** 当前已施加的弹性位移快照，用于会话层反算静态点击命中区域。 */
export interface PressOffset {
  readonly x: number
  readonly y: number
}

function createZeroChannels(): MotionChannels {
  return {
    press: { value: 0, velocity: 0 },
    hover: { value: 0, velocity: 0 },
    pullX: { value: 0, velocity: 0 },
    pullY: { value: 0, velocity: 0 },
  }
}

function channelSettled(
  step: SpringStep,
  target: number,
  positionEps: number,
  speedEps: number,
): boolean {
  return Math.abs(step.value - target) < positionEps && Math.abs(step.velocity) < speedEps
}

function writeElementVisual(
  node: HTMLElement | null,
  transform: string,
  phase: VisualPressPhase,
): void {
  if (node === null) return
  node.dataset.press = phase
  node.style.transform = transform
}

function clearElementVisual(node: HTMLElement | null): void {
  if (node === null) return
  node.style.removeProperty('transform')
  delete node.dataset.press
}

function readUnmodifiedTransform(element: HTMLElement): string {
  if (element.style.transform || typeof window.getComputedStyle !== 'function') return ''
  const raw = window.getComputedStyle(element).transform
  return raw && raw !== 'none' ? raw : ''
}

/**
 * 单个交互控件的弹性按压状态机：负责连按速度衔接、轻触冲顶、悬停静默省电与镜像滑块联动。
 */
export class ElasticPressMotion {
  private readonly element: HTMLElement
  private readonly onIdle: (() => void) | undefined
  private readonly maxGrowth: number
  private mirrorNode: HTMLElement | null = null
  private baselineTransform = ''
  private layoutSize = { width: 0, height: 0 }
  private pointerOffset = { x: 0, y: 0 }
  private isPressed = false
  private isCompletingTap = false
  private isHovered = false
  private hasSteppedOnce = false
  private channels: MotionChannels = createZeroChannels()
  private lastTickTime: number | null = null
  private rafHandle: number | null = null

  constructor(element: HTMLElement, optionsOrOnIdle?: ElasticPressMotionOptions | (() => void)) {
    this.element = element
    if (typeof optionsOrOnIdle === 'function') {
      this.onIdle = optionsOrOnIdle
      this.maxGrowth = PRESS_GROWTH_CEILING
      return
    }
    this.onIdle = optionsOrOnIdle?.onIdle
    this.maxGrowth = optionsOrOnIdle?.maxGrowth ?? PRESS_GROWTH_CEILING
  }

  /** 返回当前实时应用的弹性偏移像素。 */
  getOffset(): PressOffset {
    return { x: this.channels.pullX.value, y: this.channels.pullY.value }
  }

  /** 控件是否仍处于悬停、按压、轻触冲顶或回弹动画中。 */
  isActive(): boolean {
    return this.isPressed || this.isCompletingTap || this.isHovered || this.rafHandle !== null
  }

  /** 更新联动镜像节点；切换归属时立即清除旧镜像的内联变换。 */
  setMirror(mirror: HTMLElement | null): void {
    if (this.mirrorNode === mirror) return
    this.replaceMirror(mirror)
    if (this.mirrorNode !== null && this.isActive()) {
      this.renderFrame()
    }
  }

  /** 切换悬停预抬升状态；离开后平滑回落并在静止时自动停帧。 */
  setHovered(hovered: boolean, mirror: HTMLElement | null = this.mirrorNode): void {
    if (this.isHovered === hovered && this.mirrorNode === mirror) return
    if (mirror !== null && this.mirrorNode !== mirror) {
      this.replaceMirror(mirror)
    }
    this.isHovered = hovered
    const alreadyResting =
      !hovered &&
      !this.isPressed &&
      !this.isCompletingTap &&
      this.channels.hover.value === 0 &&
      this.rafHandle === null
    if (alreadyResting) return

    if (this.rafHandle === null) {
      this.snapshotLayoutWhenIdle()
      this.hasSteppedOnce = false
      this.lastTickTime = performance.now()
    }
    if (hovered && !this.isPressed && !this.isCompletingTap) {
      this.element.dataset.press ??= 'hover'
    }
    this.ensureLoopRunning()
  }

  /** 启动按压阶段，量取控件尺寸并无缝承接当前动画速度。 */
  begin(mirror: HTMLElement | null = null): void {
    this.replaceMirror(mirror)
    this.snapshotLayoutWhenIdle()
    this.pointerOffset = { x: 0, y: 0 }
    this.isPressed = true
    this.isCompletingTap = false
    this.hasSteppedOnce = false
    this.lastTickTime ??= performance.now()
    this.element.dataset.press = 'active'
    if (this.mirrorNode !== null) this.mirrorNode.dataset.press = 'active'
    this.ensureLoopRunning()
  }

  /** 更新指针相对按下点的原始偏移量，由下一帧追随弹簧顺滑引入。 */
  pull(offsetX: number, offsetY: number): void {
    if (!this.isPressed) return
    this.pointerOffset = { x: offsetX, y: offsetY }
  }

  /**
   * 结束按压：正常轻触若尚未达到 `LIFT_SNAP` 峰值则继续推升后回弹；异常取消直接回收。
   * @param cancelled 是否由失焦、Escape 或上下文打断触发。
   */
  release(cancelled = false): void {
    if (!this.isPressed) return
    this.isPressed = false
    this.isCompletingTap = !cancelled && this.channels.press.value < LIFT_SNAP
    this.lastTickTime ??= performance.now()
    this.ensureLoopRunning()
  }

  /** 立即取消挂起的动画帧并清空目标与镜像节点的全部内联样式。 */
  dispose(): void {
    if (this.rafHandle !== null) {
      window.cancelAnimationFrame(this.rafHandle)
      this.rafHandle = null
    }
    this.isPressed = false
    this.isCompletingTap = false
    this.isHovered = false
    this.lastTickTime = null
    this.baselineTransform = ''
    this.channels = createZeroChannels()
    clearElementVisual(this.element)
    clearElementVisual(this.mirrorNode)
    this.mirrorNode = null
    this.onIdle?.()
  }

  private replaceMirror(nextMirror: HTMLElement | null): void {
    if (this.mirrorNode !== null && this.mirrorNode !== nextMirror) {
      clearElementVisual(this.mirrorNode)
    }
    this.mirrorNode = nextMirror
  }

  private snapshotLayoutWhenIdle(): void {
    if (this.rafHandle === null) {
      const existing = readUnmodifiedTransform(this.element)
      if (existing) this.baselineTransform = existing
    }
    this.layoutSize = { width: this.element.offsetWidth, height: this.element.offsetHeight }
  }

  private ensureLoopRunning(): void {
    if (this.rafHandle !== null) return
    this.rafHandle = window.requestAnimationFrame(this.onAnimationFrame)
  }

  private readonly onAnimationFrame = (timestamp: number): void => {
    this.rafHandle = null
    if (!this.element.isConnected) {
      this.dispose()
      return
    }
    const deltaSeconds = this.consumeFrameDelta(timestamp)
    const status = this.stepPhysics(deltaSeconds)
    if (status === 'idle') {
      this.finishAndClean()
      return
    }
    this.renderFrame()
    if (status === 'hover-paused') {
      this.lastTickTime = null
      return
    }
    this.ensureLoopRunning()
  }

  private consumeFrameDelta(timestamp: number): number {
    const previous = this.lastTickTime ?? timestamp
    this.lastTickTime = timestamp
    const rawDelta = (timestamp - previous) / 1000
    const isZeroInitialTick = !this.hasSteppedOnce && rawDelta <= 0
    this.hasSteppedOnce = true
    if (isZeroInitialTick) return INITIAL_STEP_DELTA_S
    return Math.max(0, Math.min(rawDelta, MAX_STEP_DELTA_S))
  }

  private stepPhysics(deltaSeconds: number): StepStatus {
    const pressGoal = this.isPressed || this.isCompletingTap ? 1 : 0
    this.channels.press = stepSpring(this.channels.press, {
      ...PRESS_SPRING,
      target: pressGoal,
      deltaSeconds,
    })
    if (this.isCompletingTap && this.channels.press.value >= LIFT_SNAP) {
      this.isCompletingTap = false
    }

    const hoverGoal = this.isHovered ? HOVER_SWELL : 0
    this.channels.hover = stepSpring(this.channels.hover, {
      ...SETTLE_SPRING,
      target: hoverGoal,
      deltaSeconds,
    })

    this.stepPullChannels(deltaSeconds)

    if (this.isPressed || this.isCompletingTap) return 'running'
    if (!this.allChannelsSettled(hoverGoal)) return 'running'

    if (!this.isHovered) return 'idle'
    this.channels = {
      press: { value: 0, velocity: 0 },
      hover: { value: HOVER_SWELL, velocity: 0 },
      pullX: { value: 0, velocity: 0 },
      pullY: { value: 0, velocity: 0 },
    }
    return 'hover-paused'
  }

  private stepPullChannels(deltaSeconds: number): void {
    if (this.isPressed) {
      const maxPull = pullLimit(Math.min(this.layoutSize.width, this.layoutSize.height))
      const goalX = rubberBand(this.pointerOffset.x, maxPull)
      const goalY = rubberBand(this.pointerOffset.y, maxPull)
      this.channels.pullX = stepSpring(this.channels.pullX, {
        ...TRACK_SPRING,
        target: goalX,
        deltaSeconds,
      })
      this.channels.pullY = stepSpring(this.channels.pullY, {
        ...TRACK_SPRING,
        target: goalY,
        deltaSeconds,
      })
      return
    }
    this.channels.pullX = stepSpring(this.channels.pullX, {
      ...PRESS_SPRING,
      target: 0,
      deltaSeconds,
    })
    this.channels.pullY = stepSpring(this.channels.pullY, {
      ...PRESS_SPRING,
      target: 0,
      deltaSeconds,
    })
  }

  private allChannelsSettled(hoverGoal: number): boolean {
    return (
      channelSettled(this.channels.press, 0, LIFT_POSITION_EPSILON, LIFT_SPEED_EPSILON) &&
      channelSettled(this.channels.pullX, 0, PULL_POSITION_EPSILON, PULL_SPEED_EPSILON) &&
      channelSettled(this.channels.pullY, 0, PULL_POSITION_EPSILON, PULL_SPEED_EPSILON) &&
      channelSettled(this.channels.hover, hoverGoal, LIFT_POSITION_EPSILON, LIFT_SPEED_EPSILON)
    )
  }

  private renderFrame(): void {
    const phase: VisualPressPhase = this.isPressed || this.isCompletingTap ? 'active' : 'hover'
    const lift = combineLift(this.channels.press.value, this.channels.hover.value)
    const elastic = elasticTransform({
      width: this.layoutSize.width,
      height: this.layoutSize.height,
      lift,
      pullX: this.channels.pullX.value,
      pullY: this.channels.pullY.value,
      maxGrowth: this.maxGrowth,
    })
    const elementTransform =
      this.baselineTransform && elastic !== 'none'
        ? `${this.baselineTransform} ${elastic}`
        : elastic
    writeElementVisual(this.element, elementTransform, phase)
    writeElementVisual(this.mirrorNode, elastic, phase)
  }

  private finishAndClean(): void {
    this.channels = createZeroChannels()
    this.isCompletingTap = false
    this.lastTickTime = null
    this.baselineTransform = ''
    clearElementVisual(this.element)
    clearElementVisual(this.mirrorNode)
    this.mirrorNode = null
    this.onIdle?.()
  }
}
