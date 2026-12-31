/**
 * 锚点弹层液态形变控制器：协调展开与收回状态机、Web Animation 透明度曲线与逐帧 rAF 调度，
 * 并通过 `popupMorphDom` 与 `popupMorphBackdrop` 同步 SVG 液桥、遮罩及兄弟毛玻璃背景层。
 * 运行在 renderer；持有 requestAnimationFrame、Web Animation 与兄弟 backdrop 节点，在收尾或卸载时统一释放。
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

import { prefersReducedMotion } from './elasticPressSession.ts'
import { disposeMorphBackdrop, resolveMaskElements } from './popupMorphBackdrop.ts'
import {
  clearActiveMorphVisuals,
  measureMorphGeometry,
  paintMorphFrame,
  parseCssDurationMs,
  refreshGeometryIfMoved,
  stripDisabledMorphVisuals,
  type MorphGeometry,
  type MorphNodes,
} from './popupMorphDom.ts'
import {
  computeClosingMorphFrame,
  computeOpeningMorphFrame,
  POPUP_DISMISS_DURATION_S,
  POPUP_OPEN_DURATION_S,
  type PopupMorphFrame,
  type PopupMorphSnapshot,
} from './popupMorphMath.ts'

/** 启用弹层液态形变控制器所需的节点引用与生命周期回调。 */
export interface UsePopupMorphOptions {
  /** 是否开启液态形变；设为 `false` 时清理所有形变内联样式并交回普通 CSS 过渡。 */
  readonly enabled: boolean
  /** 弹层逻辑展开状态。 */
  readonly open: boolean
  /** 弹层是否已完成锚点定位并进入可见态。 */
  readonly ready: boolean
  /** 触发弹层的锚点按钮引用。 */
  readonly anchorRef: RefObject<HTMLElement | null>
  /** 弹层主容器引用。 */
  readonly menuRef: RefObject<HTMLElement | null>
  /** 承载液桥描边与遮罩的独立 SVG 表面引用。 */
  readonly surfaceRef: RefObject<SVGSVGElement | null>
  /** 绘制主托盘与液滴融合轮廓的 SVG `<path>` 引用。 */
  readonly pathRef: RefObject<SVGPathElement | null>
  /** 触发按钮抠空遮罩的唯一标识；未提供时由 `popupMorphBackdrop` 懒创建。 */
  readonly maskId?: string | undefined
  /** SVG `<mask>` 元素引用。 */
  readonly maskRef?: RefObject<SVGMaskElement | null> | undefined
  /** `<mask>` 白色底板 `<rect>` 引用。 */
  readonly maskBackdropRef?: RefObject<SVGRectElement | null> | undefined
  /** `<mask>` 黑色触发按钮抠空 `<rect>` 引用。 */
  readonly maskCutoutRef?: RefObject<SVGRectElement | null> | undefined
  /** 收回动画彻底完成后通知宿主卸载弹层的回调。 */
  readonly onDismissComplete: () => void
}

type MorphPhase = 'idle' | 'opening' | 'open' | 'closing'

const OPEN_FADE_DURATION_MS = 190
const MAX_FRAME_DELTA_S = 1 / 24
const FIRST_FRAME_STEP_S = 1 / 60
const INITIAL_OPEN_ELAPSED_S = 0.016

function launchOpacityAnimation(
  menu: HTMLElement,
  keyframes: Keyframe[],
  timing: KeyframeAnimationOptions,
): Animation | null {
  if (typeof menu.animate !== 'function') return null
  return menu.animate(keyframes, timing)
}

function computeFrameDelta(previous: number | null, now: number): number {
  if (previous === null) return FIRST_FRAME_STEP_S
  return Math.min(MAX_FRAME_DELTA_S, Math.max(0, (now - previous) / 1000))
}

class PopupMorphController {
  private rafId: number | null = null
  private opacityAnimation: Animation | null = null
  private phase: MorphPhase = 'idle'
  private snapshot: PopupMorphSnapshot | null = null
  private cachedGeometry: MorphGeometry | null = null

  stopMotion(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.opacityAnimation?.cancel()
    this.opacityAnimation = null
  }

