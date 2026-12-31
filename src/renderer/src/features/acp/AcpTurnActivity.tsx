/**
 * ACP 运行中底部活动状态行：以温和的玻璃光学微珠、慢速柔光切面、轮换趣味加载文案与已工作秒数计时呈现等待态，
 * 上方已有活跃思考或工具步骤时隐藏左侧独立微珠并收敛为柔和微光玻璃胶囊，避免与上方运行动画重复。
 * 运行在 renderer；持有 1 秒周期计时器与页面可见性监听，停止或卸载时自动清理。
 */
import { useEffect, useRef, useState } from 'react'
import { CrossfadeText } from '../conversation/CrossfadeText.tsx'
import convStyles from '../conversation/ConversationView.module.css'
import { useRotatingLoadingQuip } from '../conversation/loading-quips.ts'
import { OpticalPulse } from '../conversation/OpticalPulse.tsx'

/** ACP 运行中底部活动状态行；上方已有活跃思考或工具步骤时收起左侧微珠，只保留温润光学玻璃胶囊与计时。 */
export function AcpTurnActivity({
  running,
  waitingPermission,
  hasActiveStep = false,
  visible,
}: {
  readonly running: boolean
  readonly waitingPermission: boolean
  readonly hasActiveStep?: boolean
  readonly visible: boolean
}) {
  const quip = useRotatingLoadingQuip(running && visible && !waitingPermission)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  // 跨可见性切换保留本轮起始时间，切走工作标签再切回时延续真实耗时而非归零重计。
  const startedAtRef = useRef<number | null>(null)

  useEffect(() => {
    if (!running) {
      startedAtRef.current = null
      setElapsedSeconds(0)
      return
    }
    if (startedAtRef.current === null) {
      startedAtRef.current = Date.now()
      setElapsedSeconds(0)
    }
    if (!visible) return
    const tick = () => {
      if (document.hidden || startedAtRef.current === null) return
      setElapsedSeconds(Math.floor((Date.now() - startedAtRef.current) / 1_000))
    }
    tick()
    const timer = window.setInterval(tick, 1_000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [running, visible])

  if (!running) return null
  const label = waitingPermission ? '等待权限确认…' : quip
  const tone = waitingPermission ? 'warning' : 'neutral'
  const subtle = hasActiveStep
  return (
    <li
      className={
        subtle ? `${convStyles.eventRow} ${convStyles.replyActivityRow}` : convStyles.eventRow
      }
    >
      <span
        className={convStyles.replyActivity}
        data-subtle={subtle ? 'true' : undefined}
        data-tone={waitingPermission ? 'warning' : undefined}
        role="status"
        aria-live="polite"
      >
        {!subtle && <OpticalPulse tone={tone} />}
        <span className="visually-hidden">{label}</span>
        <CrossfadeText text={label} className={convStyles.replyText} dataLoadingQuip />
        {elapsedSeconds >= 1 && <span className="acp-elapsed">· 已工作 {elapsedSeconds} 秒</span>}
      </span>
    </li>
  )
}
