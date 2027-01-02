/**
 * 顶部工作标签液态玻璃透镜渲染与弹簧引擎：管理 LiquidGlassEngine 实例、位移图节流/防抖重建、
 * 轨道标签宽度 CSS 变量同步、弹簧帧循环及 FLIP 动画中位几何校正。
 * 运行在 renderer；持有 LiquidGlassEngine、rAF 句柄与定时器，须由调用方在卸载时调用 `dispose()` 释放。
 */
import {
  createTabGlass,
  createTabGlassFilterToggle,
  measureInitialTabGlass,
  resolveTabGlassQuality,
  scaleTabGlass,
} from '../../../../shared/ui/tab-glass.ts'
import {
  computeTabLensPaint,
  readAncestorTranslateX,
  revealTabInStrip,
  stepTabLensMotion,
  TAB_MAP_RESIZE_DEBOUNCE_MS,
  TAB_MAP_THROTTLE_MS,
} from './tab-glass-physics.ts'
import type { TabCloseLockView } from './useTabCloseLock.ts'

/** 顶部标签透镜运行期所需的 DOM 容器节点集合。 */
export interface SessionTabGlassNodes {
  readonly strip: HTMLDivElement
  readonly root: HTMLDivElement
  readonly filtered: HTMLDivElement
  readonly defsHost: HTMLDivElement
  readonly lens: HTMLDivElement
}

/** 顶部标签透镜运行期句柄，供 React Hook 与指针拖拽控制器协同调用。 */
export interface SessionTabGlassRuntime {
  syncTabWidthVariable(): void
  syncTarget(fromResize?: boolean): void
  paint(): void
  wake(): void
  setPointerActive(active: boolean): void
  setPressureTarget(nextPressure: number): void
  setDragLensX(nextX: number): void
  markNextSyncSkipMotion(): void
  resetVelocity(): void
  dispose(): void
}

interface InternalLensState {
  x: number
  targetX: number
  velocity: number
  currentWidth: number
  targetWidth: number
  widthVelocity: number
  contentWidth: number
  pressure: number
  pressureTarget: number
  bulge: number
  frameId: number
  previousTimestamp: number
  lastStrength: number
  lastAberration: number
  lastSpecular: number
  lastMapWidth: number
  lastMapQuality: number
  lastMapTimestamp: number
  mapTimer: number | null
  lastActiveId: string | null
  lastGroupKey: string | null
  pointerActive: boolean
  skipNextMotion: boolean
}

interface RuntimeContext {
  readonly nodes: SessionTabGlassNodes
  readonly reducedMedia: MediaQueryList
  readonly engine: ReturnType<typeof createTabGlass>
  readonly regions: readonly SVGElement[]
  readonly syncMaterialFilter: (enabled: boolean) => void
  readonly state: InternalLensState
  readonly getCloseLock: () => TabCloseLockView | undefined
  readonly onRefreshScrollState: () => void
}

const MIN_TAB_WIDTH_PX = 96
const OPTICAL_CHANGE_EPSILON = 1e-4

/** 根据轨道可用宽度与连续关闭锁状态更新 `--session-tab-width`。 */
export function syncSessionTabWidthVar(
  strip: HTMLElement,
  root: HTMLElement,
  closeLock: TabCloseLockView | undefined,
): void {
  const style = getComputedStyle(strip)
  const availableWidth =
    strip.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight)
  const tabCount = Math.max(1, root.querySelectorAll('.session-tab').length)
  const naturalWidth = Math.max(MIN_TAB_WIDTH_PX, availableWidth / tabCount)
  const lockedWidth = closeLock?.lockedWidth ?? null
  const resolvedWidth =
    lockedWidth !== null && lockedWidth > 0 ? Math.min(lockedWidth, naturalWidth) : naturalWidth
  root.style.setProperty('--session-tab-width', `${String(resolvedWidth)}px`)
}

function createInitialLensState(initial: {
  readonly hasTarget: boolean
  readonly width: number
  readonly quality: number
}): InternalLensState {
  return {
    x: 0,
    targetX: 0,
    velocity: 0,
    currentWidth: initial.width,
    targetWidth: initial.width,
    widthVelocity: 0,
    contentWidth: 1,
    pressure: 0,
    pressureTarget: 0,
    bulge: 0,
    frameId: 0,
    previousTimestamp: 0,
    lastStrength: -1,
    lastAberration: -1,
    lastSpecular: -1,
    lastMapWidth: initial.hasTarget ? initial.width : 0,
    lastMapQuality: initial.hasTarget ? initial.quality : 0,
    lastMapTimestamp: 0,
    mapTimer: null,
    lastActiveId: null,
    lastGroupKey: null,
    pointerActive: false,
    skipNextMotion: false,
  }
}