  reconcile(
    options: UsePopupMorphOptions,
    onDismissRef: RefObject<() => void>,
  ): (() => void) | undefined {
    const menu = options.menuRef.current
    const surface = options.surfaceRef.current
    const path = options.pathRef.current
    if (!options.enabled) {
      this.disable(menu, surface, path)
      return undefined
    }
    if (menu === null || surface === null || path === null) return undefined

    const anchor = options.anchorRef.current
    const nodes: MorphNodes = {
      anchor,
      menu,
      surface,
      path,
      mask: resolveMaskElements(surface, options),
    }
    const geometry =
      anchor !== null && anchor.isConnected
        ? measureMorphGeometry(anchor, menu, this.cachedGeometry)
        : null

    if (options.open) return this.handleOpenTransition(options.ready, nodes, geometry)
    return this.handleCloseTransition(nodes, geometry, onDismissRef)
  }

  disposeSurface(surface: SVGSVGElement | null): void {
    this.stopMotion()
    disposeMorphBackdrop(surface)
  }

  private disable(
    menu: HTMLElement | null,
    surface: SVGSVGElement | null,
    path: SVGPathElement | null,
  ): void {
    this.stopMotion()
    this.phase = 'idle'
    this.snapshot = null
    this.cachedGeometry = null
    stripDisabledMorphVisuals(menu, surface, path)
  }

  private handleOpenTransition(
    ready: boolean,
    nodes: MorphNodes,
    geometry: MorphGeometry | null,
  ): (() => void) | undefined {
    if (!ready) return undefined
    if (prefersReducedMotion() || geometry === null) {
      this.stopMotion()
      this.phase = 'open'
      this.snapshot = null
      clearActiveMorphVisuals(nodes, true)
      return undefined
    }
    this.startOpenAnimation(nodes, geometry)
    return () => this.stopMotion()
  }

  private handleCloseTransition(
    nodes: MorphNodes,
    geometry: MorphGeometry | null,
    onDismissRef: RefObject<() => void>,
  ): (() => void) | undefined {
    if (prefersReducedMotion() || geometry === null || this.phase === 'idle') {
      this.stopMotion()
      this.phase = 'idle'
      this.snapshot = null
      clearActiveMorphVisuals(nodes, true)
      onDismissRef.current()
      return undefined
    }
    this.startCloseAnimation(nodes, geometry, () => onDismissRef.current())
    return () => this.stopMotion()
  }

  private startOpenAnimation(nodes: MorphNodes, initialGeometry: MorphGeometry): void {
    this.stopMotion()
    let activeGeometry = initialGeometry
    this.cachedGeometry = activeGeometry
    this.phase = 'opening'
    this.opacityAnimation = launchOpacityAnimation(
      nodes.menu,
      [{ opacity: 0.05 }, { opacity: 1 }],
      {
        duration: OPEN_FADE_DURATION_MS,
        easing: 'ease-out',
        fill: 'none',
      },
    )

    // 布局期直接渲染初始推进帧，后续 rAF 从同一时刻继续避免前两帧停滞。
    let elapsed = INITIAL_OPEN_ELAPSED_S
    let previousTick: number | null = null
    const renderAt = (timeSeconds: number): PopupMorphFrame => {
      const frame = computeOpeningMorphFrame({
        timeSeconds,
        anchor: activeGeometry.anchor,
        card: activeGeometry.card,
        cardRadius: activeGeometry.cardRadius,
      })
      paintMorphFrame({ nodes, frame, geometry: activeGeometry, withBlur: true })
      return frame
    }

    const onFrame = (now: number) => {
      this.rafId = null
      if (!nodes.menu.isConnected) return
      elapsed += computeFrameDelta(previousTick, now)
      previousTick = now
      activeGeometry = refreshGeometryIfMoved(nodes.anchor, nodes.menu, activeGeometry)
      this.cachedGeometry = activeGeometry

      const frame = renderAt(Math.min(elapsed, POPUP_OPEN_DURATION_S))
      this.snapshot = {
        platter: frame.platter,
        platterRadius: frame.platterRadius,
        droplet: frame.droplet,
        progress: frame.progress,
      }
      if (elapsed < POPUP_OPEN_DURATION_S) {
        this.rafId = window.requestAnimationFrame(onFrame)
      } else {
        this.phase = 'open'
        this.snapshot = null
        clearActiveMorphVisuals(nodes, true)
      }
    }

    renderAt(INITIAL_OPEN_ELAPSED_S)
    this.rafId = window.requestAnimationFrame(onFrame)
  }

