/**
 * 空会话像素工坊画布纯绘制模块：负责离屏网格与渐隐蒙版缓存、精灵帧绘制、涟漪动画与下一次静止换帧延时计算。
 * 运行在 renderer；仅操作传入的 `CanvasRenderingContext2D` 与状态对象，不持有 DOM 监听或定时器。
 */
import type { WorkshopCell, WorkshopGridLayout, WorkshopPalette } from './pixel-workshop-sprites.ts'

/** 单次点击触发的像素方框涟漪记录。 */
export interface RippleWave {
  readonly x: number
  readonly y: number
  readonly startTime: number
}

/** 像素工坊画布的帧间可变渲染状态。 */
export interface WorkshopRenderState {
  layout: WorkshopGridLayout
  palette: WorkshopPalette
  hoveredKey: string | null
  hoveredSlot: { col: number; row: number } | null
  glowByKey: Map<string, number>
  ripples: RippleWave[]
  dpr: number
  lastFrameTime: number
  gridCache: HTMLCanvasElement | null
  maskCache: HTMLCanvasElement | null
  windowFocused: boolean
  showGrid: boolean
}

const RIPPLE_DURATION_MS = 750
// 静止态限制在约 2.2 FPS，保持像素微动氛围同时避免低配机待机 GPU 持续唤醒。
const MIN_IDLE_FRAME_DELAY_MS = 450
const MAX_IDLE_FRAME_DELAY_MS = 1_200

/** 命中检测当前指针落在哪个像素精灵或空白网格格位上。 */
export function findHitCell(
  layout: WorkshopGridLayout,
  x: number,
  y: number,
): { readonly cell: WorkshopCell | null; readonly slot: { col: number; row: number } | null } {
  for (const cell of layout.cells) {
    if (x >= cell.x && x < cell.x + cell.size && y >= cell.y && y < cell.y + cell.size) {
      return { cell, slot: { col: cell.col, row: cell.row } }
    }
  }
  const col = Math.floor((x - layout.originX) / layout.cellSize)
  const row = Math.floor((y - layout.originY) / layout.cellSize)
  if (col >= 0 && col < layout.cols && row >= 0 && row < layout.rows) {
    return { cell: null, slot: { col, row } }
  }
  return { cell: null, slot: null }
}

function isOrthogonalNeighbor(
  cell: WorkshopCell,
  hovered: { readonly col: number; readonly row: number },
): boolean {
  const colMin = cell.col
  const colMax = cell.col + cell.span - 1
  const rowMin = cell.row
  const rowMax = cell.row + cell.span - 1
  const dc = Math.max(0, colMin - hovered.col, hovered.col - colMax)
  const dr = Math.max(0, rowMin - hovered.row, hovered.row - rowMax)
  return dc + dr === 1
}

function drawGridLines(
  ctx: CanvasRenderingContext2D,
  layout: WorkshopGridLayout,
  palette: WorkshopPalette,
): void {
  const { width, height, cellSize, originX, originY } = layout
  ctx.strokeStyle = palette.gridLine
  ctx.lineWidth = 1
  ctx.beginPath()
  for (let x = originX % cellSize; x <= width; x += cellSize) {
    const crisp = Math.floor(x) + 0.5
    ctx.moveTo(crisp, 0)
    ctx.lineTo(crisp, height)
  }
  for (let y = originY % cellSize; y <= height; y += cellSize) {
    const crisp = Math.floor(y) + 0.5
    ctx.moveTo(0, crisp)
    ctx.lineTo(width, crisp)
  }
  ctx.stroke()
}

/** 尺寸或主题变更时重建静态背景网格线的离屏画布缓存；底画布自带纹理或图片时跳过网格避免重影冲突。 */
export function rebuildStaticGridCache(state: WorkshopRenderState): HTMLCanvasElement | null {
  const { layout, palette, dpr, showGrid } = state
  if (!showGrid || layout.width <= 0 || layout.height <= 0 || typeof document === 'undefined') {
    return null
  }
  const offscreen = state.gridCache ?? document.createElement('canvas')
  offscreen.width = Math.max(1, Math.round(layout.width * dpr))
  offscreen.height = Math.max(1, Math.round(layout.height * dpr))
  const cacheCtx = offscreen.getContext('2d')
  if (cacheCtx === null) return null
  cacheCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
  cacheCtx.clearRect(0, 0, layout.width, layout.height)
  drawGridLines(cacheCtx, layout, palette)
  return offscreen
}

