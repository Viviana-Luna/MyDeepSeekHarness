/** 平滑显示已收到的对话分片；不修改 Session 数据，卸载时取消动画帧。 */
import { useEffect, useRef, useState } from 'react'

const REVEAL_WINDOW_MS = 180
const FRAME_MS = 16
const LONG_TEXT_FRAME_MS = 32
const VERY_LONG_TEXT_FRAME_MS = 48
const LONG_TEXT_THRESHOLD = 4_000
const VERY_LONG_TEXT_THRESHOLD = 8_000
const GRAPHEME_LOOKAHEAD = 64
const REDUCED_EFFECTS = '(prefers-reduced-motion: reduce), (forced-colors: active)'
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function resolveStepMs(totalLength: number): number {
  if (totalLength >= VERY_LONG_TEXT_THRESHOLD) return VERY_LONG_TEXT_FRAME_MS
  if (totalLength >= LONG_TEXT_THRESHOLD) return LONG_TEXT_FRAME_MS
  return FRAME_MS
}

function nextBoundary(text: string, desired: number): number {
  const sample =
    text.length > desired + GRAPHEME_LOOKAHEAD ? text.slice(0, desired + GRAPHEME_LOOKAHEAD) : text
  for (const part of segmenter.segment(sample)) {
    const end = part.index + part.segment.length
    if (end >= desired) return end
  }
  return sample.length
}

function canAnimate(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.requestAnimationFrame === 'function' &&
    typeof window.matchMedia === 'function' &&
    !window.matchMedia(REDUCED_EFFECTS).matches &&
    (typeof document === 'undefined' || !document.hidden)
  )
}

/** 对增量内容在短时间内平滑追赶；结束、替换、页面隐藏或系统减少动态时立即显示完整内容。 */
export function useStreamingReveal(text: string, streaming: boolean): string {
  const [visible, setVisible] = useState(() => (streaming && canAnimate() ? '' : text))
  const shown = useRef(visible)
  const target = useRef(text)
  const frame = useRef<number | null>(null)
  const deadline = useRef<number | null>(null)
  const lastEmitAt = useRef(0)
  const cancel = () => {
    if (frame.current !== null) window.cancelAnimationFrame(frame.current)
    frame.current = null
    deadline.current = null
  }

  useEffect(() => {
    const media =
      typeof window.matchMedia === 'function' ? window.matchMedia(REDUCED_EFFECTS) : null
    const settleImmediately = () => {
      if (canAnimate()) return
      cancel()
      shown.current = target.current
      setVisible(target.current)
    }
    media?.addEventListener?.('change', settleImmediately)
    document.addEventListener('visibilitychange', settleImmediately)
    return () => {
      media?.removeEventListener?.('change', settleImmediately)
      document.removeEventListener('visibilitychange', settleImmediately)
      cancel()
    }
  }, [])

  useEffect(() => {
    target.current = text
    if (!streaming || !canAnimate() || !text.startsWith(shown.current)) {
      cancel()
      shown.current = text
      setVisible(text)
      return
    }
    if (shown.current === text || frame.current !== null) return
    const advance = (now: number) => {
      frame.current = null
      if (!canAnimate()) {
        shown.current = target.current
        setVisible(target.current)
        deadline.current = null
        return
      }
      const remainingLength = target.current.length - shown.current.length
      if (remainingLength <= 0) {
        deadline.current = null
        return
      }
      // 长回答分档降频，降低高频分片场景下主线程重排压力。
      const minStepMs = resolveStepMs(target.current.length)
      if (lastEmitAt.current !== 0 && now - lastEmitAt.current < minStepMs - 2) {
        frame.current = window.requestAnimationFrame(advance)
        return
      }
      lastEmitAt.current = now
      deadline.current ??= now + REVEAL_WINDOW_MS
      const remainingTime = Math.max(minStepMs, deadline.current - now)
      const desired = Math.max(1, Math.ceil((remainingLength * minStepMs) / remainingTime))
      const sliceEnd = Math.min(
        target.current.length,
        shown.current.length + desired + GRAPHEME_LOOKAHEAD,
      )
      const windowSlice = target.current.slice(shown.current.length, sliceEnd)
      shown.current += windowSlice.slice(0, nextBoundary(windowSlice, desired))
      setVisible(shown.current)
      if (shown.current !== target.current) frame.current = window.requestAnimationFrame(advance)
      else deadline.current = null
    }
    frame.current = window.requestAnimationFrame(advance)
  }, [text, streaming])

  return !streaming || !text.startsWith(visible) ? text : visible
}