  private startCloseAnimation(
    nodes: MorphNodes,
    geometry: MorphGeometry,
    onComplete: () => void,
  ): void {
    this.stopMotion()
    const overrideMs = parseCssDurationMs(nodes.menu.style.getPropertyValue('--menu-exit'))
    const totalDurationS = overrideMs !== null ? overrideMs / 1000 : POPUP_DISMISS_DURATION_S
    const originSnapshot = this.snapshot
    this.phase = 'closing'
    this.opacityAnimation = launchOpacityAnimation(
      nodes.menu,
      [
        { opacity: 1, offset: 0 },
        { opacity: 0.85, offset: 0.28 },
        { opacity: 0.2, offset: 0.72 },
        { opacity: 0, offset: 1 },
      ],
      {
        duration: totalDurationS * 1000,
        easing: 'ease-in',
        fill: 'forwards',
      },
    )

    let elapsed = 0
    let previousTick: number | null = null
    const renderAt = (timeSeconds: number) =>
      paintMorphFrame({
        nodes,
        frame: computeClosingMorphFrame({
          timeSeconds,
          totalDurationSeconds: totalDurationS,
          start: originSnapshot,
          anchor: geometry.anchor,
          card: geometry.card,
          cardRadius: geometry.cardRadius,
        }),
        geometry,
        withBlur: false,
      })

    const onFrame = (now: number) => {
      this.rafId = null
      if (!nodes.menu.isConnected) return
      elapsed += computeFrameDelta(previousTick, now)
      previousTick = now
      renderAt(Math.min(elapsed, totalDurationS))
      if (elapsed < totalDurationS) {
        this.rafId = window.requestAnimationFrame(onFrame)
      } else {
        this.phase = 'idle'
        this.snapshot = null
        clearActiveMorphVisuals(nodes, false)
        disposeMorphBackdrop(nodes.surface)
        onComplete()
      }
    }

    // 在关闭布局期首帧立即套用触发按钮遮罩，避免收回启动前出现闪动。
    renderAt(0)
    this.rafId = window.requestAnimationFrame(onFrame)
  }
}

/**
 * 为启用 `motion="morph"` 的锚点弹层驱动液态展开、动态几何跟踪与液滴回吸动画。
 */
export function usePopupMorph(options: UsePopupMorphOptions): void {
  const {
    enabled,
    open,
    ready,
    anchorRef,
    menuRef,
    surfaceRef,
    pathRef,
    maskId,
    maskRef,
    maskBackdropRef,
    maskCutoutRef,
    onDismissComplete,
  } = options
  const controllerRef = useRef<PopupMorphController | null>(null)
  controllerRef.current ??= new PopupMorphController()
  const controller = controllerRef.current
  const dismissRef = useRef(onDismissComplete)
  dismissRef.current = onDismissComplete
  const mountedSurfaceRef = useRef<SVGSVGElement | null>(null)

  useLayoutEffect(() => {
    const surface = surfaceRef.current
    if (mountedSurfaceRef.current !== null && mountedSurfaceRef.current !== surface) {
      disposeMorphBackdrop(mountedSurfaceRef.current)
    }
    mountedSurfaceRef.current = surface
    return controller.reconcile(
      {
        enabled,
        open,
        ready,
        anchorRef,
        menuRef,
        surfaceRef,
        pathRef,
        maskId,
        maskRef,
        maskBackdropRef,
        maskCutoutRef,
        onDismissComplete: dismissRef.current,
      },
      dismissRef,
    )
  }, [
    anchorRef,
    controller,
    enabled,
    maskBackdropRef,
    maskCutoutRef,
    maskId,
    maskRef,
    menuRef,
    open,
    pathRef,
    ready,
    surfaceRef,
  ])

  useEffect(
    () => () => {
      controller.disposeSurface(mountedSurfaceRef.current)
      mountedSurfaceRef.current = null
    },
    [controller],
  )
}
