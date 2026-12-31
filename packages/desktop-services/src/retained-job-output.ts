/**
 * 原生命令与后台任务结算后的只读输出快照缓存：运行在后台 Runtime 进程。
 * 在 `tool-bash` 前台任务完成后从 `ctx.jobs` 实时注册表移除时，按 LRU 保留最近若干条任务的
 * stdout/stderr 分块输出，使桌面「命令观察」标签页仍可非消费回看完整中途日志。
 */
import type { DesktopJobChunk, DesktopJobOutputRead } from '../../../src/shared/command-jobs.ts'

const DEFAULT_MAX_RETAINED_OUTPUTS = 24

interface RetainedJobOutputEntry {
  readonly chunks: readonly DesktopJobChunk[]
  readonly next: number
  readonly lossy: boolean
}

/** 有界 LRU 任务输出快照表（纯内存，不落盘，销毁时整体清空）。 */
export class RetainedJobOutputCache {
  private readonly entries = new Map<string, RetainedJobOutputEntry>()
  private readonly maxEntries: number

  constructor(maxEntries = DEFAULT_MAX_RETAINED_OUTPUTS) {
    this.maxEntries = maxEntries
  }

  /** 记录或刷新指定任务的完整只读输出快照，超出容量上限时按最久未更新淘汰。 */
  save(id: string, snapshot: DesktopJobOutputRead): void {
    if (snapshot.chunks.length === 0 && this.entries.has(id)) return
    const copy: RetainedJobOutputEntry = {
      chunks: snapshot.chunks.map(chunk => ({
        at: chunk.at,
        text: chunk.text,
        ...(chunk.channel === undefined ? {} : { channel: chunk.channel }),
        ...(chunk.gapBefore === true ? { gapBefore: true } : {}),
      })),
      next: snapshot.next,
      lossy: snapshot.lossy,
    }
    this.entries.delete(id)
    this.entries.set(id, copy)
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  /** 按绝对字节偏移增量读取已保留的任务输出快照；未命中时返回空分块。 */
  readAt(id: string, from: number): DesktopJobOutputRead {
    const retained = this.entries.get(id)
    if (retained === undefined) return { chunks: [], next: from, lossy: false }
    const sliced = retained.chunks.filter(chunk => chunk.at >= from)
    return {
      chunks: [...sliced],
      next: Math.max(from, retained.next),
      lossy: retained.lossy,
    }
  }

  /** 清空全部已保留的输出快照。 */
  clear(): void {
    this.entries.clear()
  }
}
