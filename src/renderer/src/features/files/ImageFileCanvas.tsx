/**
 * 项目文件图片交互画布与缩放控制模块：运行在 renderer。
 * 提供打开即自适应窗口、触控板双指捏合 / Ctrl(Cmd)+滚轮定点缩放、鼠标拖拽平移、
 * 双击切换「适应窗口 ↔ 原始尺寸」、键盘快捷键与底栏缩放控制组；卸载时自动回收
 * `ResizeObserver` 与非 passive `wheel` 事件监听。
 */
import { Maximize2, ZoomIn, ZoomOut } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from 'react'
import type { ProjectImageFile } from '../project-workspace/project-types.ts'
import {
  IMAGE_CANVAS_PADDING_PX,
  IMAGE_ZOOM_MAX,
  IMAGE_ZOOM_MIN,
  clampImageZoom,
  computeFitImageZoom,
  computeWheelImageZoom,
  formatImageZoomPercent,
  stepImageZoom,
  type ImageDimensions,
  type ImageZoomMode,
} from './image-zoom-math.ts'

interface ZoomFocalPoint {
  readonly clientX: number
  readonly clientY: number
}

interface PendingScrollAnchor {
  readonly focalViewportX: number
  readonly focalViewportY: number
  readonly contentRatioX: number
  readonly contentRatioY: number
}

interface DragPanSession {
  readonly pointerId: number
  readonly startX: number
  readonly startY: number
  readonly startScrollLeft: number
  readonly startScrollTop: number
}

/** 供文件查看器画布与底栏共享的图片缩放控制器契约。 */
export interface ImageZoomController {
  readonly mode: ImageZoomMode
  readonly scale: number
  readonly naturalSize: ImageDimensions | null
  readonly viewportSize: ImageDimensions | null
  readonly canZoomIn: boolean
  readonly canZoomOut: boolean
  readonly isActualSize: boolean
  readonly canvasRef: RefObject<HTMLDivElement | null>
  readonly imageRef: RefObject<HTMLImageElement | null>
  setNaturalSize(size: ImageDimensions | null): void
  setViewportSize(size: ImageDimensions | null): void
  zoomIn(focal?: ZoomFocalPoint): void
  zoomOut(focal?: ZoomFocalPoint): void
  zoomToFit(): void
  zoomToActualSize(focal?: ZoomFocalPoint): void
  toggleFitOrActual(focal?: ZoomFocalPoint): void
  applyWheelZoom(deltaY: number, focal: ZoomFocalPoint): void
  consumePendingAnchor(): PendingScrollAnchor | null
  handleKeyDown(event: KeyboardEvent<HTMLElement>): boolean
}

const SCALE_MATCH_EPSILON = 0.005

