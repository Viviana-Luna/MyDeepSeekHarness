/**
 * ACP 客户端托管终端前端契约类型：从 `acp-types.ts` 独立拆出以控制单文件规模，
 * 供 `acp-types.ts`、`acp-client.ts`、`acp-reducer.ts` 与命令观察视图复用。
 */

/** ACP 客户端托管终端的运行状态枚举。 */
export type AcpTerminalStatus = 'running' | 'stopping' | 'completed' | 'killed' | 'failed'

/** 单个 ACP 客户端托管终端的只读摘要。 */
export interface AcpTerminalSummary {
  readonly terminalId: string
  readonly command: string
  readonly cwd: string
  readonly status: AcpTerminalStatus
  readonly exitCode?: number
  readonly signal?: string
  readonly startedAt: number
  readonly finishedAt?: number
  readonly outputTotal: number
}

/** 单块 ACP 托管终端增量输出。 */
export interface AcpTerminalOutputChunk {
  readonly at: number
  readonly text: string
  readonly channel: 'stdout' | 'stderr'
  readonly gapBefore?: true
}

/** 非消费式读取 ACP 托管终端输出的结果。 */
export interface AcpTerminalOutputRead {
  readonly chunks: readonly AcpTerminalOutputChunk[]
  readonly next: number
  readonly lossy: boolean
}

/** 待发队列中的单条 ACP 消息摘要（不含原始 Base64 图片，编辑时按需拉取）。 */
export interface AcpQueuedPromptItem {
  readonly id: string
  readonly text: string
  readonly imageCount: number
  readonly fileCount?: number
  readonly folderCount?: number
  readonly editable: boolean
  readonly createdAt: number
}

/** ACP 待发队列支持的单条修改动作。 */
export type AcpQueueAction = 'remove' | 'steer' | 'edit' | 'reorder'

/** 规范化 ACP 路径用于跨项目归属比对（兼容 Windows 盘符大小写、反斜杠与 URI 前导斜杠）。 */
export function normalizeAcpComparablePath(value: string): string {
  const unified = value
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\/+([a-z]:(?:\/|$))/iu, '$1')
  const trimmed =
    unified.length > 1 && !/^[a-z]:\/$/iu.test(unified) ? unified.replace(/\/+$/u, '') : unified
  return /^[a-z]:/iu.test(trimmed) ? trimmed.toLowerCase() : trimmed
}
