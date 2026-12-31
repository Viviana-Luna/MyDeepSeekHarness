/**
 * 空会话预设液态玻璃透镜控制 Hook：驱动单块选中透镜的弹簧滑移、按压蓄力、高速拉伸、
 * 落位与越界挤压回弹以及横向拖拽切换预设。
 * 运行在 renderer；持有 LiquidGlassEngine、ResizeObserver、系统动效监听与指针监听，卸载时全部释放。
 */
import { useLayoutEffect, useRef } from 'react'
import { createTabGlass, scaleTabGlass } from '../../../../../shared/ui/tab-glass.ts'
import {
  BASE_STRENGTH,
  clampNumber,
  computePresetLensDeformation,
  createPresetMotion,
  type PresetLensDeformation,
  type PresetLensPhysicsInput,
  type PresetMotionController,
  type PresetMotionState,
} from './preset-glass-motion.ts'

export { computePresetLensDeformation, type PresetLensDeformation, type PresetLensPhysicsInput }

/** 启用预设透镜指针交互（按压蓄力与横向拖拽切换）的可选回调配置。 */
export interface PresetGlassOptions {
  readonly interactive?: boolean
  onSelect?: (id: string) => void
}

interface PresetLensNodes {
  readonly root: HTMLDivElement
  readonly material: HTMLDivElement
  readonly defs: HTMLDivElement
  readonly lens: HTMLDivElement
}

interface PresetPointerCallbacks {
  readonly isInteractive: () => boolean
  readonly isReducedMotion: () => boolean
  readonly onDragSelect: (id: string) => void
  readonly onSync: () => void
}

interface PresetPointerSession {
  pointerId: number
  startX: number
  lastX: number
  lastTimestamp: number
  grabOffset: number
  isDragging: boolean
  suppressNextClick: boolean
  velocity: number
  hoveredButton: HTMLButtonElement | null
}

interface PresetPointerContext {
  readonly nodes: PresetLensNodes
  readonly motion: PresetMotionController
  readonly session: PresetPointerSession
  readonly callbacks: PresetPointerCallbacks
}

interface PresetLensRuntime {
  readonly nodes: PresetLensNodes
  readonly engine: ReturnType<typeof createTabGlass>
  readonly lensRegions: readonly SVGElement[]
  readonly reducedMedia: MediaQueryList
  targetWidth: number
  targetHeight: number
  activeButton: HTMLButtonElement | null
  lastStrength: number
  lastAberration: number
  lastSpecular: number
  lastMapWidth: number
  lastMapHeight: number
  lastMapTimestamp: number
  mapResizeTimer: number | null
}

const DRAG_THRESHOLD_PX = 5
const RUBBER_BAND_MAX_PX = 22
const RUBBER_BAND_FACTOR = 0.35
const MAP_RESIZE_THROTTLE_MS = 120
const OPTICAL_EPSILON = 1e-4

function measureButtonGeometry(root: HTMLDivElement, button: HTMLButtonElement) {
  const rect = button.getBoundingClientRect()
  const rootLeft = root.getBoundingClientRect().left
  return {
    center: rect.left + rect.width / 2 - rootLeft,
    width: rect.width,
  }
}

function resolveMapQuality(width: number): number {
  const dpr = window.devicePixelRatio || 1
  return Math.min(1024, Math.max(512, Math.ceil((width * dpr) / 2) * 2))
}

function measureInitialLensBox(root: HTMLDivElement): {
  readonly width: number
  readonly height: number
  readonly quality: number
  readonly measured: boolean
} {
  const active = root.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
  const rect = active?.getBoundingClientRect()
  if (rect !== undefined && rect.width > 0 && rect.height > 0) {
    return {
      width: rect.width,
      height: rect.height,
      quality: resolveMapQuality(rect.width),
      measured: true,
    }
  }
  return { width: 100, height: 28, quality: 512, measured: false }
}

function applyRubberBandCenter(rawCenter: number, minCenter: number, maxCenter: number): number {
  if (rawCenter < minCenter) {
    return minCenter - Math.min(RUBBER_BAND_MAX_PX, (minCenter - rawCenter) * RUBBER_BAND_FACTOR)
  }
  if (rawCenter > maxCenter) {
    return maxCenter + Math.min(RUBBER_BAND_MAX_PX, (rawCenter - maxCenter) * RUBBER_BAND_FACTOR)
  }
  return rawCenter
}