function captureScrollAnchor(
  canvas: HTMLDivElement | null,
  image: HTMLImageElement | null,
  focal?: ZoomFocalPoint,
): PendingScrollAnchor | null {
  if (canvas === null || image === null) return null
  const canvasRect = canvas.getBoundingClientRect()
  const imageRect = image.getBoundingClientRect()
  if (
    canvasRect.width <= 0 ||
    canvasRect.height <= 0 ||
    imageRect.width <= 0 ||
    imageRect.height <= 0
  ) {
    return null
  }
  const focalViewportX =
    focal !== undefined ? focal.clientX - canvasRect.left : canvas.clientWidth / 2
  const focalViewportY =
    focal !== undefined ? focal.clientY - canvasRect.top : canvas.clientHeight / 2
  const rawRatioX = (focalViewportX - (imageRect.left - canvasRect.left)) / imageRect.width
  const rawRatioY = (focalViewportY - (imageRect.top - canvasRect.top)) / imageRect.height
  return {
    focalViewportX,
    focalViewportY,
    contentRatioX: Math.max(0, Math.min(1, rawRatioX)),
    contentRatioY: Math.max(0, Math.min(1, rawRatioY)),
  }
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

/**
 * 管理当前打开图片文件的缩放模式、倍率与视口锚点。
 * `fileKey` 变更时自动重置为自适应窗口，避免跨文件沿用旧倍率。
 */
export function useImageZoomController(fileKey: string | null): ImageZoomController {
  const [mode, setMode] = useState<ImageZoomMode>('fit')
  const [customScale, setCustomScale] = useState(1)
  const [naturalSize, setNaturalSize] = useState<ImageDimensions | null>(null)
  const [viewportSize, setViewportSize] = useState<ImageDimensions | null>(null)
  const [trackedFileKey, setTrackedFileKey] = useState<string | null>(fileKey)
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const imageRef = useRef<HTMLImageElement | null>(null)
  const pendingAnchorRef = useRef<PendingScrollAnchor | null>(null)

  if (trackedFileKey !== fileKey) {
    setTrackedFileKey(fileKey)
    setMode('fit')
    setCustomScale(1)
    setNaturalSize(null)
    pendingAnchorRef.current = null
  }

  const fitScale = useMemo(() => {
    if (naturalSize === null || viewportSize === null) return 1
    return computeFitImageZoom(naturalSize, viewportSize)
  }, [naturalSize, viewportSize])

  const effectiveScale = mode === 'fit' ? fitScale : customScale
  const effectiveScaleRef = useRef(effectiveScale)
  effectiveScaleRef.current = effectiveScale
  const fitScaleRef = useRef(fitScale)
  fitScaleRef.current = fitScale
  const modeRef = useRef(mode)
  modeRef.current = mode

  const commitCustomScale = useCallback((nextScale: number, focal?: ZoomFocalPoint) => {
    const clamped = clampImageZoom(nextScale)
    pendingAnchorRef.current = captureScrollAnchor(canvasRef.current, imageRef.current, focal)
    setMode('custom')
    setCustomScale(clamped)
  }, [])

  const zoomIn = useCallback(
    (focal?: ZoomFocalPoint) => {
      commitCustomScale(stepImageZoom(effectiveScaleRef.current, 1), focal)
    },
    [commitCustomScale],
  )

  const zoomOut = useCallback(
    (focal?: ZoomFocalPoint) => {
      commitCustomScale(stepImageZoom(effectiveScaleRef.current, -1), focal)
    },
    [commitCustomScale],
  )

  const zoomToFit = useCallback(() => {
    pendingAnchorRef.current = null
    setMode('fit')
    if (canvasRef.current !== null) {
      canvasRef.current.scrollLeft = 0
      canvasRef.current.scrollTop = 0
    }
  }, [])

  const zoomToActualSize = useCallback(
    (focal?: ZoomFocalPoint) => {
      commitCustomScale(1, focal)
    },
    [commitCustomScale],
  )

  const toggleFitOrActual = useCallback(
    (focal?: ZoomFocalPoint) => {
      if (modeRef.current === 'fit') {
        const target = fitScaleRef.current < 1 - SCALE_MATCH_EPSILON ? 1 : 2
        commitCustomScale(target, focal)
        return
      }
      zoomToFit()
    },
    [commitCustomScale, zoomToFit],
  )

  const applyWheelZoom = useCallback(
    (deltaY: number, focal: ZoomFocalPoint) => {
      const next = computeWheelImageZoom(effectiveScaleRef.current, deltaY)
      if (Math.abs(next - effectiveScaleRef.current) < 0.0005) return
      commitCustomScale(next, focal)
    },
    [commitCustomScale],
  )

  const consumePendingAnchor = useCallback(() => {
    const anchor = pendingAnchorRef.current
    pendingAnchorRef.current = null
    return anchor
  }, [])

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>): boolean => {
      if (event.altKey || isEditableEventTarget(event.target)) return false
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomIn()
        return true
      }
      if (event.key === '-' || event.key === '_') {
        event.preventDefault()
        zoomOut()
        return true
      }
      if (event.key === '0') {
        event.preventDefault()
        zoomToFit()
        return true
      }
      if (event.key === '1') {
        event.preventDefault()
        zoomToActualSize()
        return true
      }
      return false
    },
    [zoomIn, zoomOut, zoomToActualSize, zoomToFit],
  )

  return {
    mode,
    scale: effectiveScale,
    naturalSize,
    viewportSize,
    canZoomIn: effectiveScale < IMAGE_ZOOM_MAX - SCALE_MATCH_EPSILON,
    canZoomOut: effectiveScale > IMAGE_ZOOM_MIN + SCALE_MATCH_EPSILON,
    isActualSize: Math.abs(effectiveScale - 1) <= SCALE_MATCH_EPSILON,
    canvasRef,
    imageRef,
    setNaturalSize,
    setViewportSize,
    zoomIn,
    zoomOut,
    zoomToFit,
    zoomToActualSize,
    toggleFitOrActual,
    applyWheelZoom,
    consumePendingAnchor,
    handleKeyDown,
  }
}

