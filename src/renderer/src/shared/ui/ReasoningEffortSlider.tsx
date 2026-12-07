/**
 * 通用推理等级星云滑块：以连续拖拽 + 松手弹簧磁吸 + 实时 Canvas 2D 星海粒子引擎驱动推理档位调节，
 * 供原生模型菜单与 ACP 模型菜单共用；保持原生 range 输入的无障碍与键盘微调语义，卸载即释放动画帧。
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import {
  FX_BLEED_X,
  FX_BLEED_Y,
  isLightColorScheme,
  ReasoningEffortFxController,
  sampleEffortPalette,
} from './reasoning-effort-fx.ts'
import { clampUnit } from './reasoning-effort-palette.ts'
import styles from './ReasoningEffortSlider.module.css'

const THUMB_SIZE = 22
const TRACK_INSET = 3
const SHELL_BLEED_STYLE = {
  '--effort-bleed-x': `${String(FX_BLEED_X)}px`,
  '--effort-bleed-y': `${String(FX_BLEED_Y)}px`,
} as CSSProperties

/** 单个可选推理等级条目。 */
export interface ReasoningEffortChoice {
  readonly id: string | undefined
  readonly label: string
  readonly description?: string | undefined
}

/** 根据当前选中的推理等级标识解析在有序选项中的索引，未命中时回退至首项。 */
export function resolveEffortChoiceIndex(
  choices: readonly ReasoningEffortChoice[],
  selectedId: string | undefined,
): number {
  if (choices.length === 0) return -1
  const matched = choices.findIndex(choice => choice.id === selectedId)
  return matched >= 0 ? matched : 0
}

/** 推理等级滑块属性。 */
export interface ReasoningEffortSliderProps {
  readonly choices: readonly ReasoningEffortChoice[]
  readonly selectedId: string | undefined
  readonly disabled?: boolean | undefined
  readonly label?: string | undefined
  readonly onChange: (choice: ReasoningEffortChoice) => void
}

function readReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false
}

function applyCardEnergyVars(options: {
  readonly card: HTMLElement | null
  readonly shell: HTMLElement | null
  readonly visualProgress: number
  readonly velocity: number
  readonly energy: number
}): void {
  const { card, shell, visualProgress, velocity, energy } = options
  const light = isLightColorScheme()
  const palette = sampleEffortPalette(energy, light)
  if (card !== null) {
    card.style.setProperty('--effort-accent', palette.accent)
    card.style.setProperty('--effort-glow', palette.glow)
    card.style.setProperty('--effort-border', palette.border)
    card.style.setProperty('--effort-energy', energy.toFixed(3))
  }
  if (shell !== null) {
    const stretch = Math.min(0.18, Math.abs(velocity) * 0.025)
    shell.style.setProperty('--effort-visual', visualProgress.toFixed(4))
    shell.style.setProperty('--effort-thumb-sx', (1 + stretch).toFixed(3))
    shell.style.setProperty('--effort-thumb-sy', (1 - stretch * 0.55).toFixed(3))
  }
}