function findNearestButton(
  root: HTMLDivElement,
  buttons: readonly HTMLButtonElement[],
  center: number,
): HTMLButtonElement {
  return buttons.reduce((best, candidate) => {
    const candidateDistance = Math.abs(measureButtonGeometry(root, candidate).center - center)
    const bestDistance = Math.abs(measureButtonGeometry(root, best).center - center)
    return candidateDistance < bestDistance ? candidate : best
  })
}

function handlePointerStart(context: PresetPointerContext, event: PointerEvent): void {
  const { nodes, motion, session, callbacks } = context
  if (event.button !== 0 || !event.isPrimary || !callbacks.isInteractive()) return
  if (!(event.target instanceof Element)) return
  const button = event.target.closest<HTMLButtonElement>('button')
  if (button === null || button.disabled || button.getAttribute('aria-disabled') === 'true') return

  session.suppressNextClick = false
  session.pointerId = event.pointerId
  session.startX = event.clientX
  session.lastX = event.clientX
  session.lastTimestamp = event.timeStamp
  session.isDragging = false
  session.hoveredButton = button.dataset.presetId === undefined ? null : button

  const rootLeft = nodes.root.getBoundingClientRect().left
  const isPressedButton = button.getAttribute('aria-pressed') === 'true'
  session.grabOffset = isPressedButton ? event.clientX - rootLeft - motion.getCenter() : 0

  if (!callbacks.isReducedMotion()) {
    nodes.lens.dataset.pressed = 'true'
    motion.setPressure(1)
  }
}

function handlePointerDragMove(context: PresetPointerContext, event: PointerEvent): void {
  const { nodes, motion, session } = context
  const buttons = [
    ...nodes.root.querySelectorAll<HTMLButtonElement>('button[data-preset-id]:not(:disabled)'),
  ]
  if (buttons.length < 2) return
  if (!session.isDragging) {
    if (Math.abs(event.clientX - session.startX) <= DRAG_THRESHOLD_PX) return
    session.isDragging = true
    nodes.root.dataset.dragging = 'true'
    if (!nodes.root.hasPointerCapture?.(session.pointerId)) {
      nodes.root.setPointerCapture?.(session.pointerId)
    }
  }

  const first = measureButtonGeometry(nodes.root, buttons[0]!)
  const last = measureButtonGeometry(nodes.root, buttons.at(-1)!)
  const rawCenter = event.clientX - nodes.root.getBoundingClientRect().left - session.grabOffset
  const clampedCenter = applyRubberBandCenter(rawCenter, first.center, last.center)

  const deltaSeconds = Math.max(0.004, (event.timeStamp - session.lastTimestamp) / 1000)
  session.velocity = clampNumber((event.clientX - session.lastX) / deltaSeconds, -1800, 1800)
  session.lastX = event.clientX
  session.lastTimestamp = event.timeStamp

  const nearest = findNearestButton(nodes.root, buttons, clampedCenter)
  session.hoveredButton = nearest
  motion.setDrag(clampedCenter, measureButtonGeometry(nodes.root, nearest).width, session.velocity)
  event.preventDefault()
}

function concludePointerSession(context: PresetPointerContext, cancelled: boolean): void {
  const { nodes, motion, session, callbacks } = context
  if (session.pointerId < 0) return
  const activePointerId = session.pointerId
  const wasDragging = session.isDragging
  const hovered = session.hoveredButton
  const releaseVelocity = clampNumber(session.velocity, -900, 900)

  session.pointerId = -1
  session.isDragging = false
  session.hoveredButton = null
  session.velocity = 0
  delete nodes.lens.dataset.pressed
  delete nodes.root.dataset.dragging
  if (nodes.root.hasPointerCapture?.(activePointerId)) {
    nodes.root.releasePointerCapture?.(activePointerId)
  }
  motion.setPressure(0)
  if (!wasDragging) return

  session.suppressNextClick = true
  if (!cancelled && hovered !== null) {
    const metrics = measureButtonGeometry(nodes.root, hovered)
    motion.endDrag(metrics.center, metrics.width, releaseVelocity * 0.35)
    const presetId = hovered.dataset.presetId
    if (presetId !== undefined && hovered.getAttribute('aria-pressed') !== 'true') {
      callbacks.onDragSelect(presetId)
    }
    return
  }

  const activeButton = nodes.root.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
  if (activeButton !== null) {
    const origin = measureButtonGeometry(nodes.root, activeButton)
    motion.endDrag(origin.center, origin.width, 0)
  }
  callbacks.onSync()
}

