/**
 * 对话轮次目录导航条：在正文边缘展示全部轮次刻度、悬浮预览卡与跨页按需加载跳转。
 * 运行在 renderer；持有滚动/尺寸观察器与 rAF 句柄，在卸载或滚动容器切换时统一清理。
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import {
  normalizeSessionEvents,
  type ConversationProjectionItem,
} from '../../../../shared/session-projection.ts'
import { isRecord } from '../../../../shared/validation.ts'
import styles from './ConversationNavigator.module.css'

interface TurnMark {
  readonly turn: number
  readonly seq: number
  prompt: string
  response: string
}

interface HoveredMark {
  readonly turn: number
  readonly top: number
}

interface RailFades {
  readonly top: boolean
  readonly bottom: boolean
}

const PROMPT_PREVIEW_LIMIT = 50
const RESPONSE_PREVIEW_LIMIT = 120
const ACTIVE_ROW_OFFSET_PX = 64
const MAX_VIRTUAL_REVEAL_ATTEMPTS = 3

function truncatePreview(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim()
  return [...collapsed].slice(0, limit).join('')
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function seedMarksFromOutline(outline: unknown): Map<number, TurnMark> {
  const marks = new Map<number, TurnMark>()
  if (!Array.isArray(outline)) return marks
  for (const entry of outline) {
    if (!isRecord(entry)) continue
    if (!isNonNegativeSafeInt(entry.turn) || !isNonNegativeSafeInt(entry.seq)) continue
    if (typeof entry.prompt !== 'string' || typeof entry.response !== 'string') continue
    marks.set(entry.turn, {
      turn: entry.turn,
      seq: entry.seq,
      prompt: truncatePreview(entry.prompt, PROMPT_PREVIEW_LIMIT),
      response: truncatePreview(entry.response, RESPONSE_PREVIEW_LIMIT),
    })
  }
  return marks
}

function mergeTurnStartEvents(
  marks: Map<number, TurnMark>,
  events: ReturnType<typeof normalizeSessionEvents>,
): void {
  for (const event of events) {
    if (event.type !== 'turn/start' || !isRecord(event.data)) continue
    if (!Number.isSafeInteger(event.data.turn)) continue
    const turn = Number(event.data.turn)
    const existing = marks.get(turn)
    marks.set(turn, {
      turn,
      seq: event.seq,
      prompt: existing?.prompt ?? '',
      response: existing?.response ?? '',
    })
  }
}

function extractAssistantSummaryText(
  item: Extract<ConversationProjectionItem, { readonly type: 'assistant' }>,
): string {
  if (item.blocks === undefined) return item.text
  return item.blocks
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

function buildTurnMarks(
  events: ReturnType<typeof normalizeSessionEvents>,
  items: readonly ConversationProjectionItem[],
  outline: unknown,
): TurnMark[] {
  // outline 仅负责补齐尚未加载的旧轮次，正文与摘要优先取自同一份消息投影。
  const marks = seedMarksFromOutline(outline)
  mergeTurnStartEvents(marks, events)

  const seenPromptTurns = new Set<number>()
  for (const item of items) {
    if (item.turn === null) continue
    const mark = marks.get(item.turn) ?? {
      turn: item.turn,
      seq: item.seq,
      prompt: '',
      response: '',
    }
    if (item.type === 'user' && !seenPromptTurns.has(item.turn)) {
      mark.prompt = truncatePreview(item.text, PROMPT_PREVIEW_LIMIT) || mark.prompt
      seenPromptTurns.add(item.turn)
    }
    if (item.type === 'assistant') {
      const responseText = extractAssistantSummaryText(item)
      if (responseText.trim() !== '') {
        mark.response = truncatePreview(responseText, RESPONSE_PREVIEW_LIMIT)
      }
    }
    marks.set(item.turn, mark)
  }
  return [...marks.values()].toSorted((left, right) => left.turn - right.turn)
}

function locateActiveTurnElement(
  rows: NodeListOf<HTMLElement>,
  thresholdTop: number,
): HTMLElement | undefined {
  if (rows.length === 0) return undefined
  let low = 0
  let high = rows.length - 1
  let best = rows[0]
  while (low <= high) {
    const mid = (low + high) >> 1
    const candidate = rows[mid]!
    if (candidate.getBoundingClientRect().top <= thresholdTop) {
      best = candidate
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return best
}

function resolveRailNavTarget(
  key: string,
  buttons: readonly HTMLButtonElement[],
  currentIndex: number,
): HTMLButtonElement | undefined {
  if (key === 'ArrowDown') return buttons[currentIndex + 1]
  if (key === 'ArrowUp') return buttons[currentIndex - 1]
  if (key === 'Home') return buttons[0]
  if (key === 'End') return buttons.at(-1)
  return undefined
}

function useRailScrollFades(
  railRef: RefObject<HTMLDivElement | null>,
  markCount: number,
): RailFades {
  const [fades, setFades] = useState<RailFades>({ top: false, bottom: false })

  useEffect(() => {
    const container = railRef.current
    if (container === null) return
    const syncFades = () => {
      setFades({
        top: container.scrollTop > 1,
        bottom: container.scrollTop + container.clientHeight < container.scrollHeight - 1,
      })
    }
    syncFades()
    container.addEventListener('scroll', syncFades, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncFades)
    observer?.observe(container)
    return () => {
      container.removeEventListener('scroll', syncFades)
      observer?.disconnect()
    }
  }, [railRef, markCount])

  return fades
}

function useActiveTurnTracker(options: {
  readonly scrollRef: RefObject<HTMLElement | null>
  readonly isAtBottom: boolean
  readonly lastTurn: number | undefined
  readonly onActiveChange: (turn: number | null) => void
}): void {
  const { scrollRef, isAtBottom, lastTurn, onActiveChange } = options
  const isAtBottomRef = useRef(isAtBottom)
  isAtBottomRef.current = isAtBottom
  const lastTurnRef = useRef(lastTurn)
  lastTurnRef.current = lastTurn
  const onActiveChangeRef = useRef(onActiveChange)
  onActiveChangeRef.current = onActiveChange

  useEffect(() => {
    const viewport = scrollRef.current
    if (viewport === null) return
    let rafHandle = 0
    const measureActiveTurn = () => {
      cancelAnimationFrame(rafHandle)
      rafHandle = requestAnimationFrame(() => {
        const rows = viewport.querySelectorAll<HTMLElement>('[data-conversation-turn]')
        if (isAtBottomRef.current) {
          const tailRow = rows.length > 0 ? rows[rows.length - 1] : undefined
          onActiveChangeRef.current(
            Number(tailRow?.dataset.conversationTurn ?? lastTurnRef.current),
          )
          return
        }
        const thresholdTop = viewport.getBoundingClientRect().top + ACTIVE_ROW_OFFSET_PX
        const activeRow = locateActiveTurnElement(rows, thresholdTop)
        onActiveChangeRef.current(
          activeRow === undefined ? null : Number(activeRow.dataset.conversationTurn),
        )
      })
    }
    measureActiveTurn()
    viewport.addEventListener('scroll', measureActiveTurn, { passive: true })
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measureActiveTurn)
    observer?.observe(viewport)
    const listElement = viewport.querySelector('ol')
    if (listElement !== null) observer?.observe(listElement)
    return () => {
      cancelAnimationFrame(rafHandle)
      viewport.removeEventListener('scroll', measureActiveTurn)
      observer?.disconnect()
    }
  }, [scrollRef])

  useEffect(() => {
    if (isAtBottom && lastTurn !== undefined) {
      onActiveChange(lastTurn)
    }
  }, [isAtBottom, lastTurn, onActiveChange])
}

interface TurnJumpOptions {
  readonly pending: TurnMark | null
  readonly firstSeq: number
  readonly items: readonly ConversationProjectionItem[]
  readonly loadingOlder: boolean
  readonly hasMore: boolean
  readonly scrollRef: RefObject<HTMLElement | null>
  readonly revealAttemptsRef: RefObject<{ readonly turn: number; readonly count: number } | null>
  readonly onLoadOlder: () => Promise<boolean>
  readonly onJump: (element: HTMLElement) => void
  readonly onRevealTurn: ((turn: number) => boolean) | undefined
  readonly onSelectActive: (turn: number) => void
  readonly onClearPending: () => void
  readonly onNotice: (message: string) => void
}

function useTurnJumpCoordinator(options: TurnJumpOptions): void {
  const {
    pending,
    firstSeq,
    items,
    loadingOlder,
    hasMore,
    scrollRef,
    revealAttemptsRef,
    onLoadOlder,
    onJump,
    onRevealTurn,
    onSelectActive,
    onClearPending,
    onNotice,
  } = options

  const [revision, setRevision] = useState(0)
  const inFlightRef = useRef(false)
  const mountedRef = useRef(true)
  const pendingRef = useRef(pending)
  pendingRef.current = pending

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (pending === null || inFlightRef.current || loadingOlder) return

    const selector = `[data-conversation-turn="${String(pending.turn)}"]`
    const targetRow = scrollRef.current?.querySelector<HTMLElement>(selector) ?? null

    if (targetRow !== null && firstSeq <= pending.seq) {
      revealAttemptsRef.current = null
      onJump(targetRow)
      onSelectActive(pending.turn)
      onClearPending()
      return
    }

    // 目标轮次被虚拟列表回收时先滚动挂载，最多收敛 3 次动态行高以对齐目标。
    const attempts =
      revealAttemptsRef.current?.turn === pending.turn ? revealAttemptsRef.current.count : 0
    if (
      targetRow === null &&
      firstSeq <= pending.seq &&
      attempts < MAX_VIRTUAL_REVEAL_ATTEMPTS &&
      onRevealTurn?.(pending.turn) === true
    ) {
      revealAttemptsRef.current = { turn: pending.turn, count: attempts + 1 }
      setRevision(current => current + 1)
      return
    }

    if (!hasMore || firstSeq <= pending.seq) {
      revealAttemptsRef.current = null
      onNotice('这一轮暂无可显示的消息。')
      onClearPending()
      return
    }

    inFlightRef.current = true
    void onLoadOlder().then(
      loaded => {
        if (!mountedRef.current) return
        inFlightRef.current = false
        if (!loaded && pendingRef.current === pending) {
          onNotice('未能加载这一轮，请重试。')
          onClearPending()
        }
        setRevision(current => current + 1)
      },
      () => {
        if (!mountedRef.current) return
        inFlightRef.current = false
        onNotice('未能加载这一轮，请重试。')
        onClearPending()
      },
    )
  }, [
    pending,
    revision,
    firstSeq,
    items,
    loadingOlder,
    hasMore,
    scrollRef,
    revealAttemptsRef,
    onLoadOlder,
    onJump,
    onRevealTurn,
    onSelectActive,
    onClearPending,
    onNotice,
  ])
}

function TurnPreviewTooltip({
  previewId,
  mark,
  hoveredTop,
  isLocating,
}: {
  readonly previewId: string
  readonly mark: TurnMark
  readonly hoveredTop: number
  readonly isLocating: boolean
}) {
  return (
    <div
      id={previewId}
      className={styles.preview}
      role="tooltip"
      style={{
        top: `clamp(0px, ${String(hoveredTop - 36)}px, max(0px, 100% - 108px))`,
      }}
    >
      <span>
        第 {mark.turn} 轮{isLocating ? ' · 正在定位…' : ''}
      </span>
      <strong>{mark.prompt || '本轮没有文字提问'}</strong>
      <p>{mark.response || '暂无回复摘要'}</p>
    </div>
  )
}

function NavigatorMarkButton({
  mark,
  isActive,
  isShowingPreview,
  isPending,
  isUnloaded,
  previewId,
  onSyncHover,
  onClearHover,
  onSelect,
  onKeyDown,
}: {
  readonly mark: TurnMark
  readonly isActive: boolean
  readonly isShowingPreview: boolean
  readonly isPending: boolean
  readonly isUnloaded: boolean
  readonly previewId: string
  readonly onSyncHover: (target: HTMLButtonElement) => void
  readonly onClearHover: () => void
  readonly onSelect: () => void
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
}) {
  const ariaLabel = mark.prompt
    ? `跳转到第 ${String(mark.turn)} 轮：${mark.prompt}`
    : `跳转到第 ${String(mark.turn)} 轮`

  return (
    <button
      className={styles.mark}
      type="button"
      aria-label={ariaLabel}
      aria-current={isActive ? 'step' : undefined}
      aria-describedby={isShowingPreview ? previewId : undefined}
      aria-busy={isPending}
      data-unloaded={isUnloaded}
      onMouseEnter={event => onSyncHover(event.currentTarget)}
      onFocus={event => onSyncHover(event.currentTarget)}
      onBlur={onClearHover}
      onClick={onSelect}
      onKeyDown={onKeyDown}
    />
  )
}

function useActiveMarkScrollIntoView(
  railRef: RefObject<HTMLDivElement | null>,
  activeTurn: number | null,
): void {
  useEffect(() => {
    const container = railRef.current
    const currentButton = container?.querySelector<HTMLElement>('[aria-current="step"]') ?? null
    if (container === null || currentButton === null) return
    if (currentButton.offsetTop < container.scrollTop) {
      container.scrollTop = currentButton.offsetTop
    } else if (
      currentButton.offsetTop + currentButton.offsetHeight >
      container.scrollTop + container.clientHeight
    ) {
      container.scrollTop =
        currentButton.offsetTop + currentButton.offsetHeight - container.clientHeight
    }
  }, [activeTurn, railRef])
}

/** 渲染右侧对话轮次导航刻度，支持预览悬浮卡、键盘导航与跨历史页定位跳转。 */
export function ConversationNavigator({
  history,
  normalizedEvents,
  items,
  outline,
  scrollRef,
  isAtBottom,
  hasMore,
  loadingOlder,
  onLoadOlder,
  onJump,
  onRevealTurn,
}: {
  history: unknown
  normalizedEvents?: ReturnType<typeof normalizeSessionEvents>
  items: readonly ConversationProjectionItem[]
  outline: unknown
  scrollRef: RefObject<HTMLElement | null>
  isAtBottom: boolean
  hasMore: boolean
  loadingOlder: boolean
  onLoadOlder: () => Promise<boolean>
  onJump: (element: HTMLElement) => void
  onRevealTurn?: ((turn: number) => boolean) | undefined
}) {
  const normalizedHistory = useMemo(
    () => normalizedEvents ?? normalizeSessionEvents(history),
    [history, normalizedEvents],
  )
  const marks = useMemo(
    () => buildTurnMarks(normalizedHistory, items, outline),
    [normalizedHistory, items, outline],
  )

  const [activeTurn, setActiveTurn] = useState<number | null>(null)
  const [hovered, setHovered] = useState<HoveredMark | null>(null)
  const [pendingMark, setPendingMark] = useState<TurnMark | null>(null)
  const [notice, setNotice] = useState('')
  const railRef = useRef<HTMLDivElement>(null)
  const revealAttemptsRef = useRef<{ readonly turn: number; readonly count: number } | null>(null)
  const previewId = useId()

  const firstSeq = normalizedHistory[0]?.seq ?? Infinity
  const fades = useRailScrollFades(railRef, marks.length)

  useActiveTurnTracker({
    scrollRef,
    isAtBottom,
    lastTurn: marks.at(-1)?.turn,
    onActiveChange: setActiveTurn,
  })

  useActiveMarkScrollIntoView(railRef, activeTurn)

  const clearPendingMark = useCallback(() => {
    setPendingMark(null)
  }, [])

  useTurnJumpCoordinator({
    pending: pendingMark,
    firstSeq,
    items,
    loadingOlder,
    hasMore,
    scrollRef,
    revealAttemptsRef,
    onLoadOlder,
    onJump,
    onRevealTurn,
    onSelectActive: setActiveTurn,
    onClearPending: clearPendingMark,
    onNotice: setNotice,
  })

  if (marks.length === 0) return null

  const previewMark = marks.find(mark => mark.turn === hovered?.turn)

  const handleMarkKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Escape') {
      setHovered(null)
      setPendingMark(null)
      return
    }
    const buttons = [...(railRef.current?.querySelectorAll('button') ?? [])]
    const nextTarget = resolveRailNavTarget(
      event.key,
      buttons,
      buttons.indexOf(event.currentTarget),
    )
    if (nextTarget !== undefined) {
      event.preventDefault()
      nextTarget.focus()
    }
  }

  return (
    <nav
      className={styles.navigator}
      aria-label="对话轮次导航"
      onMouseLeave={() => setHovered(null)}
    >
      <div
        className={styles.rail}
        ref={railRef}
        data-fade-top={fades.top}
        data-fade-bottom={fades.bottom}
        onScroll={() => setHovered(null)}
      >
        {marks.map(mark => (
          <NavigatorMarkButton
            key={mark.turn}
            mark={mark}
            isActive={activeTurn === mark.turn}
            isShowingPreview={previewMark?.turn === mark.turn}
            isPending={pendingMark?.turn === mark.turn}
            isUnloaded={mark.seq < firstSeq}
            previewId={previewId}
            onSyncHover={target => {
              setHovered({
                turn: mark.turn,
                top: target.offsetTop - (railRef.current?.scrollTop ?? 0),
              })
            }}
            onClearHover={() => setHovered(null)}
            onSelect={() => {
              revealAttemptsRef.current = null
              setNotice('')
              setPendingMark(mark)
            }}
            onKeyDown={handleMarkKeyDown}
          />
        ))}
      </div>
      {previewMark !== undefined && (
        <TurnPreviewTooltip
          previewId={previewId}
          mark={previewMark}
          hoveredTop={hovered?.top ?? 0}
          isLocating={pendingMark?.turn === previewMark.turn}
        />
      )}
      {notice !== '' && (
        <span className={styles.notice} role="status">
          {notice}
        </span>
      )}
    </nav>
  )
}