function useEffortFx(options: {
  readonly canvasRef: RefObject<HTMLCanvasElement | null>
  readonly shellRef: RefObject<HTMLDivElement | null>
  readonly cardRef: RefObject<HTMLDivElement | null>
  readonly committedProgress: number
  readonly draggingRef: RefObject<boolean>
  readonly hasChoices: boolean
}) {
  const { canvasRef, shellRef, cardRef, committedProgress, draggingRef, hasChoices } = options
  const fxRef = useRef<ReasoningEffortFxController | null>(null)
  const initialProgressRef = useRef(committedProgress)
  const [canvasActive, setCanvasActive] = useState(false)

  useLayoutEffect(() => {
    const canvas = canvasRef.current
    const shell = shellRef.current
    if (canvas === null || shell === null) return
    const initialProgress = initialProgressRef.current
    applyCardEnergyVars({
      card: cardRef.current,
      shell,
      visualProgress: initialProgress,
      velocity: 0,
      energy: initialProgress,
    })
    const controller = new ReasoningEffortFxController({
      canvas,
      initialProgress,
      thumbSize: THUMB_SIZE,
      reducedMotion: readReducedMotion(),
      onFrameSync: (visualProgress, velocity, energy) => {
        applyCardEnergyVars({
          card: cardRef.current,
          shell: shellRef.current,
          visualProgress,
          velocity,
          energy,
        })
      },
    })
    fxRef.current = controller
    const has2dCanvas = canvas.getContext('2d') !== null
    setCanvasActive(has2dCanvas)
    const syncSize = (): void => {
      const rect = shell.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) controller.resize(rect.width, rect.height)
    }
    syncSize()
    controller.start()
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(() => syncSize()) : null
    observer?.observe(shell)
    return () => {
      observer?.disconnect()
      controller.dispose()
      if (fxRef.current === controller) fxRef.current = null
    }
  }, [canvasRef, cardRef, hasChoices, shellRef])

  useLayoutEffect(() => {
    if (draggingRef.current) return
    const controller = fxRef.current
    controller?.setTarget(committedProgress, false)
    // Canvas 动画帧运行中时由弹簧物理每帧驱动 CSS 变量，避免 React 重绘瞬间覆写造成滑块一帧跳回。
    if (controller === null || !canvasActive || readReducedMotion()) {
      applyCardEnergyVars({
        card: cardRef.current,
        shell: shellRef.current,
        visualProgress: committedProgress,
        velocity: 0,
        energy: committedProgress,
      })
    }
  }, [canvasActive, cardRef, committedProgress, draggingRef, shellRef])

  return { fxRef, canvasActive }
}

function releasePointerCaptureIfHeld(event: ReactPointerEvent<HTMLDivElement>): void {
  if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
    event.currentTarget.releasePointerCapture(event.pointerId)
  }
}

function snapEffortVisual(options: {
  readonly fx: ReasoningEffortFxController | null
  readonly card: HTMLDivElement | null
  readonly shell: HTMLDivElement | null
  readonly progress: number
}): void {
  options.fx?.setTarget(options.progress, false)
  if (options.fx === null || readReducedMotion()) {
    applyCardEnergyVars({
      card: options.card,
      shell: options.shell,
      visualProgress: options.progress,
      velocity: 0,
      energy: options.progress,
    })
  }
}

function computePointerProgress(
  shell: HTMLDivElement | null,
  clientX: number,
  fallback: number,
): number {
  const rect = shell?.getBoundingClientRect()
  if (rect === undefined || rect.width <= 0) return fallback
  const pad = THUMB_SIZE / 2 + TRACK_INSET
  return clampUnit((clientX - rect.left - pad) / Math.max(1, rect.width - pad * 2))
}

interface EffortDragOptions {
  readonly shellRef: RefObject<HTMLDivElement | null>
  readonly cardRef: RefObject<HTMLDivElement | null>
  readonly fxRef: RefObject<ReasoningEffortFxController | null>
  readonly lastTierIndexRef: RefObject<number>
  readonly maxIndex: number
  readonly activeProgress: number
  readonly committedIndex: number
  readonly sliderDisabled: boolean
  readonly onCommit: (index: number) => void
  readonly onPulse: () => void
}