/** 尺寸变更时预渲染中心柔和渐隐与底部渐隐蒙版，避免每帧重复创建渐变并全屏光栅化。 */
export function rebuildSoftMaskCache(state: WorkshopRenderState): HTMLCanvasElement | null {
  const { layout, dpr } = state
  if (layout.width <= 0 || layout.height <= 0 || typeof document === 'undefined') return null
  const offscreen = state.maskCache ?? document.createElement('canvas')
  offscreen.width = Math.max(1, Math.round(layout.width * dpr))
  offscreen.height = Math.max(1, Math.round(layout.height * dpr))
  const maskCtx = offscreen.getContext('2d')
  if (maskCtx === null) return null
  maskCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
  maskCtx.clearRect(0, 0, layout.width, layout.height)
  const { width, height, focalX, focalY, focalRx, focalRy } = layout
  const maxRadius = Math.max(focalRx, focalRy) * 0.68
  const centerGrad = maskCtx.createRadialGradient(focalX, focalY, 8, focalX, focalY, maxRadius)
  centerGrad.addColorStop(0, 'rgb(0 0 0 / 0.86)')
  centerGrad.addColorStop(0.58, 'rgb(0 0 0 / 0.56)')
  centerGrad.addColorStop(1, 'rgb(0 0 0 / 0)')
  maskCtx.fillStyle = centerGrad
  maskCtx.fillRect(0, 0, width, height)
  const bottomFade = maskCtx.createLinearGradient(0, Math.max(0, height - 150), 0, height)
  bottomFade.addColorStop(0, 'rgb(0 0 0 / 0)')
  bottomFade.addColorStop(1, 'rgb(0 0 0 / 0.92)')
  maskCtx.fillStyle = bottomFade
  maskCtx.fillRect(0, Math.max(0, height - 150), width, 150)
  return offscreen
}

function drawHoverFrame(
  ctx: CanvasRenderingContext2D,
  rect: { readonly x: number; readonly y: number; readonly size: number },
  palette: WorkshopPalette,
  intensity: number,
): void {
  if (intensity <= 0.01) return
  ctx.save()
  ctx.globalAlpha = intensity
  ctx.fillStyle = palette.hoverFill
  ctx.fillRect(rect.x + 1, rect.y + 1, rect.size - 2, rect.size - 2)
  ctx.strokeStyle = palette.gridLineActive
  ctx.lineWidth = 1
  ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.size - 1, rect.size - 1)
  ctx.fillStyle = palette.hoverCorner
  const corner = 2
  const inset = 4
  ctx.fillRect(rect.x + inset, rect.y + inset, corner, corner)
  ctx.fillRect(rect.x + rect.size - inset - corner, rect.y + inset, corner, corner)
  ctx.fillRect(rect.x + inset, rect.y + rect.size - inset - corner, corner, corner)
  ctx.fillRect(
    rect.x + rect.size - inset - corner,
    rect.y + rect.size - inset - corner,
    corner,
    corner,
  )
  ctx.restore()
}

function resolveSpriteAlpha(palette: WorkshopPalette, multicolor: boolean, glow: number): number {
  let restAlpha = palette.restAlpha
  if (multicolor) {
    restAlpha = palette.isDark
      ? Math.min(0.54, palette.restAlpha * 1.28)
      : Math.min(0.64, palette.restAlpha * 1.24)
  }
  const hoverAlpha = multicolor ? 0.94 : palette.hoverAlpha
  return restAlpha + (hoverAlpha - restAlpha) * glow
}

