/**
 * 推理等级滑块实时星海粒子 Canvas 2D 渲染控制器：
 * 绘制流动星云光带、三层视差星海、高档位光速拖尾、十字星芒、滑块拖尾火花、过档冲击波与日冕光晕；
 * 仅在挂载且非减少动态时驱动 `requestAnimationFrame`，卸载即取消帧循环并释放粒子。
 */
import {
  clampUnit,
  sampleEffortPalette,
  stepSpring,
  type EffortPalette,
  type SpringProgressState,
} from './reasoning-effort-palette.ts'

export { sampleEffortPalette, stepSpring, type EffortPalette, type SpringProgressState }

interface StarParticle {
  x: number
  y: number
  depth: number
  radius: number
  phase: number
  twinkleSpeed: number
  cross: boolean
  warm: boolean
}

interface SparkParticle {
  x: number
  y: number
  vx: number
  vy: number
  life: number
  maxLife: number
  radius: number
  color: string
  cross: boolean
}

interface ShockwaveRing {
  x: number
  y: number
  radius: number
  maxRadius: number
  life: number
  maxLife: number
  color: string
}

/** 画布相对于滑块轨道水平外扩留白，让火花与冲击波可柔和溢出轨道边缘（仍由卡片圆角裁剪）。 */
export const FX_BLEED_X = 8
/** 画布相对于滑块轨道垂直外扩留白像素数。 */
export const FX_BLEED_Y = 10

interface DrawFrameContext {
  readonly ctx: CanvasRenderingContext2D
  readonly trackWidth: number
  readonly trackHeight: number
  readonly thumbSize: number
  readonly energy: number
  readonly velocity: number
  readonly time: number
  readonly light: boolean
  readonly sweepAlpha: number
  readonly sweepPos: number
  readonly stars: readonly StarParticle[]
  readonly sparks: readonly SparkParticle[]
  readonly waves: readonly ShockwaveRing[]
}

function createStarPool(count: number): StarParticle[] {
  const stars: StarParticle[] = []
  for (let index = 0; index < count; index += 1) {
    // 使用确定性黄金比例分布作为初值，保证首帧与静态降级画面疏密均匀、无扎堆。
    const seed = (index + 1) * 0.61803398875
    const depth = 0.25 + ((index * 17) % 100) / 130
    stars.push({
      x: (seed * 13.37) % 1,
      y: 0.14 + (((index * 29 + 7) % 100) / 100) * 0.72,
      depth,
      radius: 0.55 + depth * 1.15,
      phase: (index * 1.93) % (Math.PI * 2),
      twinkleSpeed: 1.8 + (index % 7) * 0.45,
      cross: index % 9 === 0,
      warm: index % 5 === 0,
    })
  }
  return stars
}

function drawFourPointStar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
): void {
  const inner = radius * 0.28
  ctx.beginPath()
  ctx.moveTo(x, y - radius)
  ctx.quadraticCurveTo(x + inner * 0.5, y - inner * 0.5, x + radius, y)
  ctx.quadraticCurveTo(x + inner * 0.5, y + inner * 0.5, x, y + radius)
  ctx.quadraticCurveTo(x - inner * 0.5, y + inner * 0.5, x - radius, y)
  ctx.quadraticCurveTo(x - inner * 0.5, y - inner * 0.5, x, y - radius)
  ctx.closePath()
  ctx.fill()
}

function drawRoundedPill(
  ctx: CanvasRenderingContext2D,
  bounds: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  },
): void {
  const { x, y, width, height } = bounds
  const radius = Math.min(height / 2, width / 2)
  ctx.beginPath()
  ctx.roundRect(x, y, Math.max(0, width), Math.max(0, height), radius)
}