function useEffortPointerDrag(options: EffortDragOptions) {
  const {
    shellRef,
    cardRef,
    fxRef,
    lastTierIndexRef,
    maxIndex,
    activeProgress,
    committedIndex,
    sliderDisabled,
    onCommit,
    onPulse,
  } = options
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const draggingRef = useRef(false)
  const dragIndexRef = useRef<number | null>(null)

  const resetDrag = useCallback(() => {
    setPreviewIndex(null)
    setDragging(false)
    draggingRef.current = false
    dragIndexRef.current = null
  }, [])

  const updatePointerDrag = (clientX: number): void => {
    const rawProgress = computePointerProgress(shellRef.current, clientX, activeProgress)
    const nextIndex = maxIndex === 0 ? 0 : Math.round(rawProgress * maxIndex)
    fxRef.current?.setTarget(rawProgress, true)
    applyCardEnergyVars({
      card: cardRef.current,
      shell: shellRef.current,
      visualProgress: rawProgress,
      velocity: 0,
      energy: rawProgress,
    })
    if (nextIndex !== lastTierIndexRef.current) {
      const ascending = nextIndex > lastTierIndexRef.current
      lastTierIndexRef.current = nextIndex
      fxRef.current?.triggerTierBurst(
        rawProgress,
        maxIndex > 0 && nextIndex === maxIndex,
        ascending,
      )
      onPulse()
    }
    dragIndexRef.current = nextIndex
    setPreviewIndex(nextIndex)
  }

  const cancelDrag = useCallback(() => {
    if (!draggingRef.current) return
    resetDrag()
    lastTierIndexRef.current = committedIndex
    snapEffortVisual({
      fx: fxRef.current,
      card: cardRef.current,
      shell: shellRef.current,
      progress: activeProgress,
    })
  }, [activeProgress, cardRef, committedIndex, fxRef, lastTierIndexRef, resetDrag, shellRef])

  const finalizeDrag = useCallback(() => {
    if (!draggingRef.current) return
    if (sliderDisabled) {
      cancelDrag()
      return
    }
    const finalIndex = dragIndexRef.current ?? committedIndex
    resetDrag()
    snapEffortVisual({
      fx: fxRef.current,
      card: cardRef.current,
      shell: shellRef.current,
      progress: maxIndex === 0 ? 1 : finalIndex / maxIndex,
    })
    if (finalIndex === committedIndex) {
      lastTierIndexRef.current = committedIndex
      return
    }
    onCommit(finalIndex)
  }, [
    cancelDrag,
    cardRef,
    committedIndex,
    fxRef,
    lastTierIndexRef,
    maxIndex,
    onCommit,
    resetDrag,
    shellRef,
    sliderDisabled,
  ])

  useEffect(() => {
    if (sliderDisabled) cancelDrag()
  }, [cancelDrag, sliderDisabled])

  useEffect(() => {
    window.addEventListener('pointerup', finalizeDrag)
    window.addEventListener('pointercancel', cancelDrag)
    return () => {
      window.removeEventListener('pointerup', finalizeDrag)
      window.removeEventListener('pointercancel', cancelDrag)
    }
  }, [cancelDrag, finalizeDrag])

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (sliderDisabled || event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    draggingRef.current = true
    setDragging(true)
    updatePointerDrag(event.clientX)
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (draggingRef.current) updatePointerDrag(event.clientX)
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    releasePointerCaptureIfHeld(event)
    finalizeDrag()
  }

  const onPointerCancel = (event: ReactPointerEvent<HTMLDivElement>): void => {
    releasePointerCaptureIfHeld(event)
    cancelDrag()
  }

  const onRangeChange = (rawValue: string): void => {
    const nextIndex = Number.parseInt(rawValue, 10)
    if (!Number.isInteger(nextIndex) || nextIndex < 0 || nextIndex > maxIndex) return
    const nextProgress = maxIndex === 0 ? 1 : nextIndex / maxIndex
    const ascending = nextIndex > lastTierIndexRef.current
    lastTierIndexRef.current = nextIndex
    fxRef.current?.setTarget(nextProgress, draggingRef.current)
    fxRef.current?.triggerTierBurst(nextProgress, maxIndex > 0 && nextIndex === maxIndex, ascending)
    onPulse()
    if (draggingRef.current) {
      dragIndexRef.current = nextIndex
      setPreviewIndex(nextIndex)
      return
    }
    onCommit(nextIndex)
  }

  return {
    previewIndex,
    dragging,
    resetDrag,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onRangeChange,
  }
}

function EffortTrackDecor({
  canvasRef,
  choices,
  activeIndex,
}: {
  readonly canvasRef: RefObject<HTMLCanvasElement | null>
  readonly choices: readonly ReasoningEffortChoice[]
  readonly activeIndex: number
}) {
  return (
    <>
      <div className={styles.trackBackdrop} aria-hidden="true" />
      <div className={styles.fallbackFill} aria-hidden="true" />
      <canvas
        ref={canvasRef}
        className={styles.fxCanvas}
        data-effort-fx="true"
        aria-hidden="true"
      />
      {choices.length > 1 && (
        <div className={styles.stops} aria-hidden="true">
          {choices.map((choice, index) => (
            <span
              className={styles.stopDot}
              data-passed={index <= activeIndex || undefined}
              key={choice.id ?? `stop-${String(index)}`}
            />
          ))}
        </div>
      )}
      <div className={styles.thumbRail} aria-hidden="true">
        <span className={styles.thumb} />
      </div>
    </>
  )
}

