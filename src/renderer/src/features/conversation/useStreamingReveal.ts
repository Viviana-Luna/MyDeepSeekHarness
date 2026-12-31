/**
 * 对话增量文本平滑显现 Hook：按字素簇在短窗口内追赶真实流式分片，长回答自动分档降频；
 * 不修改原始 Session 数据，并在结束、内容替换、页面不可见、开启减少动态或卸载时取消动画帧。
 * 运行在 renderer；持有 `requestAnimationFrame` 句柄与媒体查询/可见性监听，卸载时释放。
 */
import { useEffect, useRef, useState } from 'react'

const CATCH_UP_WINDOW_MS = 180
const BASE_FRAME_INTERVAL_MS = 16
const LONG_FRAME_INTERVAL_MS = 32
const VERY_LONG_FRAME_INTERVAL_MS = 48
const LONG_TEXT_LENGTH = 4_000
const VERY_LONG_TEXT_LENGTH = 8_000
const GRAPHEME_WINDOW_PADDING = 64
const REDUCED_EFFECTS_QUERY = '(prefers-reduced-motion: reduce), (forced-colors: active)'

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

interface RevealLoopState {
  shown: string
  target: string
  rafId: number | null
  deadlineMs: number | null
  lastCommitMs: number
}

function resolveFrameIntervalMs(totalLength: number): number {
  if (totalLength >= VERY_LONG_TEXT_LENGTH) return VERY_LONG_FRAME_INTERVAL_MS
  if (totalLength >= LONG_TEXT_LENGTH) return LONG_FRAME_INTERVAL_MS
  return BASE_FRAME_INTERVAL_MS
}

function alignToGraphemeEnd(chunk: string, minChars: number): number {
  const probe =
    chunk.length > minChars + GRAPHEME_WINDOW_PADDING
      ? chunk.slice(0, minChars + GRAPHEME_WINDOW_PADDING)
      : chunk
  for (const segment of GRAPHEME_SEGMENTER.segment(probe)) {
    const boundary = segment.index + segment.segment.length
    if (boundary >= minChars) return boundary
  }
  return probe.length
}

function isAnimationPermitted(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.requestAnimationFrame !== 'function') return false
  if (typeof window.matchMedia !== 'function') return false
  if (window.matchMedia(REDUCED_EFFECTS_QUERY).matches) return false
  return typeof document === 'undefined' || !document.hidden
}

function stopScheduledFrame(loop: RevealLoopState): void {
  if (loop.rafId !== null) {
    window.cancelAnimationFrame(loop.rafId)
    loop.rafId = null
  }
  loop.deadlineMs = null
}

function computeNextShownSlice(loop: RevealLoopState, now: number, stepMs: number): string {
  const remainingChars = loop.target.length - loop.shown.length
  loop.deadlineMs ??= now + CATCH_UP_WINDOW_MS
  const remainingMs = Math.max(stepMs, loop.deadlineMs - now)
  const charsToAdvance = Math.max(1, Math.ceil((remainingChars * stepMs) / remainingMs))
  const windowLimit = Math.min(
    loop.target.length,
    loop.shown.length + charsToAdvance + GRAPHEME_WINDOW_PADDING,
  )
  const sample = loop.target.slice(loop.shown.length, windowLimit)
  const alignedLength = alignToGraphemeEnd(sample, charsToAdvance)
  return loop.shown + sample.slice(0, alignedLength)
}

/**
 * 平滑追赶增量流式文本，保证多码点 emoji 等字素簇不被截断；
 * 流结束、内容被替换、页面切后台或系统开启减少动态时立刻呈现完整正文。
 */
export function useStreamingReveal(text: string, streaming: boolean): string {
  const [visibleText, setVisibleText] = useState(() =>
    streaming && isAnimationPermitted() ? '' : text,
  )
  const loopRef = useRef<RevealLoopState>({
    shown: visibleText,
    target: text,
    rafId: null,
    deadlineMs: null,
    lastCommitMs: 0,
  })

  useEffect(() => {
    const media =
      typeof window.matchMedia === 'function' ? window.matchMedia(REDUCED_EFFECTS_QUERY) : null
    const settleOnDegrade = () => {
      if (isAnimationPermitted()) return
      const loop = loopRef.current
      stopScheduledFrame(loop)
      loop.shown = loop.target
      setVisibleText(loop.target)
    }

    media?.addEventListener?.('change', settleOnDegrade)
    document.addEventListener('visibilitychange', settleOnDegrade)
    return () => {
      media?.removeEventListener?.('change', settleOnDegrade)
      document.removeEventListener('visibilitychange', settleOnDegrade)
      stopScheduledFrame(loopRef.current)
    }
  }, [])

  useEffect(() => {
    const loop = loopRef.current
    loop.target = text

    if (!streaming || !isAnimationPermitted() || !text.startsWith(loop.shown)) {
      stopScheduledFrame(loop)
      loop.shown = text
      setVisibleText(text)
      return
    }
    if (loop.shown === text || loop.rafId !== null) return

    const tick = (now: number) => {
      loop.rafId = null
      if (!isAnimationPermitted()) {
        loop.shown = loop.target
        loop.deadlineMs = null
        setVisibleText(loop.target)
        return
      }
      if (loop.shown.length >= loop.target.length) {
        loop.deadlineMs = null
        return
      }
      // 长回答分档降频，减轻高频分片输出对主线程排版与合成的压力。
      const stepMs = resolveFrameIntervalMs(loop.target.length)
      if (loop.lastCommitMs !== 0 && now - loop.lastCommitMs < stepMs - 2) {
        loop.rafId = window.requestAnimationFrame(tick)
        return
      }
      loop.lastCommitMs = now
      loop.shown = computeNextShownSlice(loop, now, stepMs)
      setVisibleText(loop.shown)
      if (loop.shown !== loop.target) {
        loop.rafId = window.requestAnimationFrame(tick)
      } else {
        loop.deadlineMs = null
      }
    }

    loop.rafId = window.requestAnimationFrame(tick)
  }, [text, streaming])

  if (!streaming || !text.startsWith(visibleText)) return text
  return visibleText
}