function drawFilledNebula(
  frame: DrawFrameContext,
  fillWidth: number,
  palette: EffortPalette,
): void {
  const { ctx, trackHeight, energy, time, sweepAlpha, sweepPos } = frame
  const x0 = FX_BLEED_X
  const y0 = FX_BLEED_Y
  const grad = ctx.createLinearGradient(x0, y0, x0 + fillWidth, y0)
  grad.addColorStop(0, palette.stops[0])
  grad.addColorStop(0.42, palette.stops[1])
  grad.addColorStop(0.78, palette.stops[2])
  grad.addColorStop(1, palette.stops[3])
  ctx.fillStyle = grad
  ctx.fillRect(x0, y0, fillWidth, trackHeight)

  // 流动极光/星云云团，随时间与能量沿轨道起伏游走。
  const waveX1 = x0 + fillWidth * (0.28 + 0.16 * Math.sin(time * (1.2 + energy * 1.4)))
  const waveX2 = x0 + fillWidth * (0.72 + 0.14 * Math.cos(time * (1.5 + energy * 1.8)))
  const cloud1 = ctx.createRadialGradient(
    waveX1,
    y0 + trackHeight * 0.25,
    1,
    waveX1,
    y0 + trackHeight * 0.5,
    Math.max(24, fillWidth * 0.45),
  )
  cloud1.addColorStop(0, `rgb(255 255 255 / ${String(0.14 + energy * 0.14)})`)
  cloud1.addColorStop(1, 'rgb(255 255 255 / 0)')
  ctx.fillStyle = cloud1
  ctx.fillRect(x0, y0, fillWidth, trackHeight)

  const cloud2 = ctx.createRadialGradient(
    waveX2,
    y0 + trackHeight * 0.78,
    1,
    waveX2,
    y0 + trackHeight * 0.5,
    Math.max(20, fillWidth * 0.36),
  )
  cloud2.addColorStop(0, palette.glow.replace(')', ` / ${String(0.26 + energy * 0.28)})`))
  cloud2.addColorStop(1, 'rgb(0 0 0 / 0)')
  ctx.fillStyle = cloud2
  ctx.fillRect(x0, y0, fillWidth, trackHeight)

  // 高档或满档激活斜向流光扫掠，强化“充能”质感。
  if (energy > 0.48 || sweepAlpha > 0.01) {
    const sheenCenter =
      sweepAlpha > 0.01
        ? x0 + sweepPos * fillWidth
        : x0 + (((time * (0.32 + energy * 0.38)) % 1.5) - 0.25) * fillWidth
    const bandWidth = Math.max(26, fillWidth * 0.26)
    const sheenAlpha = Math.max(sweepAlpha * 0.55, (energy - 0.48) * 0.36)
    const sheen = ctx.createLinearGradient(
      sheenCenter - bandWidth,
      y0,
      sheenCenter + bandWidth,
      y0 + trackHeight,
    )
    sheen.addColorStop(0, 'rgb(255 255 255 / 0)')
    sheen.addColorStop(0.5, `rgb(255 255 255 / ${String(clampUnit(sheenAlpha, 0, 0.65))})`)
    sheen.addColorStop(1, 'rgb(255 255 255 / 0)')
    ctx.fillStyle = sheen
    ctx.fillRect(x0, y0, fillWidth, trackHeight)
  }
}

function drawStarfield(frame: DrawFrameContext, fillWidth: number, palette: EffortPalette): void {
  const { ctx, trackWidth, trackHeight, energy, velocity, time, stars } = frame
  const x0 = FX_BLEED_X
  const y0 = FX_BLEED_Y
  const warpFactor = clampUnit((energy - 0.42) / 0.58) + Math.min(0.9, Math.abs(velocity) * 0.16)
  const activeCount = Math.round(18 + energy * (stars.length - 18))

  for (let index = 0; index < activeCount; index += 1) {
    const star = stars[index]!
    const px = x0 + star.x * trackWidth
    if (px > x0 + fillWidth - 4) continue
    const py = y0 + star.y * trackHeight
    const twinkle = 0.42 + 0.58 * (0.5 + 0.5 * Math.sin(time * star.twinkleSpeed + star.phase))
    const alpha = clampUnit(twinkle * (0.45 + star.depth * 0.55), 0.18, 1)
    const color = star.warm && energy > 0.62 ? palette.sparkCore : 'rgb(255 255 255)'

    ctx.fillStyle = color.replace(')', ` / ${String(alpha)})`)
    if (warpFactor > 0.08 && star.depth > 0.45) {
      const tailLen = (2.5 + warpFactor * 14) * star.depth
      const tailGrad = ctx.createLinearGradient(px - tailLen, py, px, py)
      tailGrad.addColorStop(0, 'rgb(255 255 255 / 0)')
      tailGrad.addColorStop(1, color.replace(')', ` / ${String(alpha * 0.85)})`))
      ctx.strokeStyle = tailGrad
      ctx.lineWidth = Math.max(0.8, star.radius * 0.85)
      ctx.beginPath()
      ctx.moveTo(px - tailLen, py)
      ctx.lineTo(px, py)
      ctx.stroke()
    }

    if (star.cross && energy > 0.25) {
      drawFourPointStar(ctx, px, py, star.radius * (1.8 + energy * 0.9))
    } else {
      ctx.beginPath()
      ctx.arc(px, py, star.radius, 0, Math.PI * 2)
      ctx.fill()
    }
  }
}

