/**
 * 流式正文 Web Animations API 淡入引擎（delta-fade）：
 * - 在合成线程执行 `opacity: 0 → 1`，避免 rAF 逐帧 `setState` 触发 React 与 Markdown 重排；
 * - 内置 100ms 文本聚合窗口、KeyframeEffect 对象池、高速吐字自降级与 IntersectionObserver 离屏跳过；
 * - 落定或流结束后自动标记完成，让上层撤除临时 span 包裹回归纯文本 DOM。
 * 运行在 renderer；持有模块级动画表、对象池与视口观察器，卸载或降级时自动取消。
 */

const COALESCE_WINDOW_MS = 100
const DEFAULT_FADE_MS = 380
const FAST_FADE_MS = 150
const FAST_CHAR_PER_MS = 1.6
const FAST_COOLDOWN_MS = 400
const MAX_ACTIVE_ANIMATIONS = 200
const MAX_EFFECT_POOL = 64
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce), (forced-colors: active)'

/** 单次文本显现窗口的状态记录。 */
export interface RevealWindowEntry {
  endsAt: number
  done: boolean
}

/** 单段待渲染文本及其归属的显现窗口。 */
export interface TextRunSlice {
  readonly from: number
  readonly text: string
  readonly entry: RevealWindowEntry
}

interface TextRunTrack {
  length: number
  steps: { from: number; entry: RevealWindowEntry }[]
}

const SETTLED_ENTRY: RevealWindowEntry = { endsAt: 0, done: true }

const animatedElements = new WeakSet<HTMLElement>()
const activeAnimations = new Map<HTMLElement, Animation>()
const pooledAnimations = new WeakSet<Animation>()
const effectPool: KeyframeEffect[] = []
const offscreenFlags = new WeakMap<HTMLElement, boolean>()
let solidUntilGlobal = -Infinity
let sharedObserver: IntersectionObserver | null = null

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function isMotionDisabled(win: Window): boolean {
  if (win.document.visibilityState === 'hidden') return true
  if (win.document.documentElement.getAttribute('data-reduce-motion') === 'true') return true
  return win.matchMedia?.(REDUCED_MOTION_QUERY).matches === true
}

function getViewportObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver !== 'function') return null
  if (sharedObserver !== null) return sharedObserver
  sharedObserver = new IntersectionObserver(
    entries => {
      for (const entry of entries) {
        if (entry.target instanceof HTMLElement) {
          offscreenFlags.set(entry.target, !entry.isIntersecting)
        }
      }
    },
    { rootMargin: '150% 0px 150% 0px' },
  )
  return sharedObserver
}

function pruneFinishedAnimations(): void {
  for (const [element, animation] of activeAnimations) {
    if (animation.playState === 'running') continue
    activeAnimations.delete(element)
    if (
      pooledAnimations.has(animation) &&
      typeof KeyframeEffect === 'function' &&
      animation.effect instanceof KeyframeEffect &&
      effectPool.length < MAX_EFFECT_POOL
    ) {
      animation.effect.target = null
      effectPool.push(animation.effect)
    }
  }
}

function cancelAllActiveAnimations(): void {
  for (const [element, animation] of activeAnimations) {
    activeAnimations.delete(element)
    animation.cancel()
  }
}

/** 取消单个节点上仍在运行的流式淡入动画并解除离屏观察。 */
export function cancelDeltaFade(element: HTMLElement): void {
  sharedObserver?.unobserve(element)
  offscreenFlags.delete(element)
  const animation = activeAnimations.get(element)
  if (animation === undefined) return
  activeAnimations.delete(element)
  animation.cancel()
}

/** 重置模块级动画池与观察器状态，仅供测试隔离使用。 */
export function resetDeltaFadeGlobalState(): void {
  cancelAllActiveAnimations()
  effectPool.length = 0
  solidUntilGlobal = -Infinity
  sharedObserver?.disconnect()
  sharedObserver = null
}

/** 追踪流式字符速率，超过阈值时缩短淡入或短暂切回实心渲染以保护主线程。 */
export class StreamingSpeedTracker {
  private since: number
  private lastLength: number
  private fastAt = -Infinity
  private solidUntil = -Infinity
  private fast = false