function createInitialPointerSession(): PresetPointerSession {
  return {
    pointerId: -1,
    startX: 0,
    lastX: 0,
    lastTimestamp: 0,
    grabOffset: 0,
    isDragging: false,
    suppressNextClick: false,
    velocity: 0,
    hoveredButton: null,
  }
}

function attachPresetPointerController(
  nodes: PresetLensNodes,
  motion: PresetMotionController,
  callbacks: PresetPointerCallbacks,
) {
  const session = createInitialPointerSession()
  const context: PresetPointerContext = { nodes, motion, session, callbacks }
  const cancelSession = () => {
    concludePointerSession(context, true)
  }
  const finishPointerEvent = (event: Event) => {
    const pointer = event as PointerEvent
    if (pointer.pointerId === session.pointerId) {
      concludePointerSession(context, pointer.type !== 'pointerup')
    }
  }
  const bindings: readonly [EventTarget, string, EventListener, boolean?][] = [
    [nodes.root, 'pointerdown', event => handlePointerStart(context, event as PointerEvent)],
    [
      window,
      'pointermove',
      event => {
        const pointer = event as PointerEvent
        if (
          pointer.pointerId === session.pointerId &&
          !callbacks.isReducedMotion() &&
          callbacks.isInteractive()
        ) {
          handlePointerDragMove(context, pointer)
        }
      },
    ],
    [window, 'pointerup', finishPointerEvent],
    [window, 'pointercancel', finishPointerEvent],
    [nodes.root, 'lostpointercapture', finishPointerEvent],
    [
      nodes.root,
      'click',
      event => {
        if (!session.suppressNextClick) return
        session.suppressNextClick = false
        event.preventDefault()
        event.stopPropagation()
      },
      true,
    ],
    [window, 'blur', cancelSession],
    [
      window,
      'keydown',
      event => {
        if ((event as KeyboardEvent).key === 'Escape' && session.pointerId >= 0) {
          event.preventDefault()
          concludePointerSession(context, true)
        }
      },
    ],
  ]

  for (const [target, eventName, listener, capture] of bindings) {
    target.addEventListener(eventName, listener, capture)
  }

  return {
    cancel: cancelSession,
    dispose() {
      concludePointerSession(context, true)
      for (const [target, eventName, listener, capture] of bindings) {
        target.removeEventListener(eventName, listener, capture)
      }
    },
  }
}

function paintPresetLensFrame(
  runtime: PresetLensRuntime,
  motionState: PresetMotionState,
  moving: boolean,
): void {
  const { root, material, lens } = runtime.nodes
  const rootRect = root.getBoundingClientRect()
  const materialRect = material.getBoundingClientRect()
  if (rootRect.width <= 0 || materialRect.width <= 0) return

  const reducedMotion = runtime.reducedMedia.matches
  const deformation = computePresetLensDeformation({
    center: motionState.position.value,
    width: motionState.size.value,
    targetWidth: runtime.targetWidth,
    trackWidth: rootRect.width,
    velocity: motionState.dragging ? motionState.dragVelocity : motionState.position.velocity,
    pressure: motionState.pressure,
    bulge: motionState.bulge,
    impact: motionState.impact,
    reducedMotion,
  })
  const relativeX =
    (deformation.paintedCenter + rootRect.left - materialRect.left) / materialRect.width
  const widthScale = Math.min(1, 432 / Math.max(1, materialRect.width))
  const strength = (BASE_STRENGTH + deformation.strengthBoost) * widthScale

  runtime.engine.setPosition(relativeX, 0.5)
  const opticalChanged =
    Math.abs(strength - runtime.lastStrength) > OPTICAL_EPSILON ||
    Math.abs(deformation.chromaticAberration - runtime.lastAberration) > OPTICAL_EPSILON ||
    Math.abs(deformation.specular - runtime.lastSpecular) > OPTICAL_EPSILON
  if (opticalChanged) {
    runtime.lastStrength = strength
    runtime.lastAberration = deformation.chromaticAberration
    runtime.lastSpecular = deformation.specular
    runtime.engine.setOptions({
      strength,
      chromaticAberration: deformation.chromaticAberration,
      specular: deformation.specular,
    })
  }

  const widthRatio = runtime.lastMapWidth > 0 ? runtime.targetWidth / runtime.lastMapWidth : 1
  scaleTabGlass(lens, runtime.lensRegions, deformation.scaleX * widthRatio, deformation.scaleY)
  if (moving && !reducedMotion) {
    lens.dataset.moving = 'true'
  } else {
    delete lens.dataset.moving
  }
}

