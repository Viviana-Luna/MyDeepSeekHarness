/**
 * 应用内液态玻璃通知栈：运行在 renderer。
 * 基于 `my-liquid-glass-ui` 的 `GlassToaster` 与 `GlassToast` 重构，对齐 MyHoney 的顶部停靠、
 * 多条堆叠点击展开（收起 / 清空）与角落关闭交互，同时完整保留 MyDSH 后台会话的点击直达与
 * 就地「允许本次 / 拒绝」审批动作；卸载时清理受控同步队列中的残留条目。
 */
import { AlertCircle, CheckCircle2, ShieldAlert } from 'lucide-react'
import {
  createToaster,
  GlassToast,
  GlassToastAction,
  GlassToastClose,
  GlassToastDescription,
  GlassToaster,
  GlassToastTitle,
  useGlassConfig,
  type GlassOptics,
  type ToastData,
} from 'my-liquid-glass-ui'
import {
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type MouseEvent,
  type ReactNode,
} from 'react'
import {
  DEFAULT_DESKTOP_TOAST_POSITION,
  type DesktopToastPosition,
} from '../../../../shared/appearance.ts'
import type { DesktopNotificationTarget } from '../../../../shared/notifications.ts'
import {
  inAppToaster,
  parseSessionNotificationToastData,
  pushSessionNotificationToast,
  type InAppNotificationItem,
  type InAppNotificationTone,
  type InAppToaster,
} from './in-app-toast.ts'
import styles from './InAppNotificationStack.module.css'

export type { InAppNotificationItem, InAppNotificationTone } from './in-app-toast.ts'

/** 顶部系统栏（8px 边距 + 32px 标签行 + 8px 浮岛间距）下方的安全停靠偏移，避开红绿灯与窗口三键。 */
const TOAST_OFFSET = Object.freeze({ x: 16, y: 48 })
const MAX_VISIBLE_TOASTS = 3
const TOASTER_LABELS = Object.freeze({ less: '收起', clear: '清空' })

/** 应用内通知栈组件属性。 */
export interface InAppNotificationStackProps {
  /** 可选：受控会话通知列表；传入时自动同步至隔离队列，便于独立渲染与自动化测试。 */
  readonly items?: readonly InAppNotificationItem[]
  /** 可选：自定义通知队列实例；省略且未传 `items` 时使用全局 `inAppToaster`。 */
  readonly toaster?: InAppToaster
  /** 停靠方位（左上角 / 顶部居中 / 右上角，默认右上角）。 */
  readonly position?: DesktopToastPosition
  /** 当前正在执行快捷审批的通知标识，用于防止重复提交。 */
  readonly busyApprovalId: string | null
  /** 点击通知正文或「前往查看」时定位到目标项目与会话。 */
  readonly onNavigate: (target: DesktopNotificationTarget, id: string) => void
  /** 用户通过关闭按钮、滑动或快捷键关闭通知时的回调。 */
  readonly onDismiss: (id: string) => void
  /** 点击「允许本次 / 拒绝」执行就地权限审批。 */
  readonly onQuickApproval: (item: InAppNotificationItem, decision: 'allow-once' | 'reject') => void
}

function joinClasses(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter((part): part is string => typeof part === 'string' && part !== '').join(' ')
}

function resolveQuickApprovalCapabilities(item: InAppNotificationItem): {
  readonly canAllow: boolean
  readonly canReject: boolean
} {
  const payload = item.quickApproval
  if (payload === undefined) return { canAllow: false, canReject: false }
  if (payload.kind === 'native') return { canAllow: true, canReject: true }
  return {
    canAllow: payload.allowOnceOptionId !== null,
    canReject: payload.rejectOptionId !== null,
  }
}

