/**
 * 空会话预设液态玻璃透镜控制器：在 renderer 驱动单块选中透镜的弹簧运动、按压蓄力、
 * 高速拉伸、落位/边界挤压回弹与横向拖拽切换；卸载时释放 SVG 滤镜、观察器与事件监听。
 */
import { useLayoutEffect, useRef } from 'react'
import { createTabGlass, scaleTabGlass } from '../../../../../shared/ui/tab-glass.ts'
import {
  BASE_STRENGTH,
  clampNumber as clamp,
  computePresetLensDeformation,
  createPresetMotion,
  type PresetLensDeformation,
  type PresetLensPhysicsInput,
  type PresetMotionController as MotionController,
  type PresetMotionState as MotionState,
} from './preset-glass-motion.ts'

export { computePresetLensDeformation, type PresetLensDeformation, type PresetLensPhysicsInput }

/** 启用预设透镜指针交互（按压蓄力与横向拖拽切换）的可选回调配置。 */
export interface PresetGlassOptions {
  readonly interactive?: boolean
  onSelect?: (id: string) => void
}

type LensElements = Record<'root' | 'material' | 'defs' | 'lens', HTMLDivElement>
type PointerState = {
  id: number
  startX: number
  lastX: number
  lastTime: number
  grabOffset: number
  dragging: boolean
  suppressClick: boolean
  velocity: number
  hovered: HTMLButtonElement | null
}
type PointerCallbacks = {
  readonly isInteractive: () => boolean
  readonly isReduced: () => boolean
  readonly onDragSelect: (id: string) => void
  readonly onSync: () => void
}
type LensRuntime = {
  readonly elements: LensElements
  readonly engine: ReturnType<typeof createTabGlass>
  readonly regions: readonly SVGElement[]
  readonly reduced: MediaQueryList
  targetWidth: number
  targetHeight: number
  active: HTMLButtonElement | null
  lastStrength: number
  lastAberration: number
  lastSpecular: number
  lastMapWidth: number
  lastMapHeight: number
  lastMapAt: number
  mapTimer: number | null
}

const isReducedPreference = (reduced: MediaQueryList) => reduced.matches

type PointerContext = {
  readonly elements: LensElements
  readonly motion: MotionController
  readonly state: PointerState
  readonly callbacks: PointerCallbacks
}

function buttonMetrics(root: HTMLDivElement, button: HTMLButtonElement) {
  const rect = button.getBoundingClientRect()
  return {
    center: rect.left + rect.width / 2 - root.getBoundingClientRect().left,
    width: rect.width,
  }
}

function beginPointerGesture(context: PointerContext, event: PointerEvent) {
  const { elements, motion, state, callbacks } = context
  if (event.button !== 0 || !event.isPrimary || !callbacks.isInteractive()) return
  if (!(event.target instanceof Element)) return
  const button = event.target.closest<HTMLButtonElement>('button')
  if (button === null || button.disabled || button.getAttribute('aria-disabled') === 'true') return
  state.suppressClick = false
  state.id = event.pointerId
  state.startX = event.clientX
  state.lastX = event.clientX
  state.lastTime = event.timeStamp
  state.dragging = false
  state.hovered = button.dataset.presetId === undefined ? null : button
  const rootLeft = elements.root.getBoundingClientRect().left
  state.grabOffset =
    button.getAttribute('aria-pressed') === 'true'
      ? event.clientX - rootLeft - motion.getCenter()
      : 0
  if (!callbacks.isReduced()) {
    elements.lens.dataset.pressed = 'true'
    motion.setPressure(1)
  }
}

