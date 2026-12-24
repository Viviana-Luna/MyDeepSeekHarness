/**
 * 应用内玻璃浮层通知栈：运行在 renderer。
 * 当应用处于前台且其他项目/会话产生待提权审批、人工确认、回复完成或运行出错时，
 * 在窗口右上角呈现克制的玻璃通知卡片；支持点击直达目标会话及待提权的就地「允许本次 / 拒绝」。
 */
import { AlertCircle, CheckCircle2, ShieldAlert, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import type { DesktopNotificationTarget } from '../../../../shared/notifications.ts'
import type { QuickApprovalPayload } from './notification-model.ts'
import styles from './InAppNotificationStack.module.css'

/** 应用内单条通知浮层模型。 */
export interface InAppNotificationItem {
  readonly id: string
  readonly tone: 'approval' | 'complete' | 'error'
  readonly title: string
  readonly body: string
  readonly spaceName?: string
  readonly target: DesktopNotificationTarget
  readonly quickApproval?: QuickApprovalPayload
  readonly createdAt: number
}

interface InAppNotificationStackProps {
  readonly items: readonly InAppNotificationItem[]
  readonly busyApprovalId: string | null
  readonly onNavigate: (target: DesktopNotificationTarget, id: string) => void
  readonly onDismiss: (id: string) => void
  readonly onQuickApproval: (item: InAppNotificationItem, decision: 'allow-once' | 'reject') => void
}

function ToastIcon({ tone }: { readonly tone: InAppNotificationItem['tone'] }) {
  if (tone === 'approval') return <ShieldAlert size={15} aria-hidden="true" />
  if (tone === 'error') return <AlertCircle size={15} aria-hidden="true" />
  return <CheckCircle2 size={15} aria-hidden="true" />
}

/** 渲染右上角最多 3 条叠加的应用内液态玻璃通知浮层。 */
export function InAppNotificationStack({
  items,
  busyApprovalId,
  onNavigate,
  onDismiss,
  onQuickApproval,
}: InAppNotificationStackProps) {
  if (items.length === 0) return null

  return createPortal(
    <aside className={styles.stack} aria-label="应用内通知" aria-live="polite">
      {items.map(item => {
        const busy = busyApprovalId === item.id
        const canAllow =
          item.quickApproval !== undefined &&
          (item.quickApproval.kind === 'native' || item.quickApproval.allowOnceOptionId !== null)
        const canReject =
          item.quickApproval !== undefined &&
          (item.quickApproval.kind === 'native' || item.quickApproval.rejectOptionId !== null)
        return (
          <article key={item.id} className={styles.toast} data-tone={item.tone}>
            <div className={styles.head}>
              <span className={styles.icon}>
                <ToastIcon tone={item.tone} />
              </span>
              <button
                type="button"
                className={styles.contentButton}
                onClick={() => onNavigate(item.target, item.id)}
              >
                <span className={styles.titleRow}>
                  <span className={styles.title}>{item.title}</span>
                  {item.spaceName && <span className={styles.spaceTag}>{item.spaceName}</span>}
                </span>
                <p className={styles.body}>{item.body}</p>
              </button>
              <button
                type="button"
                className={styles.closeButton}
                aria-label="关闭通知"
                onClick={() => onDismiss(item.id)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
            <div className={styles.actions}>
              {canReject && (
                <button
                  type="button"
                  className={`${styles.actionBtn} ${styles.rejectBtn}`}
                  disabled={busy}
                  onClick={() => onQuickApproval(item, 'reject')}
                >
                  拒绝
                </button>
              )}
              {canAllow && (
                <button
                  type="button"
                  className={`${styles.actionBtn} ${styles.allowBtn}`}
                  disabled={busy}
                  onClick={() => onQuickApproval(item, 'allow-once')}
                >
                  允许本次
                </button>
              )}
              <button
                type="button"
                className={styles.actionBtn}
                onClick={() => onNavigate(item.target, item.id)}
              >
                前往查看
              </button>
            </div>
          </article>
        )
      })}
    </aside>,
    document.body,
  )
}