function useImageCanvasViewportEffects(
  file: ProjectImageFile,
  controller: ImageZoomController,
): void {
  const {
    canvasRef,
    imageRef,
    setViewportSize,
    setNaturalSize,
    applyWheelZoom,
    consumePendingAnchor,
  } = controller

  useEffect(() => {
    const element = imageRef.current
    if (
      element !== null &&
      element.complete &&
      element.naturalWidth > 0 &&
      element.naturalHeight > 0
    ) {
      setNaturalSize({ width: element.naturalWidth, height: element.naturalHeight })
    }
  }, [file.base64, file.relativePath, imageRef, setNaturalSize])

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const syncViewport = () => {
      const width = canvas.clientWidth
      const height = canvas.clientHeight
      if (width > 0 && height > 0) setViewportSize({ width, height })
    }
    syncViewport()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(syncViewport)
    observer.observe(canvas)
    return () => {
      observer.disconnect()
    }
  }, [canvasRef, setViewportSize])

  // 显式注册非 passive 滚轮监听，拦截触控板双指捏合（ctrlKey）与 Cmd/Ctrl+滚轮以免触发整页缩放。
  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      applyWheelZoom(event.deltaY, { clientX: event.clientX, clientY: event.clientY })
    }
    canvas.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      canvas.removeEventListener('wheel', handleWheel)
    }
  }, [applyWheelZoom, canvasRef])

  useLayoutEffect(() => {
    const anchor = consumePendingAnchor()
    const canvas = canvasRef.current
    const image = imageRef.current
    if (anchor === null || canvas === null || image === null) return
    const canvasRect = canvas.getBoundingClientRect()
    const imageRect = image.getBoundingClientRect()
    const imageContentLeft = canvas.scrollLeft + (imageRect.left - canvasRect.left)
    const imageContentTop = canvas.scrollTop + (imageRect.top - canvasRect.top)
    const nextScrollLeft =
      imageContentLeft + anchor.contentRatioX * imageRect.width - anchor.focalViewportX
    const nextScrollTop =
      imageContentTop + anchor.contentRatioY * imageRect.height - anchor.focalViewportY
    canvas.scrollLeft = Math.max(0, nextScrollLeft)
    canvas.scrollTop = Math.max(0, nextScrollTop)
  }, [canvasRef, consumePendingAnchor, controller.mode, controller.scale, imageRef])
}

