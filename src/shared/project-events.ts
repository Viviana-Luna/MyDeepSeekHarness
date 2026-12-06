/**
 * 项目工作区事件共享契约：定义后台运行时推送给桌面端的 Git 与文件变更事件格式及边界校验。
 * 在后台运行时、主进程与渲染进程之间共用，不持有任何句柄或状态。
 */
import { isRecord } from './validation.ts'

/** 主进程向 renderer 推送项目工作区变更事件的 IPC 通道名。 */
export const DESKTOP_PROJECT_EVENT_CHANNEL = 'dsh-desktop:project:event'

/** 单条工作区文件变更事件最多携带的相对路径数量；超出后由 overflow 标记触发全量复核。 */
export const MAX_PROJECT_CHANGED_PATHS = 64

/** Git 变更范围：refs 表示提交/分支/标签元数据变化，working 表示工作区或暂存区文件变化。 */
export type DesktopProjectGitChangeScope = 'working' | 'refs'

/** 触发项目变更事件的来源。 */
export type DesktopProjectGitChangeReason = 'watcher' | 'agent-turn' | 'editor-save'

/** 项目 Git 仓库发生外部或内部变更时的通知事件。 */
export interface DesktopProjectGitChangedEvent {
  readonly type: 'git-changed'
  readonly projectId: string
  readonly scope: DesktopProjectGitChangeScope
  readonly reason: DesktopProjectGitChangeReason
  readonly timestamp: number
}

/** 项目工作区文件发生新增、修改或删除时的通知事件。 */
export interface DesktopProjectFilesChangedEvent {
  readonly type: 'files-changed'
  readonly projectId: string
  readonly paths: readonly string[]
  readonly overflow: boolean
  readonly reason: DesktopProjectGitChangeReason
  readonly timestamp: number
}

/** 项目工作区事件联合类型。 */
export type DesktopProjectEvent = DesktopProjectGitChangedEvent | DesktopProjectFilesChangedEvent

function isValidReason(value: unknown): value is DesktopProjectGitChangeReason {
  return value === 'watcher' || value === 'agent-turn' || value === 'editor-save'
}

function parseChangedPaths(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length > MAX_PROJECT_CHANGED_PATHS) return null
  const result: string[] = []
  for (const item of value) {
    if (
      typeof item !== 'string' ||
      item === '' ||
      item.length > 4_096 ||
      item.includes('\0') ||
      item.startsWith('/') ||
      item.includes('\\') ||
      item.split('/').includes('..')
    ) {
      return null
    }
    result.push(item)
  }
  return result
}

/**
 * 校验来自 IPC 桥的项目事件载荷；字段或类型不合法时返回 null，避免异常数据破坏前端状态。
 */
export function parseDesktopProjectEvent(value: unknown): DesktopProjectEvent | null {
  if (!isRecord(value)) return null
  const { type, projectId, reason, timestamp } = value
  if (typeof projectId !== 'string' || projectId === '' || projectId.length > 512) return null
  if (!isValidReason(reason)) return null
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return null
  if (type === 'git-changed') {
    const { scope } = value
    if (scope !== 'working' && scope !== 'refs') return null
    return {
      type: 'git-changed',
      projectId,
      scope,
      reason,
      timestamp,
    }
  }
  if (type === 'files-changed') {
    const { paths, overflow } = value
    if (typeof overflow !== 'boolean') return null
    const parsedPaths = parseChangedPaths(paths)
    if (parsedPaths === null) return null
    return {
      type: 'files-changed',
      projectId,
      paths: parsedPaths,
      overflow,
      reason,
      timestamp,
    }
  }
  return null
}