function resolvePixelColor(
  code: string,
  colorTable: Readonly<Record<string, string>> | undefined,
  tone: { readonly primary: string; readonly secondary: string; readonly soft: string },
): string {
  const mapped = colorTable?.[code]
  if (mapped !== undefined) return mapped
  if (code === '1') return tone.primary
  if (code === '2') return tone.secondary
  return tone.soft
}

function drawSpriteCell(
  ctx: CanvasRenderingContext2D,
  cell: WorkshopCell,
  palette: WorkshopPalette,
  options: { readonly now: number; readonly glow: number; readonly reducedMotion: boolean },
): void {
  const { sprite, pixelSize } = cell
  const frameIndex = options.reducedMotion
    ? 0
    : Math.floor((options.now + cell.phaseOffsetMs) / cell.frameDurationMs) % sprite.frames.length
  const frame = sprite.frames[frameIndex]!
  const tone = palette.tones[cell.toneIndex % palette.tones.length]!
  const colorTable = sprite.colorMap?.[palette.isDark ? 'dark' : 'light']
  const multicolor = colorTable !== undefined
  const spriteW = sprite.width * pixelSize
  const spriteH = sprite.height * pixelSize
  const floatOffset = options.glow > 0.2 && !options.reducedMotion ? -Math.round(options.glow) : 0
  const startX = Math.round(cell.x + (cell.size - spriteW) / 2)
  const startY = Math.round(cell.y + (cell.size - spriteH) / 2) + floatOffset

  ctx.save()
  ctx.globalAlpha = resolveSpriteAlpha(palette, multicolor, options.glow)
  if (options.glow > 0.25 && !options.reducedMotion) {
    // 用单次柔和背板替代逐像素 shadowBlur，避免悬停时触发数十次独立高斯模糊。
    const halo = sprite.hoverGlow?.[palette.isDark ? 'dark' : 'light'] ?? tone.primary
    ctx.save()
    ctx.globalAlpha = 0.14 * options.glow
    ctx.fillStyle = halo
    ctx.fillRect(startX - 3, startY - 3, spriteW + 6, spriteH + 6)
    ctx.restore()
  }
  for (let row = 0; row < frame.length; row += 1) {
    const line = frame[row]!
    for (let col = 0; col < line.length; col += 1) {
      const code = line[col]
      if (code === '.' || code === undefined) continue
      ctx.fillStyle = resolvePixelColor(code, colorTable, tone)
      ctx.fillRect(startX + col * pixelSize, startY + row * pixelSize, pixelSize, pixelSize)
    }
  }
  ctx.restore()
}

function drawRipples(
  ctx: CanvasRenderingContext2D,
  ripples: RippleWave[],
  palette: WorkshopPalette,
  now: number,
): void {
  ctx.save()
  ctx.strokeStyle = palette.rippleStroke
  ctx.lineWidth = 1.5
  for (let index = ripples.length - 1; index >= 0; index -= 1) {
    const wave = ripples[index]!
    const progress = (now - wave.startTime) / RIPPLE_DURATION_MS
    if (progress >= 1) {
      ripples.splice(index, 1)
      continue
    }
    const eased = 1 - (1 - progress) ** 3
    const half = Math.round(14 + eased * 108)
    const size = half * 2
    ctx.globalAlpha = (1 - progress) * 0.85
    ctx.strokeRect(Math.round(wave.x) - half + 0.5, Math.round(wave.y) - half + 0.5, size, size)
  }
  ctx.restore()
}