function updatePointerDrag(context: PointerContext, event: PointerEvent) {
  const { elements, motion, state } = context
  const buttons = [
    ...elements.root.querySelectorAll<HTMLButtonElement>('button[data-preset-id]:not(:disabled)'),
  ]
  if (buttons.length < 2) return
  if (!state.dragging) {
    if (Math.abs(event.clientX - state.startX) <= 5) return
    state.dragging = true
    elements.root.dataset.dragging = 'true'
    if (!elements.root.hasPointerCapture?.(state.id)) elements.root.setPointerCapture?.(state.id)
  }
  const first = buttonMetrics(elements.root, buttons[0]!)
  const last = buttonMetrics(elements.root, buttons.at(-1)!)
  const raw = event.clientX - elements.root.getBoundingClientRect().left - state.grabOffset
  let center = raw
  if (raw < first.center) center = first.center - Math.min(22, (first.center - raw) * 0.35)
  else if (raw > last.center) center = last.center + Math.min(22, (raw - last.center) * 0.35)
  const dt = Math.max(0.004, (event.timeStamp - state.lastTime) / 1000)
  state.velocity = clamp((event.clientX - state.lastX) / dt, -1800, 1800)
  state.lastX = event.clientX
  state.lastTime = event.timeStamp
  const nearest = buttons.reduce((best, item) =>
    Math.abs(buttonMetrics(elements.root, item).center - center) <
    Math.abs(buttonMetrics(elements.root, best).center - center)
      ? item
      : best,
  )
  state.hovered = nearest
  motion.setDrag(center, buttonMetrics(elements.root, nearest).width, state.velocity)
  event.preventDefault()
}

function finishPointerGesture(context: PointerContext, cancelled: boolean) {
  const { elements, motion, state, callbacks } = context
  if (state.id < 0) return
  const pointerId = state.id
  const wasDragging = state.dragging
  const targetButton = state.hovered
  const releaseVelocity = clamp(state.velocity, -900, 900)
  state.id = -1
  state.dragging = false
  state.hovered = null
  state.velocity = 0
  delete elements.lens.dataset.pressed
  delete elements.root.dataset.dragging
  if (elements.root.hasPointerCapture?.(pointerId)) elements.root.releasePointerCapture?.(pointerId)
  motion.setPressure(0)
  if (!wasDragging) return
  state.suppressClick = true
  if (!cancelled && targetButton !== null) {
    const target = buttonMetrics(elements.root, targetButton)
    motion.endDrag(target.center, target.width, releaseVelocity * 0.35)
    const targetId = targetButton.dataset.presetId
    if (targetId !== undefined && targetButton.getAttribute('aria-pressed') !== 'true') {
      callbacks.onDragSelect(targetId)
    }
    return
  }
  const active = elements.root.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
  if (active !== null) {
    const origin = buttonMetrics(elements.root, active)
    motion.endDrag(origin.center, origin.width, 0)
  }
  callbacks.onSync()
}

function bindPointerInteraction(
  elements: LensElements,
  motion: MotionController,
  callbacks: PointerCallbacks,
) {
  const state: PointerState = {
    id: -1,
    startX: 0,
    lastX: 0,
    lastTime: 0,
    grabOffset: 0,
    dragging: false,
    suppressClick: false,
    velocity: 0,
    hovered: null,
  }
  const context: PointerContext = { elements, motion, state, callbacks }
  const onCancel = () => finishPointerGesture(context, true)
  const onEnd = (event: Event) => {
    const pointer = event as PointerEvent
    if (pointer.pointerId === state.id) finishPointerGesture(context, pointer.type !== 'pointerup')
  }
  const listeners: readonly [EventTarget, string, EventListener, boolean?][] = [
    [elements.root, 'pointerdown', event => beginPointerGesture(context, event as PointerEvent)],
    [
      window,
      'pointermove',
      event => {
        const pointer = event as PointerEvent
        if (pointer.pointerId === state.id && !callbacks.isReduced() && callbacks.isInteractive()) {
          updatePointerDrag(context, pointer)
        }
      },
    ],
    [window, 'pointerup', onEnd],
    [window, 'pointercancel', onEnd],
    [elements.root, 'lostpointercapture', onEnd],
    [
      elements.root,
      'click',
      event => {
        if (!state.suppressClick) return
        state.suppressClick = false
        event.preventDefault()
        event.stopPropagation()
      },
      true,
    ],
    [window, 'blur', onCancel],
    [
      window,
      'keydown',
      event => {
        if ((event as KeyboardEvent).key === 'Escape' && state.id >= 0) {
          event.preventDefault()
          finishPointerGesture(context, true)
        }
      },
    ],
  ]
  for (const [target, type, fn, capture] of listeners) target.addEventListener(type, fn, capture)
  return {
    cancel: onCancel,
    dispose() {
      finishPointerGesture(context, true)
      for (const [target, type, fn, capture] of listeners)
        target.removeEventListener(type, fn, capture)
    },
  }
}

