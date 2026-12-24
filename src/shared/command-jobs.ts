/**
 * 命令与后台任务实时观测共享契约：供后台 Runtime、Electron 主进程与 renderer 共用。
 * 所有输出读取均采用绝对字节偏移的非消费式接口，避免干扰 Agent 自身的读取游标。
 */
import { isRecord } from './validation.ts'

/** 后台或前台命令任务的运行生命周期状态。 */
export type DesktopJobStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed'

/** 任务输出分片的流通道标签。 */
export type DesktopJobChannel = 'stdout' | 'stderr' | 'log'

/** 任务输出环中的单个字节分片。 */
export interface DesktopJobChunk {
  readonly at: number
  readonly text: string
  readonly channel?: DesktopJobChannel
  readonly gapBefore?: true
}

/** 面向前端观测视图的任务只读摘要。 */
export interface DesktopJobSummary {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly owner?: string
  readonly callId?: string
  readonly rootCallId?: string
  readonly status: DesktopJobStatus
  readonly progress?: string
  readonly detail?: string
  readonly exitCode?: number
  readonly startedAt: number
  readonly finishedAt?: number
  readonly outputTotal: number
  readonly outputEarliest: number
}

/** 非消费式按偏移读取任务输出环的结果。 */
export interface DesktopJobOutputRead {
  readonly chunks: readonly DesktopJobChunk[]
  readonly next: number
  readonly lossy: boolean
}

/** 确认后手动终止任务的执行结果。 */
export interface DesktopJobKillResult {
  readonly status: 'requested' | 'already-finished'
}

/** 后台任务实时事件流帧。 */
export type DesktopJobStreamEvent =
  | { readonly type: 'snapshot'; readonly jobs: readonly DesktopJobSummary[] }
  | { readonly type: 'upsert'; readonly job: DesktopJobSummary }
  | { readonly type: 'removed'; readonly id: string }
  | { readonly type: 'output'; readonly id: string; readonly total: number }

/** 主进程与 renderer 之间的命令任务白名单 IPC 通道名。 */
export const DESKTOP_JOBS_CHANNELS = Object.freeze({
  list: 'dsh-desktop:jobs:list',
  readAt: 'dsh-desktop:jobs:read-at',
  kill: 'dsh-desktop:jobs:kill',
  event: 'dsh-desktop:jobs:event',
})

const VALID_STATUSES = new Set<DesktopJobStatus>([
  'running',
  'stopping',
  'completed',
  'killed',
  'failed',
])
const VALID_CHANNELS = new Set<DesktopJobChannel>(['stdout', 'stderr', 'log'])

/** 判断任务是否仍处于运行或正在停止的活跃阶段。 */
export function isActiveJobStatus(status: DesktopJobStatus): boolean {
  return status === 'running' || status === 'stopping'
}

/** 解析并校验单条任务只读摘要。 */
export function parseDesktopJobSummary(value: unknown): DesktopJobSummary | null {
  if (!isRecord(value)) return null
  if (
    typeof value.id !== 'string' ||
    typeof value.kind !== 'string' ||
    typeof value.label !== 'string' ||
    typeof value.status !== 'string' ||
    !VALID_STATUSES.has(value.status as DesktopJobStatus) ||
    !Number.isFinite(Number(value.startedAt)) ||
    !Number.isSafeInteger(value.outputTotal) ||
    !Number.isSafeInteger(value.outputEarliest)
  ) {
    return null
  }
  return {
    id: value.id,
    kind: value.kind,
    label: value.label,
    ...(typeof value.owner === 'string' ? { owner: value.owner } : {}),
    ...(typeof value.callId === 'string' ? { callId: value.callId } : {}),
    ...(typeof value.rootCallId === 'string' ? { rootCallId: value.rootCallId } : {}),
    status: value.status as DesktopJobStatus,
    ...(typeof value.progress === 'string' ? { progress: value.progress } : {}),
    ...(typeof value.detail === 'string' ? { detail: value.detail } : {}),
    ...(typeof value.exitCode === 'number' && Number.isFinite(value.exitCode)
      ? { exitCode: value.exitCode }
      : {}),
    startedAt: Number(value.startedAt),
    ...(typeof value.finishedAt === 'number' && Number.isFinite(value.finishedAt)
      ? { finishedAt: value.finishedAt }
      : {}),
    outputTotal: Number(value.outputTotal),
    outputEarliest: Number(value.outputEarliest),
  }
}

/** 解析并校验按字节偏移读取到的任务输出片段集合。 */
export function parseDesktopJobOutputRead(value: unknown): DesktopJobOutputRead | null {
  if (!isRecord(value) || !Array.isArray(value.chunks) || !Number.isSafeInteger(value.next)) {
    return null
  }
  const chunks: DesktopJobChunk[] = []
  for (const entry of value.chunks) {
    if (!isRecord(entry) || !Number.isSafeInteger(entry.at) || typeof entry.text !== 'string') {
      continue
    }
    chunks.push({
      at: Number(entry.at),
      text: entry.text,
      ...(typeof entry.channel === 'string' &&
      VALID_CHANNELS.has(entry.channel as DesktopJobChannel)
        ? { channel: entry.channel as DesktopJobChannel }
        : {}),
      ...(entry.gapBefore === true ? { gapBefore: true } : {}),
    })
  }
  return {
    chunks,
    next: Number(value.next),
    lossy: value.lossy === true,
  }
}

/** 解析并校验任务实时事件流帧。 */
export function parseDesktopJobStreamEvent(value: unknown): DesktopJobStreamEvent | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null
  if (value.type === 'snapshot' && Array.isArray(value.jobs)) {
    const jobs = value.jobs
      .map(parseDesktopJobSummary)
      .filter((item): item is DesktopJobSummary => item !== null)
    return { type: 'snapshot', jobs }
  }
  if (value.type === 'upsert') {
    const job = parseDesktopJobSummary(value.job)
    return job === null ? null : { type: 'upsert', job }
  }
  if (value.type === 'removed' && typeof value.id === 'string') {
    return { type: 'removed', id: value.id }
  }
  if (
    value.type === 'output' &&
    typeof value.id === 'string' &&
    Number.isSafeInteger(value.total)
  ) {
    return { type: 'output', id: value.id, total: Number(value.total) }
  }
  return null
}
