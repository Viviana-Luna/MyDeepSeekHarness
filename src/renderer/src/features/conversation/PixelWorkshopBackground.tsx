/**
 * 空会话像素工坊动态背景画布：在 renderer 以整数像素对齐渲染稀疏多帧像素网格，
 * 离屏缓存静态网格线与渐隐蒙版，窗口失焦、隐藏或系统开启减少动效时自动停止定时重绘，
 * 仅在悬停过渡或点击涟漪期间使用满帧 `requestAnimationFrame`，显著降低待机合成开销。
 */
import { useEffect, useRef } from 'react'
import styles from './EmptyConversation.module.css'
import {
  findHitCell,
  nextSpriteFlipDelayMs,
  rebuildSoftMaskCache,
  rebuildStaticGridCache,
  renderWorkshopFrame,
  type WorkshopRenderState,
} from './pixel-workshop-renderer.ts'
import { buildPixelWorkshopGrid, resolveWorkshopPalette } from './pixel-workshop-sprites.ts'

const INTERACTIVE_SELECTOR = 'button, a, input, textarea, select, [role="button"], [role="menu"]'

function readCurrentTheme(): {
  readonly accent: string
  readonly isDark: boolean
  readonly showGrid: boolean
  readonly suppressed: boolean
} {
  const root = document.documentElement
  const computed = getComputedStyle(root)
  const accent = computed.getPropertyValue('--accent').trim() || '#5e7cff'
  const explicit = root.dataset.colorScheme ?? root.dataset.theme
  const suppressed = root.dataset.customCanvas === 'true'
  const showGrid = root.dataset.canvasPreset === 'clean' && !suppressed
  if (explicit === 'light') return { accent, isDark: false, showGrid, suppressed }
  if (explicit === 'dark') return { accent, isDark: true, showGrid, suppressed }
  const prefersDark =
    typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)').matches : true
  return { accent, isDark: prefersDark, showGrid, suppressed }
}

function observeThemeChanges(onChange: () => void): () => void {
  const darkQuery =
    typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null
  const mutationObserver = new MutationObserver(onChange)
  mutationObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [
      'style',
      'class',
      'data-theme',
      'data-color-scheme',
      'data-canvas-preset',
      'data-custom-canvas',
    ],
  })
  darkQuery?.addEventListener('change', onChange)
  return () => {
    mutationObserver.disconnect()
    darkQuery?.removeEventListener('change', onChange)
  }
}

interface WorkshopLoopController {
  readonly stopLoop: () => void
  readonly drawStatic: () => void
  readonly wakeInteractiveLoop: () => void
  readonly refreshLoop: () => void
  readonly setVisible: (nextVisible: boolean) => void
  readonly isVisible: () => boolean
}

function createWorkshopLoopController(
  ctx: CanvasRenderingContext2D,
  state: WorkshopRenderState,
  reducedQuery: MediaQueryList | null,
): WorkshopLoopController {
  let rafId = 0
  let idleTimerId = 0
  let visible = true

  const isReduced = () => reducedQuery?.matches === true
  const canAnimate = () => visible && !document.hidden && state.windowFocused && !isReduced()

  const stopLoop = () => {
    if (rafId !== 0) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    if (idleTimerId !== 0) {
      window.clearTimeout(idleTimerId)
      idleTimerId = 0
    }
    state.lastFrameTime = 0
  }

  const drawStatic = () => {
    renderWorkshopFrame(ctx, state, performance.now(), true)
  }

  const scheduleNextFrame = (now: number, needsSmoothAnimation: boolean) => {
    if (!canAnimate()) return
    if (needsSmoothAnimation) {
      if (idleTimerId !== 0) {
        window.clearTimeout(idleTimerId)
        idleTimerId = 0
      }
      if (rafId === 0) rafId = requestAnimationFrame(tick)
      return
    }
    state.lastFrameTime = 0
    if (idleTimerId === 0 && rafId === 0) {
      idleTimerId = window.setTimeout(onIdleTimer, nextSpriteFlipDelayMs(state.layout, now))
    }
  }

  const tick = (now: number) => {
    rafId = 0
    if (!canAnimate()) return
    scheduleNextFrame(now, renderWorkshopFrame(ctx, state, now, false))
  }

  const onIdleTimer = () => {
    idleTimerId = 0
    if (!canAnimate()) return
    const now = performance.now()
    scheduleNextFrame(now, renderWorkshopFrame(ctx, state, now, false))
  }

  const wakeInteractiveLoop = () => {
    if (!canAnimate()) return
    if (idleTimerId !== 0) {
      window.clearTimeout(idleTimerId)
      idleTimerId = 0
    }
    if (rafId === 0) rafId = requestAnimationFrame(tick)
  }

  const refreshLoop = () => {
    stopLoop()
    if (!visible || document.hidden) return
    if (isReduced() || !state.windowFocused) {
      drawStatic()
      return
    }
    const now = performance.now()
    scheduleNextFrame(now, renderWorkshopFrame(ctx, state, now, false))
  }

  return {
    stopLoop,
    drawStatic,
    wakeInteractiveLoop,
    refreshLoop,
    setVisible: nextVisible => {
      visible = nextVisible
    },
    isVisible: () => visible,
  }
}