function paintLensFrame(runtime: LensRuntime, state: MotionState, moving: boolean) {
  const { root, material, lens } = runtime.elements
  const rootBounds = root.getBoundingClientRect()
  const materialBounds = material.getBoundingClientRect()
  if (rootBounds.width <= 0 || materialBounds.width <= 0) return
  const reducedMotion = isReducedPreference(runtime.reduced)
  const deformation = computePresetLensDeformation({
    center: state.position.value,
    width: state.size.value,
    targetWidth: runtime.targetWidth,
    trackWidth: rootBounds.width,
    velocity: state.dragging ? state.dragVelocity : state.position.velocity,
    pressure: state.pressure,
    bulge: state.bulge,
    impact: state.impact,
    reducedMotion,
  })
  const positionX =
    (deformation.paintedCenter + rootBounds.left - materialBounds.left) / materialBounds.width
  const widthScale = Math.min(1, 432 / Math.max(1, materialBounds.width))
  const strength = (BASE_STRENGTH + deformation.strengthBoost) * widthScale
  runtime.engine.setPosition(positionX, 0.5)
  if (
    Math.abs(strength - runtime.lastStrength) > 1e-4 ||
    Math.abs(deformation.chromaticAberration - runtime.lastAberration) > 1e-4 ||
    Math.abs(deformation.specular - runtime.lastSpecular) > 1e-4
  ) {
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
  scaleTabGlass(lens, runtime.regions, deformation.scaleX * widthRatio, deformation.scaleY)
  if (moving && !reducedMotion) lens.dataset.moving = 'true'
  else delete lens.dataset.moving
}

function computePresetMapQuality(width: number): number {
  return Math.min(1024, Math.max(512, Math.ceil((width * (window.devicePixelRatio || 1)) / 2) * 2))
}

function measureInitialPresetLens(root: HTMLDivElement): {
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
      quality: computePresetMapQuality(rect.width),
      measured: true,
    }
  }
  return { width: 100, height: 28, quality: 512, measured: false }
}

function schedulePresetMapResize(runtime: LensRuntime, immediate: boolean) {
  if (
    runtime.lastMapWidth !== 0 &&
    Math.abs(runtime.targetWidth - runtime.lastMapWidth) < 1 &&
    Math.abs(runtime.targetHeight - runtime.lastMapHeight) < 1
  ) {
    return
  }
  const apply = () => {
    runtime.mapTimer = null
    runtime.lastMapAt = performance.now()
    runtime.lastMapWidth = runtime.targetWidth
    runtime.lastMapHeight = runtime.targetHeight
    const quality = computePresetMapQuality(runtime.targetWidth)
    runtime.engine.setOptions({ width: runtime.targetWidth, height: runtime.targetHeight, quality })
  }
  const now = performance.now()
  if (immediate || runtime.lastMapWidth === 0 || now - runtime.lastMapAt >= 120) {
    if (runtime.mapTimer !== null) window.clearTimeout(runtime.mapTimer)
    apply()
    return
  }
  if (runtime.mapTimer !== null) window.clearTimeout(runtime.mapTimer)
  runtime.mapTimer = window.setTimeout(apply, 120)
}

function syncLensTarget(runtime: LensRuntime, motion: MotionController, observer: ResizeObserver) {
  const { root, lens } = runtime.elements
  const reducedMotion = isReducedPreference(runtime.reduced)
  motion.setReduced(reducedMotion)
  const next = root.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
  const rect = next?.getBoundingClientRect()
  if (next === null || !rect || rect.width === 0) {
    lens.hidden = true
    delete root.dataset.glassReady
    delete lens.dataset.moving
    delete lens.dataset.pressed
    motion.stop()
    if (runtime.active !== null) observer.unobserve(runtime.active)
    runtime.active = null
    return
  }
  const first = runtime.active === null
  if (runtime.active !== next) {
    if (runtime.active !== null) observer.unobserve(runtime.active)
    observer.observe(next)
    runtime.active = next
  }
  const shapeChanged = runtime.targetWidth !== rect.width || runtime.targetHeight !== rect.height
  runtime.targetWidth = rect.width
  runtime.targetHeight = rect.height
  const targetCenter = rect.left + rect.width / 2 - root.getBoundingClientRect().left
  if (first || shapeChanged) schedulePresetMapResize(runtime, first)
  lens.hidden = false
  root.dataset.glassReady = 'true'
  motion.move(targetCenter, runtime.targetWidth, first || reducedMotion)
}