/** 渲染支持自适应、定点缩放与拖拽平移的项目图片画布。 */
export function ImageFileCanvas({
  file,
  controller,
}: {
  readonly file: ProjectImageFile
  readonly controller: ImageZoomController
}) {
  const [dragging, setDragging] = useState(false)
  const dragSessionRef = useRef<DragPanSession | null>(null)
  const { canvasRef, imageRef, setViewportSize, setNaturalSize } = controller

  useImageCanvasViewportEffects(file, controller)

  const renderedDimensions =
    controller.naturalSize !== null
      ? {
          width: Math.max(1, Math.floor(controller.naturalSize.width * controller.scale)),
          height: Math.max(1, Math.floor(controller.naturalSize.height * controller.scale)),
        }
      : null

  const useCssFitFallback =
    controller.mode === 'fit' &&
    (controller.naturalSize === null || controller.viewportSize === null)
  const useTransformFallback = controller.mode === 'custom' && renderedDimensions === null
  const viewportPadding = IMAGE_CANVAS_PADDING_PX * 2
  const canPan =
    renderedDimensions !== null &&
    controller.viewportSize !== null &&
    (renderedDimensions.width > controller.viewportSize.width - viewportPadding + 1 ||
      renderedDimensions.height > controller.viewportSize.height - viewportPadding + 1)

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !canPan) return
    const canvas = canvasRef.current
    if (canvas === null) return
    dragSessionRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startScrollLeft: canvas.scrollLeft,
      startScrollTop: canvas.scrollTop,
    }
    canvas.setPointerCapture?.(event.pointerId)
    setDragging(true)
  }

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const session = dragSessionRef.current
    const canvas = canvasRef.current
    if (session === null || canvas === null || session.pointerId !== event.pointerId) return
    canvas.scrollLeft = session.startScrollLeft - (event.clientX - session.startX)
    canvas.scrollTop = session.startScrollTop - (event.clientY - session.startY)
  }

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const session = dragSessionRef.current
    if (session === null || session.pointerId !== event.pointerId) return
    dragSessionRef.current = null
    canvasRef.current?.releasePointerCapture?.(event.pointerId)
    setDragging(false)
  }

  const handleDoubleClick = (event: MouseEvent<HTMLImageElement>) => {
    controller.toggleFitOrActual({ clientX: event.clientX, clientY: event.clientY })
  }

  const imageStyle = useMemo(() => {
    if (useCssFitFallback) return undefined
    if (renderedDimensions !== null) {
      return {
        width: `${String(renderedDimensions.width)}px`,
        height: `${String(renderedDimensions.height)}px`,
      }
    }
    if (useTransformFallback) {
      return {
        transform: `scale(${String(controller.scale)})`,
        transformOrigin: 'center center',
      }
    }
    return undefined
  }, [controller.scale, renderedDimensions, useCssFitFallback, useTransformFallback])

  return (
    <div
      ref={canvasRef}
      className="image-viewer__canvas"
      role="region"
      aria-label={`图片画布：${file.relativePath}`}
      tabIndex={0}
      data-zoom-mode={controller.mode}
      data-zoom-percent={String(Math.round(controller.scale * 100))}
      data-pan-ready={String(canPan)}
      data-dragging={String(dragging)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
    >
      <img
        ref={imageRef}
        className="image-viewer__image"
        data-zoom-fit-fallback={useCssFitFallback ? 'true' : undefined}
        alt={file.relativePath}
        draggable={false}
        src={`data:${file.mediaType};base64,${file.base64}`}
        style={imageStyle}
        onDoubleClick={handleDoubleClick}
        onLoad={event => {
          const element = event.currentTarget
          const canvas = canvasRef.current
          if (canvas !== null && canvas.clientWidth > 0 && canvas.clientHeight > 0) {
            setViewportSize({ width: canvas.clientWidth, height: canvas.clientHeight })
          }
          if (element.naturalWidth > 0 && element.naturalHeight > 0) {
            setNaturalSize({ width: element.naturalWidth, height: element.naturalHeight })
          }
        }}
      />
    </div>
  )
}

/** 渲染位于文件底栏右侧的图片缩放按钮组（缩小 / 百分比 / 放大 / 适应窗口 / 100%）。 */
export function ImageZoomControls({ controller }: { readonly controller: ImageZoomController }) {
  const percentText = formatImageZoomPercent(controller.scale)
  return (
    <div className="file-image-zoom-controls" role="group" aria-label="图片缩放控制">
      <button
        type="button"
        className="view-tool-button file-image-zoom-button"
        aria-label="缩小图片"
        title="缩小（- 或 Cmd/Ctrl+滚轮）"
        disabled={!controller.canZoomOut}
        onClick={() => {
          controller.zoomOut()
        }}
      >
        <ZoomOut size={13} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="view-tool-button file-image-zoom-button file-image-zoom-percent"
        aria-label={`当前缩放 ${percentText}，点击切换适应窗口或原始尺寸`}
        title="点击在适应窗口与 100% 原始尺寸间切换"
        onClick={() => {
          controller.toggleFitOrActual()
        }}
      >
        {percentText}
      </button>
      <button
        type="button"
        className="view-tool-button file-image-zoom-button"
        aria-label="放大图片"
        title="放大（+ 或 Cmd/Ctrl+滚轮）"
        disabled={!controller.canZoomIn}
        onClick={() => {
          controller.zoomIn()
        }}
      >
        <ZoomIn size={13} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="view-tool-button file-image-zoom-button"
        aria-label="适应窗口"
        aria-pressed={controller.mode === 'fit'}
        title="适应窗口（0）"
        onClick={() => {
          controller.zoomToFit()
        }}
      >
        <Maximize2 size={12} aria-hidden="true" />
        <span className="file-image-zoom-fit-label">适应</span>
      </button>
      <button
        type="button"
        className="view-tool-button file-image-zoom-button"
        aria-label="查看 100% 原始尺寸"
        aria-pressed={controller.mode === 'custom' && controller.isActualSize}
        title="原始尺寸 100%（1）"
        onClick={() => {
          controller.zoomToActualSize()
        }}
      >
        1:1
      </button>
    </div>
  )
}