  constructor(initialLength = 0, initialNow = nowMs()) {
    this.lastLength = initialLength
    this.since = initialNow
  }

  /** 按最新累计字符长度采样速率。 */
  read(length: number, now = nowMs()): void {
    const deltaChars = length - this.lastLength
    const burst = deltaChars > FAST_CHAR_PER_MS * FAST_COOLDOWN_MS
    const elapsed = now - this.since
    if (elapsed < 0) {
      this.since = now
      this.lastLength = length
      return
    }
    if (elapsed < COALESCE_WINDOW_MS) {
      if (burst) {
        this.fast = true
        this.solidUntil = Math.max(this.solidUntil, now + FAST_COOLDOWN_MS)
      }
      return
    }
    const threshold = this.fast ? FAST_CHAR_PER_MS * 0.75 : FAST_CHAR_PER_MS
    const rateFast = deltaChars / elapsed > threshold
    if (rateFast) {
      this.fast = true
      this.fastAt = now
    } else if (now - this.fastAt >= FAST_COOLDOWN_MS) {
      this.fast = false
    }
    if (burst) {
      this.solidUntil = Math.max(this.solidUntil, now + FAST_COOLDOWN_MS)
    }
    this.since = now
    this.lastLength = length
  }

  /** 当前是否处于高速吐字状态（应使用更短的淡入时长）。 */
  get isFast(): boolean {
    return this.fast
  }

  /** 当前是否处于过载冷却窗口（应跳过淡入直接实心渲染）。 */
  shouldSkipFade(now = nowMs()): boolean {
    return now < this.solidUntil
  }
}

/**
 * 单条流式消息的显现账本：管理 100ms 聚合窗口、片段拆分与落定状态，
 * 并在挂载新增文本节点时以 Web Animations API 播放合成层淡入。
 */
export class DeltaFadeLedger {
  private readonly speed: StreamingSpeedTracker
  private readonly runs = new Map<string, TextRunTrack>()
  private readonly entries = new Set<RevealWindowEntry>()
  private openWindow: RevealWindowEntry | null = null
  private openedAt = 0
  private horizon = 0
  private lastText: string
  private priming: boolean

  constructor(initialText = '') {
    this.lastText = initialText
    this.priming = initialText.length > 0
    this.speed = new StreamingSpeedTracker(initialText.length)
  }

  /** 同步最新流式全文；当流结束或发生非追加重写时立即落定全部窗口。 */
  sync(text: string, settled: boolean, now = nowMs()): void {
    this.speed.read(text.length, now)
    const isAppend = text.startsWith(this.lastText)
    if (!isAppend || settled) {
      this.settleAll(now)
      this.priming = settled
      this.lastText = text
      return
    }
    if (text !== this.lastText) {
      this.priming = false
      if (
        this.openWindow !== null &&
        (now - this.openedAt >= COALESCE_WINDOW_MS || this.speed.isFast)
      ) {
        this.closeWindow(now)
      }
      this.lastText = text
    } else {
      this.horizon = Math.max(this.horizon, now)
    }
  }

  /** 推进落定时间线；当所有窗口都已超过结束时刻时返回 true。 */
  advanceHorizon(now = nowMs()): boolean {
    this.horizon = Math.max(this.horizon, now)
    let allDone = true
    for (const entry of this.entries) {
      if (!entry.done && this.horizon >= entry.endsAt) {
        entry.done = true
      }
      if (!entry.done) allDone = false
    }
    if (allDone) {
      this.openWindow = null
      this.entries.clear()
    }
    return allDone
  }

  /** 立即落定所有尚未结束的显现窗口。 */
  settleAll(now = nowMs()): void {
    for (const entry of this.entries) {
      entry.done = true
    }
    this.entries.clear()
    this.closeWindow(now)
  }

  /** 判断指定显现窗口是否已落定；已落定的片段不再包裹临时 span。 */
  isSettled(entry: RevealWindowEntry): boolean {
    if (!entry.done && this.horizon >= entry.endsAt) {
      entry.done = true
    }
    return entry.done
  }

