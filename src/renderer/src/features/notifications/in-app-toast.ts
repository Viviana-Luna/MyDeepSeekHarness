/**
 * 应用内液态玻璃通知队列与契约：运行在 renderer。
 * 统一托管 `my-liquid-glass-ui` 的 `createToaster` 通知队列，同时承接轻量操作提示
 * （如切换通知停靠方位时的实时预览）与后台会话的待提权审批、完成、出错等富通知卡片。
 */
import { createToaster, type GlassToasterProps, type ToastData } from 'my-liquid-glass-ui'
import type { ReactNode } from 'react'
import type { DesktopToastPosition } from '../../../../shared/appearance.ts'
import type { DesktopNotificationTarget } from '../../../../shared/notifications.ts'
import { isRecord } from '../../../../shared/validation.ts'
import type { QuickApprovalPayload } from './notification-model.ts'

/** 应用内会话通知的语义色调。 */
export type InAppNotificationTone = 'approval' | 'complete' | 'error'

/** 应用内单条会话通知载荷模型。 */
export interface InAppNotificationItem {
  readonly id: string
  readonly tone: InAppNotificationTone
  readonly title: string
  readonly body: string
  readonly spaceName?: string
  readonly target: DesktopNotificationTarget
  readonly quickApproval?: QuickApprovalPayload
  readonly createdAt: number
}

/** 应用内轻量提示的语义分类（与 MyHoney 的 `notifyToast` 保持一致）。 */
export type InAppToastKind = 'info' | 'success' | 'warning' | 'error'

/** 应用内通知停靠方位的中文展示标签。 */
export const IN_APP_TOAST_POSITION_LABELS: Readonly<Record<DesktopToastPosition, string>> =
  Object.freeze({
    'top-left': '左上角',
    'top-center': '顶部居中',
    'top-right': '右上角',
  })

/** 挂载在 `ToastData.data` 上的会话通知载荷包装结构。 */
export interface SessionNotificationToastPayload {
  readonly kind: 'session-notification'
  readonly item: InAppNotificationItem
}

/** 轻量提示默认自动关闭时长（毫秒）。 */
export const DEFAULT_IN_APP_TOAST_DURATION_MS = 4_000

/** 会话完成/出错通知默认自动关闭时长（毫秒）。 */
export const SESSION_COMPLETE_TOAST_DURATION_MS = 6_000

/** 应用内通知队列类型别名，供测试或隔离场景注入独立队列。 */
export type InAppToaster = NonNullable<GlassToasterProps['toaster']>

/** 应用内全局液态玻璃通知队列实例；由 `InAppNotificationStack` 渲染，切换设置或退出时按需清理。 */
export const inAppToaster: InAppToaster = createToaster<ReactNode>({
  duration: DEFAULT_IN_APP_TOAST_DURATION_MS,
})

/** 校验并提取挂载在 `GlassToaster` 条目 `data` 中的会话通知载荷；普通轻量提示返回 null。 */
export function parseSessionNotificationToastData(data: unknown): InAppNotificationItem | null {
  if (!isRecord(data) || data.kind !== 'session-notification') return null
  const item = data.item
  if (
    !isRecord(item) ||
    typeof item.id !== 'string' ||
    typeof item.title !== 'string' ||
    typeof item.body !== 'string' ||
    !isRecord(item.target)
  ) {
    return null
  }
  return item as unknown as InAppNotificationItem
}

/** 将会话通知语义映射为 `GlassToaster` 的内置类型，兼顾读屏播报优先级与图标样式。 */
function resolveSessionToastType(tone: InAppNotificationTone): ToastData<ReactNode>['type'] {
  if (tone === 'approval') return 'warning'
  if (tone === 'error') return 'error'
  return 'success'
}

/**
 * 通过 `GlassToaster` 弹出一条轻量液态玻璃提示（如切换通知位置时的实时预览）。
 * 空文案直接忽略并返回 null。
 */
export function notifyInAppToast(
  message: string,
  kind: InAppToastKind = 'info',
  options?: {
    readonly id?: string
    readonly description?: string
    readonly duration?: number
    readonly toaster?: InAppToaster
  },
): string | null {
  const trimmed = message.trim()
  if (trimmed === '') return null
  const queue = options?.toaster ?? inAppToaster
  const payload = {
    ...(options?.id === undefined ? {} : { id: options.id }),
    ...(options?.description === undefined ? {} : { description: options.description }),
    ...(options?.duration === undefined ? {} : { duration: options.duration }),
  }
  if (kind === 'success') return queue.success(trimmed, payload)
  if (kind === 'error') return queue.error(trimmed, payload)
  if (kind === 'warning') return queue.warning(trimmed, payload)
  return queue.info(trimmed, payload)
}

/**
 * 向应用内通知队列推送或按 `id` 原地更新一条会话通知（待审批 / 回复完成 / 运行出错）。
 * 待审批与待确认类通知默认保持常驻（`Infinity`），完成与出错类通知自动计时并在悬停或聚焦时暂停。
 */
export function pushSessionNotificationToast(
  item: InAppNotificationItem,
  options?: {
    readonly duration?: number
    readonly toaster?: InAppToaster
    readonly onDismiss?: (reason: string) => void
  },
): string {
  const queue = options?.toaster ?? inAppToaster
  const defaultDuration =
    item.tone === 'approval' ? Number.POSITIVE_INFINITY : SESSION_COMPLETE_TOAST_DURATION_MS
  const duration = options?.duration ?? defaultDuration
  const payload: SessionNotificationToastPayload = {
    kind: 'session-notification',
    item,
  }
  return queue({
    id: item.id,
    type: resolveSessionToastType(item.tone),
    title: item.title,
    description: item.body,
    duration,
    priority: item.tone === 'complete' ? 'polite' : 'assertive',
    data: payload,
    ...(options?.onDismiss === undefined
      ? {}
      : {
          onDismiss: (details: { readonly reason: string }) => {
            options.onDismiss?.(details.reason)
          },
        }),
  })
}

/** 按标识关闭单条应用内通知；省略 `id` 时清空整个队列。 */
export function dismissInAppToast(id?: string, toaster: InAppToaster = inAppToaster): void {
  toaster.dismiss(id)
}

/**
 * 按前缀回收已在会话或项目选择器中处理完毕的陈旧审批通知，避免通知栈残留过期卡片。
 */
export function dismissStaleSessionToasts(
  prefix: string,
  validKeys: ReadonlySet<string>,
  toaster: InAppToaster = inAppToaster,
): void {
  for (const entry of toaster.toasts()) {
    if (!entry.id.startsWith(prefix)) continue
    const key = entry.id.slice(prefix.length)
    if (!validKeys.has(key)) {
      toaster.dismiss(entry.id)
    }
  }
}

/** 判定普通 `ToastData` 是否具备可展示的标题或副标题内容。 */
export function hasStandardToastCopy(toastData: ToastData<ReactNode>): boolean {
  return (
    (toastData.title !== undefined && toastData.title !== null && toastData.title !== '') ||
    (toastData.description !== undefined &&
      toastData.description !== null &&
      toastData.description !== '')
  )
}