function bindLens(
  elements: LensElements,
  callbacks: { readonly isInteractive: () => boolean; readonly onDragSelect: (id: string) => void },
) {
  const { root, material, defs, lens } = elements
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const initial = measureInitialPresetLens(root)
  const engine = createTabGlass(
    { container: root, filtered: material, defsHost: defs, shadow: lens },
    initial.width,
    initial.height,
    initial.quality,
  )
  const runtime: LensRuntime = {
    elements,
    engine,
    regions: [...defs.querySelectorAll<SVGElement>('[data-lens]')],
    reduced,
    targetWidth: initial.width,
    targetHeight: initial.height,
    active: null,
    lastStrength: -1,
    lastAberration: -1,
    lastSpecular: -1,
    lastMapWidth: initial.measured ? initial.width : 0,
    lastMapHeight: initial.measured ? initial.height : 0,
    lastMapAt: initial.measured ? performance.now() : 0,
    mapTimer: null,
  }
  const motion = createPresetMotion((state, moving) => paintLensFrame(runtime, state, moving))
  motion.setReduced(isReducedPreference(reduced))
  engine.onMap = () => {
    if (!lens.hidden) motion.repaint()
  }
  const sync = () => syncLensTarget(runtime, motion, observer)
  const observer = new ResizeObserver(sync)
  const pointer = bindPointerInteraction(elements, motion, {
    isInteractive: callbacks.isInteractive,
    isReduced: () => isReducedPreference(reduced),
    onDragSelect: callbacks.onDragSelect,
    onSync: sync,
  })
  observer.observe(root)
  reduced.addEventListener('change', sync)
  sync()
  return {
    sync,
    cancelPointer: pointer.cancel,
    dispose() {
      pointer.dispose()
      motion.stop()
      observer.disconnect()
      if (runtime.mapTimer !== null) {
        window.clearTimeout(runtime.mapTimer)
        runtime.mapTimer = null
      }
      reduced.removeEventListener('change', sync)
      engine.onMap = null
      engine.destroy()
      lens.style.transform = ''
      delete lens.dataset.moving
      delete lens.dataset.pressed
      delete root.dataset.glassReady
      delete root.dataset.dragging
    },
  }
}

/** 装配一块选中透镜，预设或布局变化时重算目标，卸载时释放滤镜与指针监听。 */
export function usePresetGlass(
  selected: string | undefined,
  layout: unknown,
  options: PresetGlassOptions = {},
) {
  const root = useRef<HTMLDivElement>(null)
  const material = useRef<HTMLDivElement>(null)
  const defs = useRef<HTMLDivElement>(null)
  const lens = useRef<HTMLDivElement>(null)
  const sync = useRef<(() => void) | null>(null)
  const cancelPointer = useRef<(() => void) | null>(null)
  const interactiveRef = useRef(options.interactive ?? true)
  const onSelectRef = useRef(options.onSelect)
  interactiveRef.current = options.interactive ?? true
  onSelectRef.current = options.onSelect
  useLayoutEffect(() => {
    if (typeof ResizeObserver !== 'function' || typeof matchMedia !== 'function') return
    if (!root.current || !material.current || !defs.current || !lens.current) return
    const binding = bindLens(
      { root: root.current, material: material.current, defs: defs.current, lens: lens.current },
      {
        isInteractive: () => interactiveRef.current,
        onDragSelect: id => onSelectRef.current?.(id),
      },
    )
    sync.current = binding.sync
    cancelPointer.current = binding.cancelPointer
    return () => {
      sync.current = null
      cancelPointer.current = null
      binding.dispose()
    }
  }, [])
  useLayoutEffect(() => {
    if (!interactiveRef.current) cancelPointer.current?.()
    sync.current?.()
  }, [selected, layout, options.interactive])
  return { root, material, defs, lens }
}