function advanceGlowTransitions(
  state: WorkshopRenderState,
  easeStep: number,
): {
  readonly hoveredCellRect: { readonly x: number; readonly y: number; readonly size: number } | null
  readonly hoveredCellGlow: number
  readonly hasActiveGlowTransition: boolean
} {
  const { layout, palette } = state
  const neighborTarget =
    (palette.neighborAlpha - palette.restAlpha) /
    Math.max(0.01, palette.hoverAlpha - palette.restAlpha)
  let hoveredCellRect: { readonly x: number; readonly y: number; readonly size: number } | null =
    null
  let hoveredCellGlow = 0
  let hasActiveGlowTransition = false

  for (const cell of layout.cells) {
    let target = 0
    if (state.hoveredKey === cell.key) target = 1
    else if (state.hoveredSlot !== null && isOrthogonalNeighbor(cell, state.hoveredSlot)) {
      target = neighborTarget
    }
    const previous = state.glowByKey.get(cell.key) ?? 0
    const next = previous + (target - previous) * easeStep
    if (Math.abs(target - next) > 0.004) {
      hasActiveGlowTransition = true
      state.glowByKey.set(cell.key, next)
    } else if (target > 0.004) {
      state.glowByKey.set(cell.key, target)
    } else {
      state.glowByKey.delete(cell.key)
    }
    if (state.hoveredKey === cell.key) {
      hoveredCellRect = { x: cell.x, y: cell.y, size: cell.size }
      hoveredCellGlow = state.glowByKey.get(cell.key) ?? 0
    }
  }
  return { hoveredCellRect, hoveredCellGlow, hasActiveGlowTransition }
}

/** 计算所有精灵到下一次帧切换的最小延时，并钳位到节能静止帧间隔区间。 */
export function nextSpriteFlipDelayMs(layout: WorkshopGridLayout, now: number): number {
  let nearest = MAX_IDLE_FRAME_DELAY_MS
  for (const cell of layout.cells) {
    if (cell.sprite.frames.length <= 1 || cell.frameDurationMs <= 0) continue
    const elapsedInFrame = (now + cell.phaseOffsetMs) % cell.frameDurationMs
    const remaining = cell.frameDurationMs - elapsedInFrame
    if (remaining < nearest) nearest = remaining
  }
  return Math.max(
    MIN_IDLE_FRAME_DELAY_MS,
    Math.min(MAX_IDLE_FRAME_DELAY_MS, Math.ceil(nearest) + 4),
  )
}

/** 绘制单帧像素工坊画布，并返回是否仍需连续 `requestAnimationFrame` 过渡。 */
export function renderWorkshopFrame(
  ctx: CanvasRenderingContext2D,
  state: WorkshopRenderState,
  now: number,
  reducedMotion: boolean,
): boolean {
  const { layout, palette } = state
  if (layout.width <= 0 || layout.height <= 0) return false
  const dt =
    state.lastFrameTime === 0
      ? 1 / 60
      : Math.min(0.05, Math.max(0.001, (now - state.lastFrameTime) / 1000))
  state.lastFrameTime = now
  const easeStep = reducedMotion ? 1 : 1 - Math.exp(-14 * dt)

  ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0)
  ctx.clearRect(0, 0, layout.width, layout.height)
  if (state.showGrid) {
    if (state.gridCache !== null) {
      ctx.drawImage(state.gridCache, 0, 0, layout.width, layout.height)
    } else {
      drawGridLines(ctx, layout, palette)
    }
  }

  const { hoveredCellRect, hoveredCellGlow, hasActiveGlowTransition } = advanceGlowTransitions(
    state,
    easeStep,
  )
  if (hoveredCellRect !== null) {
    drawHoverFrame(ctx, hoveredCellRect, palette, hoveredCellGlow)
  } else if (state.hoveredSlot !== null && state.hoveredKey === null) {
    drawHoverFrame(
      ctx,
      {
        x: layout.originX + state.hoveredSlot.col * layout.cellSize,
        y: layout.originY + state.hoveredSlot.row * layout.cellSize,
        size: layout.cellSize,
      },
      palette,
      0.55,
    )
  }

  for (const cell of layout.cells) {
    drawSpriteCell(ctx, cell, palette, {
      now,
      glow: state.glowByKey.get(cell.key) ?? 0,
      reducedMotion,
    })
  }
  if (!reducedMotion && state.ripples.length > 0) {
    drawRipples(ctx, state.ripples, palette, now)
  }
  if (state.maskCache !== null) {
    ctx.save()
    ctx.globalCompositeOperation = 'destination-out'
    ctx.drawImage(state.maskCache, 0, 0, layout.width, layout.height)
    ctx.restore()
  }
  return !reducedMotion && (hasActiveGlowTransition || state.ripples.length > 0)
}
