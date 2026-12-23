/**
 * 渲染进程项目脚本 IPC 数据校验工具。
 * 负责把主进程返回的未知脚本定义、列表和推送事件收窄为受信任的强类型对象。
 */
import type {
  DesktopProjectTaskDefinition,
  DesktopProjectTaskEvent,
  DesktopProjectTaskSource,
} from '../../../../shared/project-tasks.ts'
import { asRecord } from '../../../../shared/validation.ts'

function parseSource(value: unknown): DesktopProjectTaskSource | undefined {
  if (value === undefined) return undefined
  if (value === 'config' || value === 'file') return value
  throw new Error('项目任务来源无效')
}

/** 校验单条项目脚本定义（兼容结构化 `.mydsh/scripts.json` 与 `.mydsh/scripts/` 独立脚本）。 */
export function parseProjectTaskDefinition(value: unknown): DesktopProjectTaskDefinition {
  const input = asRecord(value)
  if (
    input === null ||
    typeof input.id !== 'string' ||
    typeof input.projectId !== 'string' ||
    typeof input.name !== 'string' ||
    typeof input.executable !== 'string' ||
    !Array.isArray(input.args) ||
    input.args.some(item => typeof item !== 'string') ||
    typeof input.cwd !== 'string' ||
    asRecord(input.env) === null ||
    Object.values(input.env as Record<string, unknown>).some(item => typeof item !== 'string') ||
    typeof input.allowConcurrent !== 'boolean' ||
    (input.scriptPath !== undefined && typeof input.scriptPath !== 'string')
  ) {
    throw new Error('项目任务返回了无效定义')
  }
  const source = parseSource(input.source)
  return {
    id: input.id,
    projectId: input.projectId,
    name: input.name,
    executable: input.executable,
    args: [...input.args],
    cwd: input.cwd,
    env: { ...(input.env as Record<string, string>) },
    allowConcurrent: input.allowConcurrent,
    ...(source === undefined ? {} : { source }),
    ...(typeof input.scriptPath === 'string' ? { scriptPath: input.scriptPath } : {}),
  }
}

/** 校验项目脚本数组。 */
export function parseProjectTaskList(value: unknown): readonly DesktopProjectTaskDefinition[] {
  if (!Array.isArray(value)) throw new Error('项目任务列表无效')
  return value.map(parseProjectTaskDefinition)
}

/** 校验主进程广播的项目脚本变更事件。 */
export function parseProjectTaskEvent(value: unknown): DesktopProjectTaskEvent {
  const input = asRecord(value)
  if (input === null || typeof input.type !== 'string' || typeof input.projectId !== 'string') {
    throw new Error('项目任务事件无效')
  }
  if (input.type === 'snapshot') {
    return {
      type: 'snapshot',
      projectId: input.projectId,
      task: parseProjectTaskDefinition(input.task),
    }
  }
  if (input.type === 'removed' && typeof input.taskId === 'string') {
    return { type: 'removed', projectId: input.projectId, taskId: input.taskId }
  }
  if (
    input.type === 'reordered' &&
    Array.isArray(input.taskIds) &&
    input.taskIds.every(item => typeof item === 'string')
  ) {
    return { type: 'reordered', projectId: input.projectId, taskIds: input.taskIds as string[] }
  }
  throw new Error('项目任务事件无效')
}