function cancelLensAnimation(state: InternalLensState): void {
  cancelAnimationFrame(state.frameId)
  state.frameId = 0
  state.previousTimestamp = 0
}

function clearMapTimer(state: InternalLensState): void {
  if (state.mapTimer !== null) {
    window.clearTimeout(state.mapTimer)
    state.mapTimer = null
  }
}

function paintCurrentLens(ctx: RuntimeContext): void {
  const { nodes, engine, regions, state, reducedMedia } = ctx
  const materialBounds = nodes.filtered.getBoundingClientRect()
  const rootBounds = nodes.root.getBoundingClientRect()
  state.contentWidth = Math.max(1, materialBounds.width)
  // 标签中心基于 root 坐标，滤镜定位基于外扩材质盒，两者差值用于将位置折算进材质坐标系。
  const materialOffset = materialBounds.left - rootBounds.left
  const framePaint = computeTabLensPaint({
    x: state.x,
    currentWidth: state.currentWidth,
    pressure: state.pressure,
    bulge: state.bulge,
    trackWidth: rootBounds.width,
    contentWidth: state.contentWidth,
    lastMapWidth: state.lastMapWidth,
    reducedMotion: reducedMedia.matches,
  })
  engine.setPosition((framePaint.paintedX - materialOffset) / state.contentWidth, 0.5)
  const opticalChanged =
    Math.abs(framePaint.strength - state.lastStrength) > OPTICAL_CHANGE_EPSILON ||
    Math.abs(framePaint.chromaticAberration - state.lastAberration) > OPTICAL_CHANGE_EPSILON ||
    Math.abs(framePaint.specular - state.lastSpecular) > OPTICAL_CHANGE_EPSILON
  if (opticalChanged) {
    state.lastStrength = framePaint.strength
    state.lastAberration = framePaint.chromaticAberration
    state.lastSpecular = framePaint.specular
    engine.setOptions({
      strength: framePaint.strength,
      chromaticAberration: framePaint.chromaticAberration,
      specular: framePaint.specular,
    })
  }
  scaleTabGlass(nodes.lens, regions, framePaint.scaleX, framePaint.scaleY)
}

function scheduleDisplacementMapResize(
  ctx: RuntimeContext,
  nextWidth: number,
  nextQuality: number,
  trailingOnly: boolean,
): void {
  const { nodes, engine, state } = ctx
  const unchanged =
    state.lastMapWidth !== 0 &&
    Math.abs(nextWidth - state.lastMapWidth) < 1 &&
    nextQuality === state.lastMapQuality
  if (unchanged) return

  const applyMap = () => {
    state.mapTimer = null
    state.lastMapTimestamp = performance.now()
    state.lastMapWidth = state.targetWidth
    const latestQuality = resolveTabGlassQuality(state.targetWidth)
    state.lastMapQuality = latestQuality
    engine.setOptions({ width: state.targetWidth, quality: latestQuality })
  }

  const now = performance.now()
  // 离散切换按 120ms 前后沿节流；连续改窗或侧栏伸缩时只做尾沿防抖，避免主线程频繁 PNG 编码。
  if (
    !trailingOnly &&
    (state.lastMapWidth === 0 || now - state.lastMapTimestamp >= TAB_MAP_THROTTLE_MS)
  ) {
    clearMapTimer(state)
    applyMap()
    return
  }
  clearMapTimer(state)
  const delay = trailingOnly ? TAB_MAP_RESIZE_DEBOUNCE_MS : TAB_MAP_THROTTLE_MS
  state.mapTimer = window.setTimeout(() => {
    state.mapTimer = null
    if (nodes.root.dataset.noActiveTab === 'true') return
    applyMap()
    paintCurrentLens(ctx)
  }, delay)
}

