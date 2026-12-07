/**
 * ACP 会话历史防抖写入器与有界事件流泵：将高频流式摘要落盘与 O(1) 头指针队列
 * 从主服务编排文件拆出，保持各模块职责清晰且便于单独维护。
 */
import type {
  AcpHistorySessionItem,
  AcpProfileCatalog,
  AcpSessionEvent,
  AcpSessionSummary,
} from '../types.d.ts'
import type { LiveAcpSessionClient } from './client.ts'
import type { AcpStorage } from './profiles.ts'

const noop = (): void => undefined

/** 按引擎与远端会话标识合并高频历史索引写入，在列举、关闭或退出前立即落盘。 */
export class AcpHistoryDebouncer {
  private readonly pending = new Map<
    string,
    { readonly timer: ReturnType<typeof setTimeout>; readonly entry: AcpHistorySessionItem }
  >()

  constructor(
    private readonly storage: AcpStorage,
    private readonly delayMs = 500,
  ) {}

  /** 登记或刷新一条防抖历史写入任务。 */
  schedule(summary: AcpSessionSummary): void {
    if (!summary.remoteSessionId) return
    const key = `${summary.profileId}:${summary.remoteSessionId}`
    const prev = this.pending.get(key)
    if (prev) clearTimeout(prev.timer)
    const entry: AcpHistorySessionItem = {
      remoteSessionId: summary.remoteSessionId,
      profileId: summary.profileId,
      projectId: summary.projectId,
      workspaceId: summary.workspaceId,
      cwd: summary.cwd,
      title: summary.title,
      source: 'local',
      updatedAt: summary.updatedAt,
    }
    const timer = setTimeout(() => {
      this.pending.delete(key)
      void this.storage.recordHistory(entry).catch(() => undefined)
    }, this.delayMs)
    timer.unref?.()
    this.pending.set(key, { timer, entry })
  }

  /** 删除指定会话前取消其尚未落盘的防抖写入，避免删后复写。 */
  cancel(profileId: string, remoteSessionId: string): void {
    const key = `${profileId}:${remoteSessionId}`
    const item = this.pending.get(key)
    if (!item) return
    clearTimeout(item.timer)
    this.pending.delete(key)
  }

  /** 立即冲刷全部或指定键的待写历史记录。 */
  async flush(filterKey?: string): Promise<void> {
    const targets: AcpHistorySessionItem[] = []
    for (const [key, item] of this.pending) {
      if (filterKey !== undefined && key !== filterKey) continue
      clearTimeout(item.timer)
      this.pending.delete(key)
      targets.push(item.entry)
    }
    await Promise.allSettled(targets.map(entry => this.storage.recordHistory(entry)))
  }
}

/** 生成引擎模型与模式目录的去重签名，避免重复写盘。 */
export function buildAcpCatalogSignature(catalog: AcpProfileCatalog): string {
  return JSON.stringify({
    m: catalog.availableModels,
    dm: catalog.defaultModelId,
    t: catalog.availableThoughtLevels,
    dt: catalog.defaultThoughtLevelId,
    mo: catalog.availableModes,
    dmo: catalog.defaultModeId,
  })
}

/** 解析恢复历史会话时应保留的原时间戳；请求未携带时回退查找本地历史索引。 */
export async function resolveResumedSessionUpdatedAt(
  storage: AcpStorage,
  profileId: string,
  remoteSessionId: string,
  requested: number | null | undefined,
): Promise<number | null> {
  if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
    return requested
  }
  const stored = await storage.loadHistory()
  const matched = stored.find(
    item => item.profileId === profileId && item.remoteSessionId === remoteSessionId,
  )
  return matched && matched.updatedAt > 0 ? matched.updatedAt : null
}

function coalesceEventInQueue(
  queue: AcpSessionEvent[],
  head: number,
  event: AcpSessionEvent,
): boolean {
  if (queue.length <= head) return false
  const tailIndex = queue.length - 1
  const tail = queue[tailIndex]!
  if (
    tail.type === 'item-delta' &&
    event.type === 'item-delta' &&
    tail.id === event.id &&
    tail.kind === event.kind
  ) {
    queue[tailIndex] = { ...tail, delta: `${tail.delta}${event.delta}` }
    return true
  }
  if (
    tail.type === 'item-upsert' &&
    event.type === 'item-upsert' &&
    tail.item.id === event.item.id
  ) {
    queue[tailIndex] = event
    return true
  }
  if (tail.type === 'session' && event.type === 'session') {
    queue[tailIndex] = event
    return true
  }
  if (tail.type === 'queue-updated' && event.type === 'queue-updated') {
    queue[tailIndex] = event
    return true
  }
  return false
}

/** 在短暂快路径窗口内等待历史会话恢复完成；超时后提前返回并转入后台恢复，避免点击侧栏卡死。 */
export async function raceFastSessionOpen<T>(
  task: Promise<T>,
  windowMs: number,
  signal?: AbortSignal,
): Promise<{ readonly settled: true; readonly value: T } | { readonly settled: false }> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('恢复 ACP 会话已取消')
  }
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (cb: () => void): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      cb()
    }
    const onAbort = (): void => {
      finish(() =>
        reject(signal?.reason instanceof Error ? signal.reason : new Error('恢复 ACP 会话已取消')),
      )
    }
    const timer = setTimeout(() => {
      finish(() => resolve({ settled: false }))
    }, windowMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    void task.then(
      value => finish(() => resolve({ settled: true, value })),
      error => finish(() => reject(error)),
    )
  })
}

/** 订阅单个活动 ACP 会话事件流：先发送首帧完整快照，再经 O(1) 有界队列转发并合并相邻高频事件。 */
export async function* streamAcpSessionEvents(
  client: LiveAcpSessionClient,
  signal: AbortSignal,
): AsyncIterable<AcpSessionEvent> {
  let queue: AcpSessionEvent[] = []
  let head = 0
  let wake: () => void = noop
  const unsubscribe = client.subscribe(event => {
    if (!coalesceEventInQueue(queue, head, event)) {
      if (queue.length - head >= 2_048) head += 1
      queue.push(event)
      if (head >= 512 && head * 2 >= queue.length) {
        queue = queue.slice(head)
        head = 0
      }
    }
    wake()
  })
  const onAbort = (): void => {
    wake()
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    yield { type: 'snapshot', snapshot: client.getSnapshot() }
    while (!signal.aborted) {
      if (head < queue.length) {
        const next = queue[head]!
        head += 1
        if (head >= 256 && head === queue.length) {
          queue = []
          head = 0
        }
        yield next
        continue
      }
      if (client.isClosed()) return
      // oxlint-disable-next-line no-await-in-loop -- 事件流按序阻塞等待下一条实时推送，无法并发合并。
      await new Promise<void>(resolve => {
        wake = resolve
      })
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    unsubscribe()
  }
}
