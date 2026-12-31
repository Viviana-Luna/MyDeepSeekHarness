/**
 * 折叠摘要逐字显现组件：在实时流式更新时按字素簇为新增字符播放交错入场动效，
 * 同时通过 `.visually-hidden` 为辅助技术保留完整原始文本。
 * 运行在 renderer；仅持有前一次文本的本地 ref，不产生外部副作用。
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import styles from './AnimatedSummary.module.css'

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const MAX_ANIMATED_GRAPHEMES = 120
const STAGGER_STEP_MS = 14
const MAX_STAGGER_DELAY_MS = 420

interface SplitGraphemesResult {
  readonly leading: readonly string[]
  readonly tail: string
}

function splitLeadingGraphemes(text: string): SplitGraphemesResult {
  const leading: string[] = []
  let consumedEnd = 0
  for (const part of GRAPHEME_SEGMENTER.segment(text)) {
    if (leading.length === MAX_ANIMATED_GRAPHEMES) break
    leading.push(part.segment)
    consumedEnd = part.index + part.segment.length
  }
  return { leading, tail: text.slice(consumedEnd) }
}

function measureSharedPrefix(previous: readonly string[], current: readonly string[]): number {
  const limit = Math.min(previous.length, current.length)
  let shared = 0
  while (shared < limit && previous[shared] === current[shared]) {
    shared += 1
  }
  return shared
}

function AnimatedGlyph({
  glyph,
  shouldEnter,
  delayMs,
}: {
  readonly glyph: string
  readonly shouldEnter: boolean
  readonly delayMs: number
}) {
  // 仅在字符首次挂载时锁存动画标记与延迟，避免后续父级重渲染反复重播旧字符动效。
  const [animateOnMount] = useState(shouldEnter)
  const [mountDelayMs] = useState(delayMs)
  return (
    <span
      className={animateOnMount ? styles.glyph : undefined}
      style={{ '--glyph-delay': `${String(mountDelayMs)}ms` } as CSSProperties}
    >
      {glyph}
    </span>
  )
}

/**
 * 渲染对话折叠摘要：活跃态仅对新增或变更的字素播放入场动效，
 * 非活跃或历史摘要直接返回纯文本以控制 DOM 节点数量。
 */
export function AnimatedSummary({ text, active }: { text: string; active: boolean }) {
  const lastActiveTextRef = useRef<string | null>(null)
  const previousText = lastActiveTextRef.current
  const shouldAnimateNew = previousText === null ? active : previousText !== text

  useEffect(() => {
    lastActiveTextRef.current = active ? text : null
  }, [active, text])

  if (!active) return <>{text}</>

  const { leading, tail } = splitLeadingGraphemes(text)
  const previousLeading = previousText === null ? [] : splitLeadingGraphemes(previousText).leading
  const sharedCount = measureSharedPrefix(previousLeading, leading)

  return (
    <>
      <span className="visually-hidden">{text}</span>
      <span aria-hidden="true" data-animated-summary="true">
        {leading.map((glyph, index) => {
          const offset = Math.max(0, index - sharedCount)
          const delayMs = Math.min(offset * STAGGER_STEP_MS, MAX_STAGGER_DELAY_MS)
          return (
            <AnimatedGlyph
              key={`${String(index)}:${glyph}`}
              glyph={glyph}
              shouldEnter={shouldAnimateNew && index >= sharedCount}
              delayMs={delayMs}
            />
          )
        })}
        {tail}
      </span>
    </>
  )
}