function schedulePresetMapResize(runtime: PresetLensRuntime, immediate: boolean): void {
  const unchanged =
    runtime.lastMapWidth !== 0 &&
    Math.abs(runtime.targetWidth - runtime.lastMapWidth) < 1 &&
    Math.abs(runtime.targetHeight - runtime.lastMapHeight) < 1
  if (unchanged) return

  const commitMapSize = () => {
    runtime.mapResizeTimer = null
    runtime.lastMapTimestamp = performance.now()
    runtime.lastMapWidth = runtime.targetWidth
    runtime.lastMapHeight = runtime.targetHeight
    runtime.engine.setOptions({
      width: runtime.targetWidth,
      height: runtime.targetHeight,
      quality: resolveMapQuality(runtime.targetWidth),
    })
  }

  const now = performance.now()
  if (
    immediate ||
    runtime.lastMapWidth === 0 ||
    now - runtime.lastMapTimestamp >= MAP_RESIZE_THROTTLE_MS
  ) {
    if (runtime.mapResizeTimer !== null) window.clearTimeout(runtime.mapResizeTimer)
    commitMapSize()
    return
  }
  if (runtime.mapResizeTimer !== null) window.clearTimeout(runtime.mapResizeTimer)
  runtime.mapResizeTimer = window.setTimeout(commitMapSize, MAP_RESIZE_THROTTLE_MS)
}

function synchronizeLensTarget(
  runtime: PresetLensRuntime,
  motion: PresetMotionController,
  observer: ResizeObserver,
): void {
  const { root, lens } = runtime.nodes
  const reducedMotion = runtime.reducedMedia.matches
  motion.setReduced(reducedMotion)

  const nextActive = root.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
  const activeRect = nextActive?.getBoundingClientRect()
  if (nextActive === null || activeRect === undefined || activeRect.width === 0) {
    lens.hidden = true
    delete root.dataset.glassReady
    delete lens.dataset.moving
    delete lens.dataset.pressed
    motion.stop()
    if (runtime.activeButton !== null) observer.unobserve(runtime.activeButton)
    runtime.activeButton = null
    return
  }

  const isInitialTarget = runtime.activeButton === null
  if (runtime.activeButton !== nextActive) {
    if (runtime.activeButton !== null) observer.unobserve(runtime.activeButton)
    observer.observe(nextActive)
    runtime.activeButton = nextActive
  }

  const sizeChanged =
    runtime.targetWidth !== activeRect.width || runtime.targetHeight !== activeRect.height
  runtime.targetWidth = activeRect.width
  runtime.targetHeight = activeRect.height
  const targetCenter = activeRect.left + activeRect.width / 2 - root.getBoundingClientRect().left
  if (isInitialTarget || sizeChanged) {
    schedulePresetMapResize(runtime, isInitialTarget)
  }

  lens.hidden = false
  root.dataset.glassReady = 'true'
  motion.move(targetCenter, runtime.targetWidth, isInitialTarget || reducedMotion)
}