function createInitialWorkshopState(
  host: HTMLElement,
  palette: WorkshopRenderState['palette'],
  showGrid: boolean,
): WorkshopRenderState {
  return {
    layout: buildPixelWorkshopGrid(host.clientWidth, host.clientHeight),
    palette,
    hoveredKey: null,
    hoveredSlot: null,
    glowByKey: new Map(),
    ripples: [],
    dpr: Math.min(2, window.devicePixelRatio || 1),
    lastFrameTime: 0,
    gridCache: null,
    maskCache: null,
    windowFocused: typeof document.hasFocus === 'function' ? document.hasFocus() : true,
    showGrid,
  }
}

function attachWorkshopPointerHandlers(options: {
  readonly host: HTMLElement
  readonly state: WorkshopRenderState
  readonly loop: WorkshopLoopController
  readonly isSuppressed: () => boolean
  readonly isReduced: () => boolean
}): () => void {
  const { host, state, loop, isSuppressed, isReduced } = options
  const onPointerMove = (event: PointerEvent) => {
    if (isSuppressed()) return
    const rect = host.getBoundingClientRect()
    const hit = findHitCell(state.layout, event.clientX - rect.left, event.clientY - rect.top)
    const nextKey = hit.cell?.key ?? null
    const nextSlot = hit.slot
    const changed =
      nextKey !== state.hoveredKey ||
      nextSlot?.col !== state.hoveredSlot?.col ||
      nextSlot?.row !== state.hoveredSlot?.row
    if (!changed) return
    state.hoveredKey = nextKey
    state.hoveredSlot = nextSlot
    if (isReduced()) loop.drawStatic()
    else loop.wakeInteractiveLoop()
  }

  const onPointerLeave = () => {
    const hadHover = state.hoveredKey !== null || state.hoveredSlot !== null
    if (!hadHover) return
    state.hoveredKey = null
    state.hoveredSlot = null
    if (isReduced()) loop.drawStatic()
    else loop.wakeInteractiveLoop()
  }

  const onPointerDown = (event: PointerEvent) => {
    if (isSuppressed() || event.button !== 0 || isReduced()) return
    if (event.target instanceof Element && event.target.closest(INTERACTIVE_SELECTOR) !== null) {
      return
    }
    const rect = host.getBoundingClientRect()
    state.ripples.push({
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      startTime: performance.now(),
    })
    if (state.ripples.length > 4) state.ripples.shift()
    loop.wakeInteractiveLoop()
  }

  host.addEventListener('pointermove', onPointerMove)
  host.addEventListener('pointerleave', onPointerLeave)
  host.addEventListener('pointerdown', onPointerDown)
  return () => {
    host.removeEventListener('pointermove', onPointerMove)
    host.removeEventListener('pointerleave', onPointerLeave)
    host.removeEventListener('pointerdown', onPointerDown)
  }
}