function buildToastOptics(isDark: boolean): GlassOptics {
  // 显式指定明暗玻璃底色，避免根元素 `color-scheme: dark light` 在系统浅色模式下被引擎误判为暗底。
  if (isDark) {
    return {
      tintColor: '#000000',
      borderColor: '#ffffff',
      borderAlpha: 0.79,
      dark: {
        tintColor: '#000000',
        borderColor: '#ffffff',
        borderAlpha: 0.79,
      },
    }
  }
  return {
    tintColor: '#ffffff',
    borderColor: '#000000',
    borderAlpha: 0.08,
    dark: {
      tintColor: '#ffffff',
      borderColor: '#000000',
      borderAlpha: 0.08,
    },
  }
}

function useToastQueueCount(queue: InAppToaster): number {
  return useSyncExternalStore(
    listener => queue.subscribe(listener),
    () => queue.toasts().length,
    () => 0,
  )
}

function useControlledToastQueue(
  items: readonly InAppNotificationItem[] | undefined,
  onDismiss: (id: string) => void,
): InAppToaster | null {
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss
  const controlledQueue = useMemo<InAppToaster | null>(
    () => (items === undefined ? null : createToaster<ReactNode>({ duration: Infinity })),
    [items !== undefined],
  )

  useEffect(() => {
    if (controlledQueue === null || items === undefined) return
    const nextIds = new Set(items.map(item => item.id))
    for (const existing of controlledQueue.toasts()) {
      if (!nextIds.has(existing.id)) {
        controlledQueue.dismiss(existing.id)
      }
    }
    // 队列头为最新项，因此逆序同步确保 `items[0]` 位于堆叠最前。
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]
      if (item === undefined) continue
      pushSessionNotificationToast(item, {
        duration: Number.POSITIVE_INFINITY,
        toaster: controlledQueue,
        onDismiss: reason => {
          if (reason !== 'imperative') onDismissRef.current(item.id)
        },
      })
    }
  }, [controlledQueue, items])

  useEffect(
    () => () => {
      controlledQueue?.dismiss()
    },
    [controlledQueue],
  )

  return controlledQueue
}

function SessionToneIcon({
  tone,
  alignedTop,
}: {
  readonly tone: InAppNotificationTone
  readonly alignedTop: boolean
}) {
  const iconClass = joinClasses(styles.toneIcon, alignedTop && styles.toneIconTop)
  if (tone === 'approval') {
    return (
      <span className={iconClass} data-tone="approval" aria-hidden="true">
        <ShieldAlert size={18} strokeWidth={1.9} />
      </span>
    )
  }
  if (tone === 'error') {
    return (
      <span className={iconClass} data-tone="error" aria-hidden="true">
        <AlertCircle size={18} strokeWidth={1.9} />
      </span>
    )
  }
  return (
    <span className={iconClass} data-tone="complete" aria-hidden="true">
      <CheckCircle2 size={18} strokeWidth={1.9} />
    </span>
  )
}