function mountPresetLensBinding(
  nodes: PresetLensNodes,
  callbacks: {
    readonly isInteractive: () => boolean
    readonly onDragSelect: (id: string) => void
  },
) {
  const reducedMedia = matchMedia('(prefers-reduced-motion: reduce)')
  const initialBox = measureInitialLensBox(nodes.root)
  const engine = createTabGlass(
    {
      container: nodes.root,
      filtered: nodes.material,
      defsHost: nodes.defs,
      shadow: nodes.lens,
    },
    initialBox.width,
    initialBox.height,
    initialBox.quality,
  )
  const runtime: PresetLensRuntime = {
    nodes,
    engine,
    lensRegions: [...nodes.defs.querySelectorAll<SVGElement>('[data-lens]')],
    reducedMedia,
    targetWidth: initialBox.width,
    targetHeight: initialBox.height,
    activeButton: null,
    lastStrength: -1,
    lastAberration: -1,
    lastSpecular: -1,
    lastMapWidth: initialBox.measured ? initialBox.width : 0,
    lastMapHeight: initialBox.measured ? initialBox.height : 0,
    lastMapTimestamp: initialBox.measured ? performance.now() : 0,
    mapResizeTimer: null,
  }
  const motion = createPresetMotion((state, moving) => paintPresetLensFrame(runtime, state, moving))
  motion.setReduced(reducedMedia.matches)
  engine.onMap = () => {
    if (!nodes.lens.hidden) motion.repaint()
  }

  const sync = () => synchronizeLensTarget(runtime, motion, observer)
  const observer = new ResizeObserver(sync)
  const pointer = attachPresetPointerController(nodes, motion, {
    isInteractive: callbacks.isInteractive,
    isReducedMotion: () => reducedMedia.matches,
    onDragSelect: callbacks.onDragSelect,
    onSync: sync,
  })
  observer.observe(nodes.root)
  reducedMedia.addEventListener('change', sync)
  sync()

  return {
    sync,
    cancelPointer: pointer.cancel,
    dispose() {
      pointer.dispose()
      motion.stop()
      observer.disconnect()
      if (runtime.mapResizeTimer !== null) {
        window.clearTimeout(runtime.mapResizeTimer)
        runtime.mapResizeTimer = null
      }
      reducedMedia.removeEventListener('change', sync)
      engine.onMap = null
      engine.destroy()
      nodes.lens.style.transform = ''
      delete nodes.lens.dataset.moving
      delete nodes.lens.dataset.pressed
      delete nodes.root.dataset.glassReady
      delete nodes.root.dataset.dragging
    },
  }
}

/** 装配空会话预设选中透镜，预设或布局变动时重新对齐目标，卸载时统一释放滤镜与监听。 */
export function usePresetGlass(
  selected: string | undefined,
  layout: unknown,
  options: PresetGlassOptions = {},
) {
  const root = useRef<HTMLDivElement>(null)
  const material = useRef<HTMLDivElement>(null)
  const defs = useRef<HTMLDivElement>(null)
  const lens = useRef<HTMLDivElement>(null)
  const syncRef = useRef<(() => void) | null>(null)
  const cancelPointerRef = useRef<(() => void) | null>(null)
  const interactiveRef = useRef(options.interactive ?? true)
  const onSelectRef = useRef(options.onSelect)
  interactiveRef.current = options.interactive ?? true
  onSelectRef.current = options.onSelect

  useLayoutEffect(() => {
    if (typeof ResizeObserver !== 'function' || typeof matchMedia !== 'function') return
    if (!root.current || !material.current || !defs.current || !lens.current) return
    const binding = mountPresetLensBinding(
      { root: root.current, material: material.current, defs: defs.current, lens: lens.current },
      {
        isInteractive: () => interactiveRef.current,
        onDragSelect: id => onSelectRef.current?.(id),
      },
    )
    syncRef.current = binding.sync
    cancelPointerRef.current = binding.cancelPointer
    return () => {
      syncRef.current = null
      cancelPointerRef.current = null
      binding.dispose()
    }
  }, [])

  useLayoutEffect(() => {
    if (!interactiveRef.current) cancelPointerRef.current?.()
    syncRef.current?.()
  }, [layout, options.interactive, selected])

  return { root, material, defs, lens }
}