function mountWorkshopCanvasHost(canvas: HTMLCanvasElement, host: HTMLElement): () => void {
  const initialTheme = readCurrentTheme()
  const initialPalette = resolveWorkshopPalette(initialTheme.accent, initialTheme.isDark)
  canvas.dataset.accent = initialPalette.accent

  const ctx = canvas.getContext('2d')
  if (ctx === null) {
    return observeThemeChanges(() => {
      const theme = readCurrentTheme()
      canvas.dataset.accent = resolveWorkshopPalette(theme.accent, theme.isDark).accent
    })
  }

  const reducedQuery =
    typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null
  const isReduced = () => reducedQuery?.matches === true
  let suppressed = initialTheme.suppressed
  let lastThemeSignature = `${initialTheme.accent}|${String(initialTheme.isDark)}|${String(initialTheme.showGrid)}|${String(initialTheme.suppressed)}`
  const state = createInitialWorkshopState(host, initialPalette, initialTheme.showGrid)
  const loop = createWorkshopLoopController(ctx, state, reducedQuery)

  const clearCanvas = () => {
    ctx.clearRect(0, 0, canvas.width, canvas.height)
  }

  let lastWidth = 0
  let lastHeight = 0
  let lastDpr = 0
  let resizeTimer = 0
  const syncCanvasSize = (): boolean => {
    if (suppressed) return false
    const width = host.clientWidth
    const height = host.clientHeight
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    if (width <= 0 || height <= 0) return false
    if (width === lastWidth && height === lastHeight && dpr === lastDpr) return false
    lastWidth = width
    lastHeight = height
    lastDpr = dpr
    state.dpr = dpr
    canvas.width = Math.max(1, Math.round(width * state.dpr))
    canvas.height = Math.max(1, Math.round(height * state.dpr))
    state.layout = buildPixelWorkshopGrid(width, height)
    state.glowByKey.clear()
    state.gridCache = rebuildStaticGridCache(state)
    state.maskCache = rebuildSoftMaskCache(state)
    return true
  }

  const refreshTheme = () => {
    const theme = readCurrentTheme()
    const signature = `${theme.accent}|${String(theme.isDark)}|${String(theme.showGrid)}|${String(theme.suppressed)}`
    if (signature === lastThemeSignature) return
    lastThemeSignature = signature
    suppressed = theme.suppressed
    state.palette = resolveWorkshopPalette(theme.accent, theme.isDark)
    state.showGrid = theme.showGrid
    canvas.dataset.accent = state.palette.accent
    if (suppressed) {
      loop.stopLoop()
      clearCanvas()
      return
    }
    syncCanvasSize()
    state.gridCache = rebuildStaticGridCache(state)
    if (isReduced()) loop.drawStatic()
    else if (loop.isVisible() && !document.hidden) loop.refreshLoop()
  }

  const onWindowFocus = () => {
    state.windowFocused = true
    if (!suppressed) loop.refreshLoop()
  }

  const onWindowBlur = () => {
    state.windowFocused = false
    loop.stopLoop()
  }

  const onVisibilityOrMotionChange = () => {
    if (suppressed) {
      loop.stopLoop()
      return
    }
    loop.refreshLoop()
  }

  const resizeObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          // 合并侧栏展开/收起与窗口拖拽期间的连续尺寸事件，避免每帧重建整屏画布与离屏网格缓存。
          if (resizeTimer !== 0) window.clearTimeout(resizeTimer)
          resizeTimer = window.setTimeout(() => {
            resizeTimer = 0
            if (suppressed || !syncCanvasSize()) return
            if (isReduced()) loop.drawStatic()
            else loop.refreshLoop()
          }, 90)
        })
      : null
  resizeObserver?.observe(host)

  const intersectionObserver =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(entries => {
          loop.setVisible(entries.some(entry => entry.isIntersecting))
          if (!suppressed) loop.refreshLoop()
        })
      : null
  intersectionObserver?.observe(canvas)

  const stopThemeObserver = observeThemeChanges(refreshTheme)
  const detachPointerHandlers = attachWorkshopPointerHandlers({
    host,
    state,
    loop,
    isSuppressed: () => suppressed,
    isReduced,
  })
  window.addEventListener('focus', onWindowFocus)
  window.addEventListener('blur', onWindowBlur)
  document.addEventListener('visibilitychange', onVisibilityOrMotionChange)
  reducedQuery?.addEventListener('change', onVisibilityOrMotionChange)

  if (suppressed) {
    clearCanvas()
  } else {
    syncCanvasSize()
    loop.refreshLoop()
  }

  return () => {
    if (resizeTimer !== 0) window.clearTimeout(resizeTimer)
    loop.stopLoop()
    resizeObserver?.disconnect()
    intersectionObserver?.disconnect()
    stopThemeObserver()
    detachPointerHandlers()
    window.removeEventListener('focus', onWindowFocus)
    window.removeEventListener('blur', onWindowBlur)
    document.removeEventListener('visibilitychange', onVisibilityOrMotionChange)
    reducedQuery?.removeEventListener('change', onVisibilityOrMotionChange)
  }
}

/** 渲染铺满空会话容器底层的像素工坊微动背景画布。 */
export function PixelWorkshopBackground() {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    const host = canvas?.parentElement
    if (!canvas || !host) return
    return mountWorkshopCanvasHost(canvas, host)
  }, [])

  return (
    <canvas
      ref={canvasRef}
      className={styles.workshopCanvas}
      data-pixel-workshop="true"
      aria-hidden="true"
    />
  )
}