function SessionNotificationCard({
  item,
  toastCount,
  busy,
  onNavigate,
  onQuickApproval,
}: {
  readonly item: InAppNotificationItem
  readonly toastCount: number
  readonly busy: boolean
  readonly onNavigate: (target: DesktopNotificationTarget, id: string) => void
  readonly onQuickApproval: (item: InAppNotificationItem, decision: 'allow-once' | 'reject') => void
}) {
  const { canAllow, canReject } = resolveQuickApprovalCapabilities(item)
  const hasQuickApproval = canAllow || canReject

  const handleBodyClick = (event: MouseEvent<HTMLDivElement>) => {
    const region = event.currentTarget.closest<HTMLElement>('[data-slot="toast-region"]')
    // 多条通知收起堆叠时，点击正面通知正文交由 GlassToaster 展开列表，不抢先跳转会话。
    const isCollapsedPile = region !== null && !region.hasAttribute('data-listed') && toastCount > 1
    if (isCollapsedPile) return
    onNavigate(item.target, item.id)
  }

  const copyBlock = (
    <div className={styles.copyBlock} onClick={handleBodyClick}>
      <div className={styles.titleRow}>
        <span className={styles.title}>{item.title}</span>
        {item.spaceName !== undefined && item.spaceName !== '' && (
          <span className={styles.spaceTag}>{item.spaceName}</span>
        )}
      </div>
      <p className={styles.body}>{item.body}</p>
    </div>
  )

  return (
    <GlassToast
      icon={<SessionToneIcon tone={item.tone} alignedTop={hasQuickApproval} />}
      className={joinClasses(styles.toast, hasQuickApproval && styles.approvalToast)}
      data-session-tone={item.tone}
    >
      {hasQuickApproval ? (
        <div className={styles.approvalContent}>
          {copyBlock}
          <div className={styles.actions}>
            {canReject && (
              <button
                type="button"
                data-glass-pick=""
                className={joinClasses(styles.actionBtn, styles.rejectBtn)}
                disabled={busy}
                onClick={event => {
                  event.stopPropagation()
                  onQuickApproval(item, 'reject')
                }}
              >
                拒绝
              </button>
            )}
            {canAllow && (
              <button
                type="button"
                data-glass-pick=""
                className={joinClasses(styles.actionBtn, styles.allowBtn)}
                disabled={busy}
                onClick={event => {
                  event.stopPropagation()
                  onQuickApproval(item, 'allow-once')
                }}
              >
                允许本次
              </button>
            )}
            <button
              type="button"
              data-glass-pick=""
              className={styles.actionBtn}
              onClick={event => {
                event.stopPropagation()
                onNavigate(item.target, item.id)
              }}
            >
              前往查看
            </button>
          </div>
        </div>
      ) : (
        <>
          {copyBlock}
          <button
            type="button"
            data-glass-pick=""
            className={joinClasses(styles.actionBtn, styles.sideActionBtn)}
            onClick={event => {
              event.stopPropagation()
              onNavigate(item.target, item.id)
            }}
          >
            前往查看
          </button>
        </>
      )}
    </GlassToast>
  )
}

function StandardToastCard({ toastData }: { readonly toastData: ToastData<ReactNode> }) {
  return (
    <GlassToast className={joinClasses(styles.toast)}>
      <div className={styles.standardCopy}>
        <GlassToastTitle className={joinClasses(styles.standardTitle)} />
        <GlassToastDescription className={joinClasses(styles.standardDescription)} />
      </div>
      {toastData.cancel !== undefined && (
        <GlassToastClose
          {...(toastData.cancel.onCancel === undefined
            ? {}
            : { action: toastData.cancel.onCancel })}
        >
          {toastData.cancel.label}
        </GlassToastClose>
      )}
      <GlassToastAction />
    </GlassToast>
  )
}

/** 渲染对齐 MyHoney 风格的顶部液态玻璃通知栈（支持堆叠展开、收起、一键清空与会话就地审批）。 */
export function InAppNotificationStack({
  items,
  toaster,
  position = DEFAULT_DESKTOP_TOAST_POSITION,
  busyApprovalId,
  onNavigate,
  onDismiss,
  onQuickApproval,
}: InAppNotificationStackProps) {
  const { isDark } = useGlassConfig()
  const controlledQueue = useControlledToastQueue(items, onDismiss)
  const activeToaster = controlledQueue ?? toaster ?? inAppToaster
  const toastCount = useToastQueueCount(activeToaster)
  const optics = useMemo(() => buildToastOptics(isDark), [isDark])

  return (
    <GlassToaster
      toaster={activeToaster}
      position={position}
      gather={false}
      offset={TOAST_OFFSET}
      maxVisible={MAX_VISIBLE_TOASTS}
      labels={TOASTER_LABELS}
      pendingAnnouncement="处理中"
      aria-label="应用内通知"
      optics={optics}
      className={joinClasses(styles.toaster, isDark ? styles.toasterDark : styles.toasterLight)}
    >
      {toastData => {
        const sessionItem = parseSessionNotificationToastData(toastData.data)
        if (sessionItem !== null) {
          return (
            <SessionNotificationCard
              item={sessionItem}
              toastCount={toastCount}
              busy={busyApprovalId === sessionItem.id}
              onNavigate={onNavigate}
              onQuickApproval={onQuickApproval}
            />
          )
        }
        return <StandardToastCard toastData={toastData} />
      }}
    </GlassToaster>
  )
}