function drawSparksAndHalo(frame: DrawFrameContext, thumbX: number, palette: EffortPalette): void {
  const { ctx, trackHeight, thumbSize, energy, light, sparks, waves } = frame
  const thumbY = FX_BLEED_Y + trackHeight / 2

  ctx.save()
  if (!light) ctx.globalCompositeOperation = 'lighter'

  const haloRadius = thumbSize * (0.78 + energy * 0.45)
  const halo = ctx.createRadialGradient(
    thumbX,
    thumbY,
    thumbSize * 0.25,
    thumbX,
    thumbY,
    haloRadius,
  )
  halo.addColorStop(0, palette.sparkCore.replace(')', ` / ${String(0.32 + energy * 0.34)})`))
  halo.addColorStop(0.55, palette.glow.replace(')', ` / ${String(0.2 + energy * 0.24)})`))
  halo.addColorStop(1, 'rgb(0 0 0 / 0)')
  ctx.fillStyle = halo
  ctx.beginPath()
  ctx.arc(thumbX, thumbY, haloRadius, 0, Math.PI * 2)
  ctx.fill()

  for (const wave of waves) {
    const progress = wave.life / wave.maxLife
    const alpha = (1 - progress) * (light ? 0.55 : 0.72)
    ctx.strokeStyle = wave.color.replace(')', ` / ${String(alpha)})`)
    ctx.lineWidth = Math.max(0.8, 2.2 * (1 - progress))
    ctx.beginPath()
    ctx.arc(wave.x, wave.y, wave.radius, 0, Math.PI * 2)
    ctx.stroke()
  }

  for (const spark of sparks) {
    const alpha = clampUnit(1 - spark.life / spark.maxLife)
    ctx.fillStyle = spark.color.replace(')', ` / ${String(alpha)})`)
    if (spark.cross) {
      drawFourPointStar(ctx, spark.x, spark.y, spark.radius * (1.7 + alpha * 0.8))
    } else {
      ctx.beginPath()
      ctx.arc(spark.x, spark.y, Math.max(0.6, spark.radius * alpha), 0, Math.PI * 2)
      ctx.fill()
    }
  }
  ctx.restore()
}

/** 推理滑块 Canvas 特效控制器构造参数。 */
export interface ReasoningEffortFxOptions {
  readonly canvas: HTMLCanvasElement
  readonly initialProgress: number
  readonly thumbSize: number
  readonly reducedMotion: boolean
  readonly onFrameSync?: (visualProgress: number, velocity: number, energy: number) => void
}

/** 判断当前文档是否处于浅色界面主题（兼容显式 `data-color-scheme`、系统配色与单测 `data-theme`）。 */
export function isLightColorScheme(): boolean {
  if (typeof document === 'undefined') return false
  const scheme = document.documentElement.dataset.colorScheme
  if (scheme === 'light') return true
  if (scheme === 'dark') return false
  if (document.documentElement.dataset.theme === 'light') return true
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: light)').matches
  )
}

/** 驱动单枚推理滑块的实时星海粒子、光速拖尾、火花爆发与弹簧物理动画控制器。 */
export class ReasoningEffortFxController {
  private readonly canvas: HTMLCanvasElement
  private readonly ctx: CanvasRenderingContext2D | null
  private readonly thumbSize: number
  private reducedMotion: boolean
  private readonly onFrameSync:
    ((visualProgress: number, velocity: number, energy: number) => void) | undefined
  private readonly stars: StarParticle[] = createStarPool(56)
  private readonly sparks: SparkParticle[] = []
  private readonly waves: ShockwaveRing[] = []

