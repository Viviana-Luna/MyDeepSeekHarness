/**
 * 项目工作区事件共享契约与边界解析器。
 *
 * 在后台运行时、主进程转发桥与 renderer 状态同步之间共享，用于传递 Git 状态与文件变更事件。
 * 本模块为无状态纯函数与类型定义，不持有监听器或定时器资源。
 */
import { boundedString, isRecord, type UnknownRecord } from './validation.ts'

/** 主进程向 renderer 推送项目工作区变更事件的 IPC 通道名。 */
export const DESKTOP_PROJECT_EVENT_CHANNEL = 'dsh-desktop:project:event'

/** 单条工作区文件变更事件允许携带的最大相对路径条数，超出后通过 overflow 触发全量复核。 */
export const MAX_PROJECT_CHANGED_PATHS = 64

/** Git 变更维度：working 表示工作区或暂存区变动，refs 表示提交、分支或标签引用变化。 */
export type DesktopProjectGitChangeScope = 'working' | 'refs'

/** 触发项目工作区变更事件的来源类别。 */
export type DesktopProjectGitChangeReason = 'watcher' | 'agent-turn' | 'editor-save'

/** 项目 Git 仓库发生变更时的通知载荷。 */
export interface DesktopProjectGitChangedEvent {
  readonly type: 'git-changed'
  readonly projectId: string
  readonly scope: DesktopProjectGitChangeScope
  readonly reason: DesktopProjectGitChangeReason
  readonly timestamp: number
}

/** 项目工作区文件列表发生新增、修改或删除时的通知载荷。 */
export interface DesktopProjectFilesChangedEvent {
  readonly type: 'files-changed'
  readonly projectId: string
  readonly paths: readonly string[]
  readonly overflow: boolean
  readonly reason: DesktopProjectGitChangeReason
  readonly timestamp: number
}

/** 项目工作区推送事件联合类型。 */
export type DesktopProjectEvent = DesktopProjectGitChangedEvent | DesktopProjectFilesChangedEvent

const MAX_PROJECT_ID_LENGTH = 512
const MAX_RELATIVE_PATH_LENGTH = 4_096

function isChangeReason(value: unknown): value is DesktopProjectGitChangeReason {
  return value === 'watcher' || value === 'agent-turn' || value === 'editor-save'
}

function isGitChangeScope(value: unknown): value is DesktopProjectGitChangeScope {
  return value === 'working' || value === 'refs'
}

function isSafeRelativePath(value: unknown): value is string {
  const candidate = boundedString(value, MAX_RELATIVE_PATH_LENGTH)
  if (candidate === null) return false
  if (candidate.includes('\0') || candidate.startsWith('/') || candidate.includes('\\')) {
    return false
  }
  return !candidate.split('/').includes('..')
}

function parseRelativePathList(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length > MAX_PROJECT_CHANGED_PATHS) return null
  const validated: string[] = []
  for (const entry of value) {
    if (!isSafeRelativePath(entry)) return null
    validated.push(entry)
  }
  return validated
}

function parseEnvelope(record: UnknownRecord): {
  projectId: string
  reason: DesktopProjectGitChangeReason
  timestamp: number
} | null {
  const projectId = boundedString(record.projectId, MAX_PROJECT_ID_LENGTH)
  if (projectId === null) return null
  if (!isChangeReason(record.reason)) return null
  if (typeof record.timestamp !== 'number' || !Number.isFinite(record.timestamp)) return null
  return {
    projectId,
    reason: record.reason,
    timestamp: record.timestamp,
  }
}

/**
 * 校验并规范化跨进程传入的项目事件对象；任何字段缺失、类型不符或路径越界时返回 null。
 */
export function parseDesktopProjectEvent(value: unknown): DesktopProjectEvent | null {
  if (!isRecord(value)) return null
  const envelope = parseEnvelope(value)
  if (envelope === null) return null

  if (value.type === 'git-changed') {
    if (!isGitChangeScope(value.scope)) return null
    return {
      type: 'git-changed',
      scope: value.scope,
      ...envelope,
    }
  }

  if (value.type === 'files-changed') {
    if (typeof value.overflow !== 'boolean') return null
    const paths = parseRelativePathList(value.paths)
    if (paths === null) return null
    return {
      type: 'files-changed',
      paths,
      overflow: value.overflow,
      ...envelope,
    }
  }

  return null
}