function stepAnimationFrame(ctx: RuntimeContext, timestamp: number): void {
  const { nodes, state, reducedMedia } = ctx
  // 闭式解析弹簧对较大步长同样无条件稳定；放宽到 50ms 避免无 GPU 或低帧率环境下动画被拉成慢动作。
  const dt =
    state.previousTimestamp === 0
      ? 1 / 60
      : Math.min((timestamp - state.previousTimestamp) / 1000, 0.05)
  state.previousTimestamp = timestamp
  const stepped = stepTabLensMotion({
    state: {
      x: state.x,
      velocity: state.velocity,
      currentWidth: state.currentWidth,
      widthVelocity: state.widthVelocity,
      pressure: state.pressure,
      bulge: state.bulge,
    },
    targetX: state.targetX,
    targetWidth: state.targetWidth,
    pressureTarget: state.pressureTarget,
    dt,
    pointerActive: state.pointerActive,
    reducedMotion: reducedMedia.matches,
  })
  state.x = stepped.state.x
  state.velocity = stepped.state.velocity
  state.currentWidth = stepped.state.currentWidth
  state.widthVelocity = stepped.state.widthVelocity
  state.pressure = stepped.state.pressure
  state.bulge = stepped.state.bulge

  if (stepped.moving) nodes.lens.dataset.moving = 'true'
  else delete nodes.lens.dataset.moving

  if (!stepped.settled) {
    state.frameId = requestAnimationFrame(nextTime => stepAnimationFrame(ctx, nextTime))
  } else {
    state.frameId = 0
    state.previousTimestamp = 0
    // 宽度弹簧落定后再按最终宽度重建位移图，避开动画期间主线程编码掉帧。
    if (Math.abs(state.targetWidth - state.lastMapWidth) >= 1) {
      scheduleDisplacementMapResize(
        ctx,
        state.targetWidth,
        resolveTabGlassQuality(state.targetWidth),
        false,
      )
    }
  }
  paintCurrentLens(ctx)
}

function wakeLensAnimation(ctx: RuntimeContext): void {
  const { nodes, state, reducedMedia } = ctx
  if (reducedMedia.matches) {
    cancelLensAnimation(state)
    state.x = state.targetX
    state.velocity = 0
    state.currentWidth = state.targetWidth
    state.widthVelocity = 0
    state.bulge = 0
    state.pressure = state.pressureTarget
    delete nodes.lens.dataset.moving
    paintCurrentLens(ctx)
    return
  }
  if (state.frameId === 0) {
    state.frameId = requestAnimationFrame(nextTime => stepAnimationFrame(ctx, nextTime))
  }
}

function clearNoActiveTabState(ctx: RuntimeContext): void {
  const { nodes, state, syncMaterialFilter } = ctx
  // DOM 中不存在选中标签时立即停用材质滤镜并隐藏透镜，防止轨道残留空白胶囊轮廓。
  nodes.root.dataset.noActiveTab = 'true'
  syncMaterialFilter(false)
  clearMapTimer(state)
  delete nodes.lens.dataset.moving
  delete nodes.lens.dataset.pressed
  cancelLensAnimation(state)
  state.velocity = 0
  state.widthVelocity = 0
  state.pressure = 0
  state.pressureTarget = 0
  state.bulge = 0
  state.lastActiveId = null
}

function reconcileTargetGeometry(
  ctx: RuntimeContext,
  options: {
    readonly snapped: boolean
    readonly fromResize: boolean
    readonly shapeResized: boolean
  },
): void {
  const { state, reducedMedia } = ctx
  const { snapped, fromResize, shapeResized } = options
  if (snapped) {
    state.x = state.targetX
    state.velocity = 0
    state.currentWidth = state.targetWidth
    state.widthVelocity = 0
    state.bulge = 0
    scheduleDisplacementMapResize(
      ctx,
      state.targetWidth,
      resolveTabGlassQuality(state.targetWidth),
      false,
    )
    return
  }
  if (fromResize) {
    state.currentWidth = state.targetWidth
    state.widthVelocity = 0
    if (state.frameId === 0) {
      state.x = state.targetX
      state.velocity = 0
    }
    scheduleDisplacementMapResize(
      ctx,
      state.targetWidth,
      resolveTabGlassQuality(state.targetWidth),
      true,
    )
    return
  }
  if (reducedMedia.matches) {
    state.currentWidth = state.targetWidth
    state.widthVelocity = 0
    scheduleDisplacementMapResize(
      ctx,
      state.targetWidth,
      resolveTabGlassQuality(state.targetWidth),
      false,
    )
    return
  }
  if (!shapeResized && state.lastMapWidth === 0) {
    scheduleDisplacementMapResize(
      ctx,
      state.targetWidth,
      resolveTabGlassQuality(state.targetWidth),
      false,
    )
  }
}

