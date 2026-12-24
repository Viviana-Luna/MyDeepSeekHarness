/**
 * ACP 会话左侧轮次刻度导航：完全复用原生 `ConversationNavigator.module.css` 视觉样式，
 * 展示轮次刻度条、悬停/聚焦摘要预览卡、键盘方向键浏览以及虚拟列表精准定位跳转。
 * 运行在 renderer；仅维护悬停、活跃轮次与滚动监听，卸载时自动释放观察器与动画帧。
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import styles from '../conversation/ConversationNavigator.module.css'
import type { AcpTurnMark } from './acp-turn-nav.ts'

function findActiveTurnRow(
  rows: NodeListOf<HTMLElement>,
  thresholdTop: number,
): HTMLElement | undefined {
  if (rows.length === 0) return undefined
  let low = 0
  let high = rows.length - 1
  let current = rows[0]
  while (low <= high) {
    const mid = (low + high) >> 1
    const row = rows[mid]!
    if (row.getBoundingClientRect().top <= thresholdTop) {
      current = row
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return current
}

function useActiveTurnTracking(options: {
  readonly scrollRef: RefObject<HTMLElement | null>
  readonly isAtBottom: boolean
  readonly lastTurn: number | undefined
}) {
  const { scrollRef, isAtBottom, lastTurn } = options
  const [active, setActive] = useState<number | null>(lastTurn ?? null)
  const isAtBottomRef = useRef(isAtBottom)
  isAtBottomRef.current = isAtBottom
  const lastTurnRef = useRef(lastTurn)
  lastTurnRef.current = lastTurn

  useEffect(() => {
    const port = scrollRef.current
    if (port === null) return
    let frame = 0
    const update = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const rows = port.querySelectorAll<HTMLElement>('[data-conversation-turn]')
        if (isAtBottomRef.current) {
          const tail = rows.length > 0 ? rows[rows.length - 1] : undefined
          const tailTurn = tail?.dataset.conversationTurn
          setActive(tailTurn !== undefined ? Number(tailTurn) : (lastTurnRef.current ?? null))
          return
        }
        const line = port.getBoundingClientRect().top + 64
        const current = findActiveTurnRow(rows, line)
        setActive(current === undefined ? null : Number(current.dataset.conversationTurn))
      })
    }
    update()
    port.addEventListener('scroll', update, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(port)
    const list = port.querySelector('ol')
    if (list !== null) observer?.observe(list)
    return () => {
      cancelAnimationFrame(frame)
      port.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [scrollRef])

  useEffect(() => {
    if (isAtBottom && lastTurn !== undefined) setActive(lastTurn)
  }, [isAtBottom, lastTurn])

  return [active, setActive] as const
}

function useRailEdgeFades(
  railRef: RefObject<HTMLDivElement | null>,
  markCount: number,
  activeTurn: number | null,
) {
  const [fades, setFades] = useState({ top: false, bottom: false })
  useEffect(() => {
    const container = railRef.current
    if (container === null) return
    const update = () => {
      setFades({
        top: container.scrollTop > 1,
        bottom: container.scrollTop + container.clientHeight < container.scrollHeight - 1,
      })
    }
    update()
    container.addEventListener('scroll', update, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(container)
    return () => {
      container.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [markCount, railRef])

  useEffect(() => {
    const container = railRef.current
    const mark = container?.querySelector<HTMLElement>('[aria-current="step"]')
    if (container === null || mark === undefined || mark === null) return
    if (mark.offsetTop < container.scrollTop) container.scrollTop = mark.offsetTop
    else if (mark.offsetTop + mark.offsetHeight > container.scrollTop + container.clientHeight) {
      container.scrollTop = mark.offsetTop + mark.offsetHeight - container.clientHeight
    }
  }, [activeTurn, railRef])

  return fades
}

function handleMarkKeyDown(
  event: KeyboardEvent<HTMLButtonElement>,
  rail: HTMLDivElement | null,
  onClear: () => void,
): void {
  const buttons = [...(rail?.querySelectorAll('button') ?? [])]
  const index = buttons.indexOf(event.currentTarget)
  let next: HTMLButtonElement | undefined
  if (event.key === 'ArrowDown') next = buttons[index + 1]
  else if (event.key === 'ArrowUp') next = buttons[index - 1]
  else if (event.key === 'Home') next = buttons[0]
  else if (event.key === 'End') next = buttons.at(-1)
  if (next !== undefined) {
    event.preventDefault()
    next.focus()
  }
  if (event.key === 'Escape') onClear()
}

/** 渲染 ACP 对话内容区左侧的轮次刻度导航与悬停摘要预览卡。 */
export function AcpConversationNavigator({
  marks,
  scrollRef,
  isAtBottom,
  running,
  onJump,
  onRevealTurn,
}: {
  readonly marks: readonly AcpTurnMark[]
  readonly scrollRef: RefObject<HTMLElement | null>
  readonly isAtBottom: boolean
  readonly running: boolean
  readonly onJump: (element: HTMLElement) => void
  readonly onRevealTurn?: ((turn: number) => boolean) | undefined
}) {
  const lastTurn = marks.at(-1)?.turn
  const [active, setActive] = useActiveTurnTracking({ scrollRef, isAtBottom, lastTurn })
  const [hovered, setHovered] = useState<{ readonly turn: number; readonly top: number } | null>(
    null,
  )
  const [pendingTurn, setPendingTurn] = useState<number | null>(null)
  const [revealTick, setRevealTick] = useState(0)
  const revealAttemptsRef = useRef<{ readonly turn: number; readonly count: number } | null>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const previewId = useId()
  const fades = useRailEdgeFades(railRef, marks.length, active)

  useEffect(() => {
    if (pendingTurn === null) return
    const target = scrollRef.current?.querySelector<HTMLElement>(
      `[data-conversation-turn="${String(pendingTurn)}"]`,
    )
    if (target) {
      revealAttemptsRef.current = null
      onJump(target)
      setActive(pendingTurn)
      setPendingTurn(null)
      return
    }
    // 目标轮次被虚拟列表移出 DOM 时，先经 onRevealTurn 滚动挂载，最多收敛 3 次再对齐。
    const currentAttempts =
      revealAttemptsRef.current?.turn === pendingTurn ? revealAttemptsRef.current.count : 0
    if (currentAttempts < 3 && onRevealTurn?.(pendingTurn) === true) {
      revealAttemptsRef.current = { turn: pendingTurn, count: currentAttempts + 1 }
      const frame = requestAnimationFrame(() => setRevealTick(value => value + 1))
      return () => cancelAnimationFrame(frame)
    }
    revealAttemptsRef.current = null
    setPendingTurn(null)
    return undefined
  }, [onJump, onRevealTurn, pendingTurn, revealTick, scrollRef, setActive])

  if (marks.length === 0) return null
  const shown = marks.find(mark => mark.turn === hovered?.turn)
  const shownIsLatestRunning = running && shown !== undefined && shown.turn === lastTurn

  return (
    <nav
      className={styles.navigator}
      aria-label="对话轮次导航"
      onMouseLeave={() => {
        setHovered(null)
      }}
    >
      <div
        className={styles.rail}
        ref={railRef}
        data-fade-top={fades.top}
        data-fade-bottom={fades.bottom}
        onScroll={() => {
          setHovered(null)
        }}
      >
        {marks.map(mark => (
          <button
            className={styles.mark}
            key={mark.turn}
            type="button"
            aria-label={`跳转到第 ${String(mark.turn)} 轮${mark.prompt ? `：${mark.prompt}` : ''}`}
            aria-current={active === mark.turn ? 'step' : undefined}
            aria-describedby={shown?.turn === mark.turn ? previewId : undefined}
            aria-busy={pendingTurn === mark.turn}
            onMouseEnter={event => {
              setHovered({
                turn: mark.turn,
                top: event.currentTarget.offsetTop - (railRef.current?.scrollTop ?? 0),
              })
            }}
            onFocus={event => {
              setHovered({
                turn: mark.turn,
                top: event.currentTarget.offsetTop - (railRef.current?.scrollTop ?? 0),
              })
            }}
            onBlur={() => {
              setHovered(null)
            }}
            onClick={() => {
              revealAttemptsRef.current = null
              setPendingTurn(mark.turn)
            }}
            onKeyDown={event => {
              handleMarkKeyDown(event, railRef.current, () => {
                setHovered(null)
                setPendingTurn(null)
              })
            }}
          />
        ))}
      </div>
      {shown && (
        <div
          id={previewId}
          className={styles.preview}
          role="tooltip"
          style={{
            top: `clamp(0px, ${String((hovered?.top ?? 0) - 36)}px, max(0px, 100% - 108px))`,
          }}
        >
          <span>
            第 {shown.turn} 轮{pendingTurn === shown.turn ? ' · 正在定位…' : ''}
          </span>
          <strong>{shown.prompt || '本轮没有文字提问'}</strong>
          <p>{shown.response || (shownIsLatestRunning ? '正在生成回复…' : '暂无回复摘要')}</p>
        </div>
      )}
    </nav>
  )
}