/** 渲染类 Codex/Antigravity 风格的内嵌「推理等级」星海粒子滑块，支持无级拖拽、松手磁吸与键盘微调。 */
export function ReasoningEffortSlider({
  choices,
  selectedId,
  disabled = false,
  label = '推理等级',
  onChange,
}: ReasoningEffortSliderProps) {
  const inputId = useId()
  const committedIndex = resolveEffortChoiceIndex(choices, selectedId)
  const [tierPulse, setTierPulse] = useState(0)

  const cardRef = useRef<HTMLDivElement>(null)
  const shellRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const lastTierIndexRef = useRef(committedIndex)

  const maxIndex = Math.max(0, choices.length - 1)
  const committedProgress = maxIndex === 0 ? 1 : Math.max(0, committedIndex) / maxIndex
  const sliderDisabled = disabled || choices.length <= 1

  const commitIndex = useCallback(
    (nextIndex: number): void => {
      const target = choices[nextIndex]
      if (target === undefined || nextIndex === committedIndex) return
      onChange(target)
    },
    [choices, committedIndex, onChange],
  )
  const triggerPulse = useCallback(() => {
    setTierPulse(count => count + 1)
  }, [])

  const draggingStateRef = useRef(false)
  const { fxRef, canvasActive } = useEffortFx({
    canvasRef,
    shellRef,
    cardRef,
    committedProgress,
    draggingRef: draggingStateRef,
    hasChoices: choices.length > 0 && committedIndex >= 0,
  })
  const drag = useEffortPointerDrag({
    shellRef,
    cardRef,
    fxRef,
    lastTierIndexRef,
    maxIndex,
    activeProgress: committedProgress,
    committedIndex,
    sliderDisabled,
    onCommit: commitIndex,
    onPulse: triggerPulse,
  })
  draggingStateRef.current = drag.dragging

  const choicesKey = choices.map(choice => choice.id ?? '').join('\0')
  useEffect(() => {
    drag.resetDrag()
    lastTierIndexRef.current = committedIndex
  }, [choicesKey, selectedId, committedIndex, drag.resetDrag])

  if (choices.length === 0 || committedIndex < 0) return null

  const activeIndex =
    drag.previewIndex !== null && drag.previewIndex >= 0 && drag.previewIndex < choices.length
      ? drag.previewIndex
      : committedIndex
  const isMaxEffort = choices.length > 1 && activeIndex === maxIndex
  const currentChoice = choices[activeIndex] ?? choices[0]!

  return (
    <div
      ref={cardRef}
      className={styles.card}
      data-reasoning-slider="true"
      data-max-effort={isMaxEffort || undefined}
      data-dragging={drag.dragging || undefined}
    >
      <div className={styles.header}>
        <label className={styles.title} htmlFor={inputId}>
          {label}
        </label>
        <span
          key={tierPulse}
          className={styles.value}
          data-reasoning-slider-value="true"
          data-tier-pulse={tierPulse > 0 ? 'true' : undefined}
        >
          {currentChoice.label}
        </span>
      </div>
      <div
        ref={shellRef}
        className={styles.sliderShell}
        style={SHELL_BLEED_STYLE}
        data-disabled={sliderDisabled || undefined}
        data-dragging={drag.dragging || undefined}
        data-canvas-active={canvasActive || undefined}
        onPointerDown={drag.onPointerDown}
        onPointerMove={drag.onPointerMove}
        onPointerUp={drag.onPointerUp}
        onPointerCancel={drag.onPointerCancel}
      >
        <EffortTrackDecor canvasRef={canvasRef} choices={choices} activeIndex={activeIndex} />
        <input
          id={inputId}
          type="range"
          className={styles.input}
          min={0}
          max={maxIndex}
          step={1}
          value={activeIndex}
          disabled={sliderDisabled}
          aria-label={label}
          aria-valuetext={currentChoice.label}
          title={currentChoice.description ?? `${label}：${currentChoice.label}`}
          onKeyDown={event => {
            if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
              event.stopPropagation()
            }
          }}
          onChange={event => {
            drag.onRangeChange(event.target.value)
          }}
        />
      </div>
      {currentChoice.description && (
        <p className={styles.description}>{currentChoice.description}</p>
      )}
    </div>
  )
}