function syncActiveTabTarget(ctx: RuntimeContext, fromResize: boolean): void {
  const { nodes, state, reducedMedia, syncMaterialFilter, onRefreshScrollState } = ctx
  onRefreshScrollState()
  const active = nodes.root.querySelector<HTMLButtonElement>('.session-tab[aria-selected="true"]')
  nodes.lens.hidden = active === null
  if (active === null) {
    clearNoActiveTabState(ctx)
    return
  }
  delete nodes.root.dataset.noActiveTab

  const activeId = active.dataset.sessionTab ?? null
  const groupNode = nodes.root.querySelector<HTMLElement>('.session-tab-group')
  const groupKey = groupNode?.dataset.tabGroupId ?? groupNode?.getAttribute('aria-label') ?? null
  const groupChanged =
    state.lastGroupKey !== null && groupKey !== null && groupKey !== state.lastGroupKey
  state.lastGroupKey = groupKey

  // Windows 分数缩放下使用浮点几何并剥离 WAAPI FLIP 祖先平移，防止透镜锁死在补位中途。
  const activeShell = active.parentElement ?? active
  const activeTranslateX = readAncestorTranslateX(activeShell, nodes.root)
  const activeBounds = activeShell.getBoundingClientRect()
  const rootBounds = nodes.root.getBoundingClientRect()
  const nextWidth = activeBounds.width
  const nextContentWidth = nodes.filtered.getBoundingClientRect().width
  const shapeResized = Math.abs(state.targetWidth - nextWidth) > 0.05
  const resized = shapeResized || state.contentWidth !== nextContentWidth

  state.targetWidth = nextWidth
  state.contentWidth = Math.max(1, nextContentWidth)
  state.targetX = activeBounds.left - activeTranslateX + activeBounds.width / 2 - rootBounds.left

  const tabCount = nodes.root.querySelectorAll('.session-tab').length
  const snapped =
    state.lastActiveId === null ||
    groupChanged ||
    state.skipNextMotion ||
    (shapeResized && tabCount === 1)

  reconcileTargetGeometry(ctx, { snapped, fromResize, shapeResized })
  state.skipNextMotion = false
  if (activeId !== state.lastActiveId || resized) {
    revealTabInStrip(nodes.strip, activeShell, activeTranslateX)
  }
  state.lastActiveId = activeId

  if ((snapped || (fromResize && state.frameId === 0)) && !reducedMedia.matches) {
    cancelLensAnimation(state)
    delete nodes.lens.dataset.moving
    paintCurrentLens(ctx)
    if (Math.abs(state.pressureTarget - state.pressure) > 0.002) wakeLensAnimation(ctx)
  } else {
    wakeLensAnimation(ctx)
  }
  syncMaterialFilter(true)
  onRefreshScrollState()
}

function disposeRuntime(ctx: RuntimeContext): void {
  const { nodes, engine, state } = ctx
  clearMapTimer(state)
  cancelLensAnimation(state)
  engine.onMap = null
  engine.destroy()
  delete nodes.root.dataset.noActiveTab
  nodes.lens.style.transform = ''
  delete nodes.lens.dataset.moving
  delete nodes.lens.dataset.pressed
}

/** 创建顶部标签页液态玻璃渲染与物理弹簧运行期实例。 */
export function createSessionTabGlassRuntime(options: {
  readonly nodes: SessionTabGlassNodes
  readonly reducedMedia: MediaQueryList
  readonly getCloseLock: () => TabCloseLockView | undefined
  readonly onRefreshScrollState: () => void
}): SessionTabGlassRuntime {
  const { nodes, reducedMedia, getCloseLock, onRefreshScrollState } = options
  syncSessionTabWidthVar(nodes.strip, nodes.root, getCloseLock())
  const initial = measureInitialTabGlass(
    nodes.root,
    '.session-tab[aria-selected="true"]',
    150,
    true,
  )
  const engine = createTabGlass(
    {
      container: nodes.root,
      filtered: nodes.filtered,
      defsHost: nodes.defsHost,
      shadow: nodes.lens,
    },
    initial.width,
    26,
    initial.quality,
  )
  const ctx: RuntimeContext = {
    nodes,
    reducedMedia,
    engine,
    regions: [...nodes.defsHost.querySelectorAll<SVGElement>('[data-lens]')],
    syncMaterialFilter: createTabGlassFilterToggle(nodes.filtered, nodes.defsHost),
    state: createInitialLensState(initial),
    getCloseLock,
    onRefreshScrollState,
  }
  engine.onMap = () => {
    if (!nodes.lens.hidden) paintCurrentLens(ctx)
  }

  return {
    syncTabWidthVariable: () => syncSessionTabWidthVar(nodes.strip, nodes.root, getCloseLock()),
    syncTarget: (fromResize = false) => syncActiveTabTarget(ctx, fromResize),
    paint: () => paintCurrentLens(ctx),
    wake: () => wakeLensAnimation(ctx),
    setPointerActive: active => {
      ctx.state.pointerActive = active
    },
    setPressureTarget: nextPressure => {
      ctx.state.pressureTarget = nextPressure
    },
    setDragLensX: nextX => {
      ctx.state.x = nextX
    },
    markNextSyncSkipMotion: () => {
      ctx.state.skipNextMotion = true
    },
    resetVelocity: () => {
      ctx.state.velocity = 0
    },
    dispose: () => disposeRuntime(ctx),
  }
}