  /** 将指定路径上的文本按历史与新增显现窗口拆分为连续切片。 */
  sliceText(runKey: string, text: string, now = nowMs()): readonly TextRunSlice[] {
    if (text.length === 0) return []
    const track = this.updateTrack(runKey, text.length, now)
    const result: TextRunSlice[] = []
    for (let index = 0; index < track.steps.length; index += 1) {
      const step = track.steps[index]!
      const nextFrom = track.steps[index + 1]?.from ?? text.length
      const end = Math.min(nextFrom, text.length)
      if (end <= step.from) continue
      result.push({
        from: step.from,
        text: text.slice(step.from, end),
        entry: step.entry,
      })
    }
    return result
  }

  /** 为新挂载的文本 span 启动合成层淡入动画；不支持 WAAPI 或处于降级模式时静默跳过。 */
  animateElement(element: HTMLElement, entry: RevealWindowEntry): void {
    if (this.isSettled(entry) || animatedElements.has(element)) return
    if (typeof element.animate !== 'function') return
    const win = element.ownerDocument.defaultView
    if (win === null) return
    if (isMotionDisabled(win)) {
      cancelAllActiveAnimations()
      return
    }
    animatedElements.add(element)
    pruneFinishedAnimations()

    const now = nowMs()
    if (activeAnimations.size >= MAX_ACTIVE_ANIMATIONS) {
      cancelAllActiveAnimations()
      solidUntilGlobal = now + FAST_COOLDOWN_MS
      return
    }
    if (now < solidUntilGlobal || this.speed.shouldSkipFade(now)) return

    const observer = getViewportObserver()
    if (observer !== null) {
      observer.observe(element)
      if (offscreenFlags.get(element) === true) return
    }

    const duration = this.speed.isFast ? FAST_FADE_MS : DEFAULT_FADE_MS
    try {
      const animation = startDeltaFadeAnimation(element, duration)
      activeAnimations.set(element, animation)
    } catch {
      // 忽略受限宿主或测试环境中的动画创建异常，保持文本立即可见。
    }
  }

  private closeWindow(now: number): void {
    this.openWindow = null
    this.horizon = Math.max(this.horizon, now)
  }

  private allocateEntry(now: number): RevealWindowEntry {
    if (this.priming || this.speed.shouldSkipFade(now)) return SETTLED_ENTRY
    const duration = this.speed.isFast ? FAST_FADE_MS : DEFAULT_FADE_MS
    if (this.openWindow === null) {
      this.openedAt = now
      this.openWindow = { endsAt: now + duration, done: false }
      this.entries.add(this.openWindow)
    } else {
      this.openWindow.endsAt = Math.max(this.openWindow.endsAt, now + duration)
    }
    return this.openWindow
  }

  private updateTrack(runKey: string, length: number, now: number): TextRunTrack {
    const existing = this.runs.get(runKey)
    if (existing === undefined) {
      const created: TextRunTrack = {
        length,
        steps: [{ from: 0, entry: this.allocateEntry(now) }],
      }
      this.runs.set(runKey, created)
      return created
    }
    if (length > existing.length) {
      const entry = this.allocateEntry(now)
      const tail = existing.steps.at(-1)
      if (tail === undefined || tail.entry !== entry) {
        existing.steps.push({ from: existing.length, entry })
      }
      existing.length = length
      return existing
    }
    if (length < existing.length) {
      while (existing.steps.length > 1 && existing.steps.at(-1)!.from >= length) {
        existing.steps.pop()
      }
      existing.length = length
    }
    return existing
  }
}

function startDeltaFadeAnimation(element: HTMLElement, duration: number): Animation {
  const pooledEffect = effectPool.pop()
  if (pooledEffect !== undefined && typeof Animation === 'function') {
    pooledEffect.target = element
    pooledEffect.updateTiming({ duration })
    const reused = new Animation(pooledEffect)
    reused.id = 'mydsh-delta-fade'
    reused.play()
    pooledAnimations.add(reused)
    return reused
  }
  const animation = element.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration,
    easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    fill: 'backwards',
    id: 'mydsh-delta-fade',
  })
  if (typeof KeyframeEffect === 'function' && animation.effect instanceof KeyframeEffect) {
    pooledAnimations.add(animation)
  }
  return animation
}