  private trackWidth = 220
  private trackHeight = 28
  private targetProgress: number
  private spring: SpringProgressState
  private dragging = false
  private lightTheme = false
  private time = 0
  private lastTimestamp = 0
  private lastThumbX: number | null = null
  private ambientAccumulator = 0
  private sweepAlpha = 0
  private sweepPos = 0
  private rafId: number | null = null
  private detachMotionListener: (() => void) | null = null
  private disposed = false

  constructor(options: ReasoningEffortFxOptions) {
    this.canvas = options.canvas
    this.ctx = options.canvas.getContext('2d')
    this.thumbSize = options.thumbSize
    this.reducedMotion = options.reducedMotion
    this.onFrameSync = options.onFrameSync
    this.targetProgress = clampUnit(options.initialProgress)
    this.spring = { value: this.targetProgress, velocity: 0 }
    this.lightTheme = isLightColorScheme()
  }

  /** 同步画布像素尺寸与缩放倍率，并立刻重绘一帧。 */
  resize(trackWidth: number, trackHeight: number): void {
    if (trackWidth <= 0 || trackHeight <= 0) return
    this.trackWidth = trackWidth
    this.trackHeight = trackHeight
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const width = Math.round((trackWidth + FX_BLEED_X * 2) * dpr)
    const height = Math.round((trackHeight + FX_BLEED_Y * 2) * dpr)
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
    }
    this.renderFrame()
  }

  /** 更新目标进度与拖拽状态；减少动态时直接落位。 */
  setTarget(progress: number, dragging: boolean): void {
    this.targetProgress = clampUnit(progress)
    this.dragging = dragging
    this.lightTheme = isLightColorScheme()
    if (this.reducedMotion) {
      this.spring = { value: this.targetProgress, velocity: 0 }
      this.onFrameSync?.(this.spring.value, 0, this.spring.value)
      this.renderFrame()
    }
  }

  /** 跨越离散档位或拉满最高档时触发冲击波环、火花爆发与流光扫掠。 */
  triggerTierBurst(tierProgress: number, isMaxTier: boolean, ascending: boolean): void {
    if (this.reducedMotion) return
    const palette = sampleEffortPalette(tierProgress, this.lightTheme)
    const x = this.computeThumbCenterX(tierProgress)
    const y = FX_BLEED_Y + this.trackHeight / 2
    const count = isMaxTier ? 24 : 14
    for (let index = 0; index < count; index += 1) {
      const angle = (Math.PI * 2 * index) / count + (Math.random() - 0.5) * 0.35
      const speed = (isMaxTier ? 44 : 28) + Math.random() * (isMaxTier ? 56 : 36)
      this.sparks.push({
        x,
        y,
        vx: Math.cos(angle) * speed + (ascending ? 18 : -14),
        vy: Math.sin(angle) * speed * 0.72,
        life: 0,
        maxLife: (isMaxTier ? 0.58 : 0.42) + Math.random() * 0.22,
        radius: (isMaxTier ? 2.1 : 1.6) + Math.random() * 1.1,
        color: index % 3 === 0 ? palette.sparkCore : palette.sparkOuter,
        cross: isMaxTier && index % 4 === 0,
      })
    }
    this.waves.push({
      x,
      y,
      radius: this.thumbSize * 0.45,
      maxRadius: this.thumbSize * (isMaxTier ? 1.55 : 1.15),
      life: 0,
      maxLife: isMaxTier ? 0.46 : 0.34,
      color: isMaxTier ? palette.sparkCore : palette.glow,
    })
    if (isMaxTier) {
      this.sweepAlpha = 1
      this.sweepPos = 0
    }
  }

  /** 启动动画帧循环；减少动态模式下只绘制静态星云帧，并动态响应系统减少动态切换。 */
  start(): void {
    if (this.disposed) return
    this.attachReducedMotionListener()
    this.renderFrame()
    this.startLoopIfAllowed()
  }

  private attachReducedMotionListener(): void {
    if (
      this.detachMotionListener !== null ||
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return
    }
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = (event: MediaQueryListEvent): void => {
      if (this.disposed) return
      this.reducedMotion = event.matches
      if (this.reducedMotion) {
        if (this.rafId !== null) {
          window.cancelAnimationFrame(this.rafId)
          this.rafId = null
        }
        this.sparks.length = 0
        this.waves.length = 0
        this.spring = { value: this.targetProgress, velocity: 0 }
        this.onFrameSync?.(this.spring.value, 0, this.spring.value)
        this.renderFrame()
      } else {
        this.startLoopIfAllowed()
      }
    }
    media.addEventListener?.('change', onChange)
    this.detachMotionListener = () => {
      media.removeEventListener?.('change', onChange)
    }
  }

  private startLoopIfAllowed(): void {
    if (this.disposed || this.reducedMotion || this.rafId !== null) return
    this.lastTimestamp = performance.now()
    const tick = (now: number): void => {
      if (this.disposed || this.reducedMotion) {
        this.rafId = null
        return
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastTimestamp) / 1000))
      this.lastTimestamp = now
      if (document.visibilityState !== 'hidden') {
        this.stepSimulation(dt)
        this.renderFrame()
      }
      this.rafId = window.requestAnimationFrame(tick)
    }
    this.rafId = window.requestAnimationFrame(tick)
  }

  /** 停止动画帧循环并清空瞬时粒子。 */
  dispose(): void {
    this.disposed = true
    this.detachMotionListener?.()
    this.detachMotionListener = null
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.sparks.length = 0
    this.waves.length = 0
  }

  private computeFillWidth(progress: number): number {
    const minWidth = this.thumbSize + 6
    return minWidth + clampUnit(progress) * Math.max(0, this.trackWidth - minWidth)
  }

  private computeThumbCenterX(progress: number): number {
    return FX_BLEED_X + this.computeFillWidth(progress) - 3 - this.thumbSize / 2
  }

  private stepSimulation(dt: number): void {
    this.lightTheme = isLightColorScheme()
    this.time += dt
    this.spring = stepSpring(this.spring, this.targetProgress, dt, this.dragging)
    const energy = this.spring.value
    const palette = sampleEffortPalette(energy, this.lightTheme)

    this.advanceStarfield(dt, energy)
    this.emitMotionAndAmbientSparks(dt, energy, palette)
    this.advanceTransientParticles(dt)
    this.onFrameSync?.(this.spring.value, this.spring.velocity, energy)
  }

  private advanceStarfield(dt: number, energy: number): void {
    const baseDrift = (0.04 + energy * 0.24 + energy * energy * 0.34) * dt
    const dragBoost = Math.min(0.45, Math.abs(this.spring.velocity) * 0.08) * dt
    for (const star of this.stars) {
      star.x += (baseDrift + dragBoost) * (0.45 + star.depth * 1.15)
      if (star.x > 1.04) {
        star.x = -0.04
        star.y = 0.14 + Math.random() * 0.72
      }
    }
  }

  private emitMotionAndAmbientSparks(dt: number, energy: number, palette: EffortPalette): void {
    const thumbX = this.computeThumbCenterX(energy)
    const thumbY = FX_BLEED_Y + this.trackHeight / 2
    if (this.lastThumbX !== null) {
      const dx = thumbX - this.lastThumbX
      if (Math.abs(dx) > 1.1) {
        const emitCount = Math.min(4, Math.ceil(Math.abs(dx) / 4))
        for (let index = 0; index < emitCount; index += 1) {
          this.sparks.push({
            x: thumbX - Math.sign(dx) * (this.thumbSize * 0.32),
            y: thumbY + (Math.random() - 0.5) * this.trackHeight * 0.58,
            vx: -dx * (2.6 + Math.random() * 1.8),
            vy: (Math.random() - 0.5) * 28,
            life: 0,
            maxLife: 0.3 + Math.random() * 0.24,
            radius: 1.2 + Math.random() * 1.2,
            color: index % 2 === 0 ? palette.sparkCore : palette.sparkOuter,
            cross: energy > 0.75 && index === 0,
          })
        }
      }
    }
    this.lastThumbX = thumbX

    if (energy <= 0.62) return
    const rate = energy > 0.9 ? 16 : 6
    this.ambientAccumulator += dt * rate
    while (this.ambientAccumulator >= 1) {
      this.ambientAccumulator -= 1
      this.sparks.push({
        x: thumbX + (Math.random() - 0.5) * this.thumbSize * 0.7,
        y: thumbY + (Math.random() - 0.5) * this.thumbSize * 0.7,
        vx: -18 - Math.random() * 34,
        vy: (Math.random() - 0.5) * 22,
        life: 0,
        maxLife: 0.42 + Math.random() * 0.32,
        radius: 1.0 + Math.random() * 1.1,
        color: Math.random() > 0.4 ? palette.sparkCore : palette.sparkOuter,
        cross: energy > 0.9 && Math.random() > 0.65,
      })
    }
  }

  private advanceTransientParticles(dt: number): void {
    const dragDecay = Math.exp(-3.4 * dt)
    for (let index = this.sparks.length - 1; index >= 0; index -= 1) {
      const spark = this.sparks[index]!
      spark.life += dt
      if (spark.life >= spark.maxLife) {
        this.sparks.splice(index, 1)
        continue
      }
      spark.vx *= dragDecay
      spark.vy *= dragDecay
      spark.x += spark.vx * dt
      spark.y += spark.vy * dt
    }
    if (this.sparks.length > 90) this.sparks.splice(0, this.sparks.length - 90)

    for (let index = this.waves.length - 1; index >= 0; index -= 1) {
      const wave = this.waves[index]!
      wave.life += dt
      if (wave.life >= wave.maxLife) {
        this.waves.splice(index, 1)
        continue
      }
      const ease = 1 - Math.pow(1 - wave.life / wave.maxLife, 3)
      wave.radius = this.thumbSize * 0.45 + (wave.maxRadius - this.thumbSize * 0.45) * ease
    }

    if (this.sweepAlpha > 0) {
      this.sweepPos += dt * 2.4
      this.sweepAlpha = Math.max(0, 1 - this.sweepPos)
    }
  }

  private renderFrame(): void {
    const ctx = this.ctx
    if (ctx === null) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, this.trackWidth + FX_BLEED_X * 2, this.trackHeight + FX_BLEED_Y * 2)

    const progress = this.spring.value
    const fillWidth = this.computeFillWidth(progress)
    const palette = sampleEffortPalette(progress, this.lightTheme)
    const frame: DrawFrameContext = {
      ctx,
      trackWidth: this.trackWidth,
      trackHeight: this.trackHeight,
      thumbSize: this.thumbSize,
      energy: progress,
      velocity: this.spring.velocity,
      time: this.time,
      light: this.lightTheme,
      sweepAlpha: this.sweepAlpha,
      sweepPos: this.sweepPos,
      stars: this.stars,
      sparks: this.sparks,
      waves: this.waves,
    }

    ctx.save()
    drawRoundedPill(ctx, {
      x: FX_BLEED_X,
      y: FX_BLEED_Y,
      width: this.trackWidth,
      height: this.trackHeight,
    })
    ctx.clip()
    ctx.fillStyle = this.lightTheme ? 'rgb(99 102 241 / 0.2)' : 'rgb(224 231 255 / 0.24)'
    for (let index = 0; index < 14; index += 1) {
      const star = this.stars[index]!
      ctx.beginPath()
      ctx.arc(
        FX_BLEED_X + star.x * this.trackWidth,
        FX_BLEED_Y + star.y * this.trackHeight,
        0.75,
        0,
        Math.PI * 2,
      )
      ctx.fill()
    }
    ctx.restore()

    ctx.save()
    drawRoundedPill(ctx, {
      x: FX_BLEED_X,
      y: FX_BLEED_Y,
      width: fillWidth,
      height: this.trackHeight,
    })
    ctx.clip()
    drawFilledNebula(frame, fillWidth, palette)
    drawStarfield(frame, fillWidth, palette)
    ctx.strokeStyle = 'rgb(255 255 255 / 0.28)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(FX_BLEED_X + this.trackHeight * 0.4, FX_BLEED_Y + 0.75)
    ctx.lineTo(FX_BLEED_X + fillWidth - this.trackHeight * 0.4, FX_BLEED_Y + 0.75)
    ctx.stroke()
    ctx.restore()

    drawSparksAndHalo(frame, this.computeThumbCenterX(progress), palette)
    ctx.restore()
  }
}
