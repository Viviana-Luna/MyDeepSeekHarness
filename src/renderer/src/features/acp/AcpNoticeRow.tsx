/**
 * ACP 会话时间轴提示与失败行组件：渲染普通信息、鉴权失效恢复卡以及最新错误轮次的一键重试按钮。
 * 运行在 renderer；仅维护单行重试提交中状态，无外部副作用。
 */
import { RotateCw } from 'lucide-react'
import { memo, useState } from 'react'
import convStyles from '../conversation/ConversationView.module.css'
import { SettingsButton } from '../settings/SettingsPrimitives.tsx'
import { AcpAuthNoticeCard } from './AcpAuthActions.tsx'
import { isAcpAuthErrorMessage, type AcpTimelineItem } from './acp-types.ts'

type AcpNoticeItem = Extract<AcpTimelineItem, { kind: 'notice' }>

/** ACP 提示行属性。 */
export interface AcpNoticeRowProps {
  readonly virtualKey: string
  readonly turn?: number | undefined
  readonly item: AcpNoticeItem
  readonly sessionId?: string | null | undefined
  readonly profileId?: string | null | undefined
  readonly canRetryError?: boolean | undefined
  readonly onRetryLastTurn?: (() => Promise<boolean> | void) | undefined
}

/** 渲染单条 ACP 信息或错误通知行，并在最新失败轮次挂载 UI 库“重试”按钮。 */
export const AcpNoticeRow = memo(function AcpNoticeRow({
  virtualKey,
  turn,
  item,
  sessionId,
  profileId,
  canRetryError = false,
  onRetryLastTurn,
}: AcpNoticeRowProps) {
  const [retrying, setRetrying] = useState(false)
  const triggerRetry = () => {
    if (!onRetryLastTurn || retrying) return
    setRetrying(true)
    void Promise.resolve(onRetryLastTurn()).finally(() => setRetrying(false))
  }
  const needsAuth =
    item.authRequired === true || (item.tone === 'error' && isAcpAuthErrorMessage(item.text))
  if (needsAuth) {
    return (
      <li
        className={convStyles.eventRow}
        data-virtual-key={virtualKey}
        data-conversation-turn={turn}
        data-row-status="settled"
      >
        <AcpAuthNoticeCard
          text={item.text}
          createdAt={item.createdAt}
          sessionId={sessionId}
          profileId={profileId}
          onRetryLastTurn={canRetryError ? onRetryLastTurn : undefined}
        />
      </li>
    )
  }
  const showRetry = item.tone === 'error' && canRetryError && onRetryLastTurn !== undefined
  return (
    <li
      className={convStyles.eventRow}
      data-virtual-key={virtualKey}
      data-conversation-turn={turn}
      data-row-status="settled"
    >
      <div
        className={
          item.tone === 'error'
            ? `acp-notice acp-notice--error${showRetry ? ' acp-notice--retryable' : ''}`
            : 'acp-notice acp-notice--info'
        }
      >
        <span className="acp-notice__text">{item.text}</span>
        {showRetry && (
          <SettingsButton
            variant="subtle"
            size="sm"
            icon={<RotateCw size={13} aria-hidden="true" />}
            loading={retrying}
            title="模型或网络恢复后直接重发上一条消息"
            onClick={triggerRetry}
          >
            重试
          </SettingsButton>
        )}
      </div>
    </li>
  )
})
