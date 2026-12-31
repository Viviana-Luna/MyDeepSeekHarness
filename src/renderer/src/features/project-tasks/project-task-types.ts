/**
 * 项目脚本任务 IPC 载荷校验器：运行在 renderer。
 * 在边界把主进程返回的项目脚本定义、列表和实时变更事件收窄为受信任的强类型对象；无运行时状态或外部资源。
 */
import type {
  DesktopProjectTaskDefinition,
  DesktopProjectTaskEvent,
  DesktopProjectTaskSource,
} from '../../../../shared/project-tasks.ts'
import { asRecord } from '../../../../shared/validation.ts'

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function parseStringRecord(value: unknown): Record<string, string> | null {
  const record = asRecord(value)
  if (record === null) return null
  const cloned: Record<string, string> = {}
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== 'string') return null
    cloned[key] = entry
  }
  return cloned
}

function parseTaskSource(value: unknown): DesktopProjectTaskSource | undefined {
  if (value === undefined) return undefined
  if (value === 'config' || value === 'file') return value
  throw new Error('项目任务来源无效')
}

/**
 * 校验单条项目脚本定义（兼容 `.mydsh/scripts.json` 结构化脚本与 `.mydsh/scripts/` 独立脚本文件）。
 * @throws 任意必需字段缺失或类型非法时抛出。
 */
export function parseProjectTaskDefinition(value: unknown): DesktopProjectTaskDefinition {
  const record = asRecord(value)
  const env = record === null ? null : parseStringRecord(record.env)
  const invalid =
    record === null ||
    env === null ||
    typeof record.id !== 'string' ||
    typeof record.projectId !== 'string' ||
    typeof record.name !== 'string' ||
    typeof record.executable !== 'string' ||
    !isStringArray(record.args) ||
    typeof record.cwd !== 'string' ||
    typeof record.allowConcurrent !== 'boolean' ||
    (record.scriptPath !== undefined && typeof record.scriptPath !== 'string')
  if (invalid) throw new Error('项目任务返回了无效定义')
  const source = parseTaskSource(record.source)
  return {
    id: record.id as string,
    projectId: record.projectId as string,
    name: record.name as string,
    executable: record.executable as string,
    args: [...(record.args as string[])],
    cwd: record.cwd as string,
    env,
    allowConcurrent: record.allowConcurrent as boolean,
    ...(source === undefined ? {} : { source }),
    ...(typeof record.scriptPath === 'string' ? { scriptPath: record.scriptPath } : {}),
  }
}

/**
 * 校验项目脚本定义列表。
 * @throws 输入非数组或任一元素定义无效时抛出。
 */
export function parseProjectTaskList(value: unknown): readonly DesktopProjectTaskDefinition[] {
  if (!Array.isArray(value)) throw new Error('项目任务列表无效')
  return value.map(parseProjectTaskDefinition)
}

/**
 * 校验主进程推送的项目脚本变更事件（快照更新、移除或顺序变更）。
 * @throws 事件类型或载荷不合法时抛出。
 */
export function parseProjectTaskEvent(value: unknown): DesktopProjectTaskEvent {
  const record = asRecord(value)
  if (record === null || typeof record.type !== 'string' || typeof record.projectId !== 'string') {
    throw new Error('项目任务事件无效')
  }
  if (record.type === 'snapshot') {
    return {
      type: 'snapshot',
      projectId: record.projectId,
      task: parseProjectTaskDefinition(record.task),
    }
  }
  if (record.type === 'removed' && typeof record.taskId === 'string') {
    return { type: 'removed', projectId: record.projectId, taskId: record.taskId }
  }
  if (record.type === 'reordered' && isStringArray(record.taskIds)) {
    return { type: 'reordered', projectId: record.projectId, taskIds: [...record.taskIds] }
  }
  throw new Error('项目任务事件无效')
}
