/**
 * 系统原生通知与后台原生会话实时阶段推送共享契约：
 * 供后台 Runtime、Electron 主进程与 renderer 共用，仅传输受限长度的摘要字段。
 */
import { isRecord } from './validation.ts'

/** 系统通知点击后应定位的目标工作区与会话。 */
export interface DesktopNotificationTarget {
  readonly kind: 'session' | 'acp'
  readonly sessionId: string
  readonly projectId?: string
}

/** 渲染进程向主进程请求发送系统原生通知的载荷。 */
export interface DesktopNotificationRequest {
  readonly id: string
  readonly title: string
  readonly body: string
  readonly urgency?: 'normal' | 'critical'
  readonly target?: DesktopNotificationTarget
}

/** 后台原生会话的轻量实时阶段枚举。 */
export type DesktopSessionPhase = 'thinking' | 'tool' | 'streaming' | 'idle' | 'error'

/** 后台原生会话单条轻量实时阶段快照（不含正文内容）。 */
export interface DesktopSessionActivity {
  readonly sessionId: string
  readonly phase: DesktopSessionPhase
  readonly toolName?: string
  readonly detail?: string
  readonly updatedAt: number
}

/** 通知与后台会话阶段推送的白名单 IPC 通道名。 */
export const DESKTOP_NOTIFICATION_CHANNELS = Object.freeze({
  show: 'dsh-desktop:notifications:show',
  activated: 'dsh-desktop:notifications:activated',
  activityList: 'dsh-desktop:notifications:activity-list',
  activityEvent: 'dsh-desktop:notifications:activity-event',
})

const VALID_PHASES = new Set<DesktopSessionPhase>([
  'thinking',
  'tool',
  'streaming',
  'idle',
  'error',
])

/** 校验并归一化渲染进程发出的系统原生通知请求。 */
export function parseDesktopNotificationRequest(value: unknown): DesktopNotificationRequest {
  if (!isRecord(value)) throw new Error('通知请求必须是对象')
  const id = typeof value.id === 'string' ? value.id.trim().slice(0, 128) : ''
  const title = typeof value.title === 'string' ? value.title.trim().slice(0, 120) : ''
  const body = typeof value.body === 'string' ? value.body.trim().slice(0, 240) : ''
  if (id === '' || title === '') throw new Error('通知标识与标题不能为空')
  let target: DesktopNotificationTarget | undefined
  if (value.target !== undefined) {
    if (
      !isRecord(value.target) ||
      (value.target.kind !== 'session' && value.target.kind !== 'acp') ||
      typeof value.target.sessionId !== 'string' ||
      value.target.sessionId.trim() === '' ||
      value.target.sessionId.length > 512
    ) {
      throw new Error('通知定位目标无效')
    }
    target = {
      kind: value.target.kind,
      sessionId: value.target.sessionId.trim(),
      ...(typeof value.target.projectId === 'string' && value.target.projectId.trim() !== ''
        ? { projectId: value.target.projectId.trim().slice(0, 512) }
        : {}),
    }
  }
  return {
    id,
    title,
    body,
    ...(value.urgency === 'critical'
      ? { urgency: 'critical' as const }
      : { urgency: 'normal' as const }),
    ...(target === undefined ? {} : { target }),
  }
}

/** 解析并校验单条后台原生会话实时阶段快照。 */
export function parseDesktopSessionActivity(value: unknown): DesktopSessionActivity | null {
  if (!isRecord(value)) return null
  if (
    typeof value.sessionId !== 'string' ||
    value.sessionId.trim() === '' ||
    typeof value.phase !== 'string' ||
    !VALID_PHASES.has(value.phase as DesktopSessionPhase) ||
    !Number.isFinite(Number(value.updatedAt))
  ) {
    return null
  }
  return {
    sessionId: value.sessionId,
    phase: value.phase as DesktopSessionPhase,
    ...(typeof value.toolName === 'string' && value.toolName !== ''
      ? { toolName: value.toolName.slice(0, 120) }
      : {}),
    ...(typeof value.detail === 'string' && value.detail !== ''
      ? { detail: value.detail.slice(0, 160) }
      : {}),
    updatedAt: Number(value.updatedAt),
  }
}

/** 解析并校验通知点击后的导航目标。 */
export function parseDesktopNotificationTarget(value: unknown): DesktopNotificationTarget | null {
  if (!isRecord(value)) return null
  if (
    (value.kind !== 'session' && value.kind !== 'acp') ||
    typeof value.sessionId !== 'string' ||
    value.sessionId.trim() === ''
  ) {
    return null
  }
  return {
    kind: value.kind,
    sessionId: value.sessionId,
    ...(typeof value.projectId === 'string' && value.projectId !== ''
      ? { projectId: value.projectId }
      : {}),
  }
}
