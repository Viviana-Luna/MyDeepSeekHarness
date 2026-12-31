/**
 * 数据库多引擎驱动共享基础设施：定义结果与传输硬上限、TCP 直连流、8 MiB 入站字节守卫、
 * 单元格文本编码以及跨引擎复用的有界行结果累加器。
 * 运行在后台 Runtime 或 SQLite 工作子进程；由各驱动管理所创建的流并在结束后关闭。
 */
import { connect as connectTcp } from 'node:net'
import { Duplex, Transform } from 'node:stream'
import type { DatabaseMutationOperation, DatabaseResult } from '../../types.d.ts'

/** 数据库查询结果、单值体积、网络字节流与取消超时的统一硬上限。 */
export const DATABASE_LIMITS = {
  rows: 500,
  previewRows: 200,
  resultBytes: 2 * 1024 * 1024,
  cellBytes: 256 * 1024,
  wireBytes: 8 * 1024 * 1024,
  timeoutMs: 20_000,
  cancelMs: 5_000,
} as const

/** 可读写的底层 TCP 或 SSH 隧道流包装，由打开方负责调用 `close()` 释放。 */
export interface DatabaseSocket {
  stream: Duplex
  close(): Promise<void>
}

/** 按需创建并响应取消信号的底层通道工厂函数。 */
export type OpenSocket = (signal: AbortSignal) => Promise<DatabaseSocket>

/** 批量变更执行清单中的单条已准入语句条目。 */
export interface DatabaseBatchMutationExecutionItem {
  readonly sql: string
  readonly operation: DatabaseMutationOperation
  readonly schema: string
  readonly table: string
}

/** 单次读/写查询的引擎专属传输附加选项（例如 PostgreSQL 会话级 `search_path`）。 */
export interface DatabaseReadTransportOptions {
  readonly searchSchema?: string | null
}

/** 有界表格结果累加器接口，在所有引擎中保持一致的列数、单值与总字节截断策略。 */
export interface BoundedRowAccumulator {
  hasColumns(): boolean
  setColumns(columns: { name: string; type: string }[]): void
  pushRow(row: (string | null)[]): boolean
  snapshot(startedAt: number): DatabaseResult
}

const MAX_COLUMNS = 512
const BASE_RESULT_OVERHEAD_BYTES = 128

/** 建立到目标主机与端口的直连 TCP 通道，调用 `close()` 后彻底销毁底层套接字。 */
export async function directSocket(host: string, port: number): Promise<DatabaseSocket> {
  const stream = connectTcp({ host, port })
  return {
    stream,
    close: async () => {
      if (stream.closed) return
      await new Promise<void>(resolve => {
        stream.once('close', () => resolve())
        stream.destroy()
      })
    },
  }
}

/** 将驱动返回的任意字段值编码为单元格文本或 `0x` 十六进制串，SQL NULL 保持 `null`。 */
export function encodeCell(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (Buffer.isBuffer(value)) return `0x${value.toString('hex')}`
  if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString('hex')}`
  return String(value)
}

/**
 * 在协议解码前为入站字节流叠加 8 MiB 硬上限守卫；超限时立即销毁流并由 `destroyAll()` 清理底层通道。
 */
export function wrapLimitedWireStream(owned: DatabaseSocket): {
  stream: Duplex
  destroyAll(): Promise<void>
} {
  let bytesRead = 0
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytesRead += chunk.length
      const exceeded = bytesRead > DATABASE_LIMITS.wireBytes
      callback(exceeded ? new Error('数据库响应超过 8 MiB 网络上限') : null, chunk)
    },
  })
  const stream = Duplex.from({ readable: owned.stream.pipe(limiter), writable: owned.stream })
  owned.stream.on('error', error => stream.destroy(error))
  let closing: Promise<void> | undefined
  const destroyAll = () =>
    (closing ??= (async () => {
      stream.destroy()
      limiter.destroy()
      await owned.close()
    })())
  return { stream, destroyAll }
}

/**
 * 创建统一的结果集累加器：强制 512 列上限、256 KiB 单值上限、行上限与总字节预算截断。
 */
export function createRowAccumulator(input: {
  limit: number
  byteBudget: number
  cellBytes?: number
}): BoundedRowAccumulator {
  const maxCellBytes = input.cellBytes ?? DATABASE_LIMITS.cellBytes
  const rows: (string | null)[][] = []
  let columns: { name: string; type: string }[] | undefined
  let bytes = BASE_RESULT_OVERHEAD_BYTES
  let truncated = false

  return {
    hasColumns: () => columns !== undefined,
    setColumns(nextColumns) {
      columns = [...nextColumns]
      bytes += Buffer.byteLength(JSON.stringify(columns))
      if (columns.length > MAX_COLUMNS || bytes > input.byteBudget) {
        throw new Error('查询列数或列名超过显示上限')
      }
    },
    pushRow(row) {
      for (const cell of row) {
        if (cell !== null && Buffer.byteLength(cell) > maxCellBytes) {
          throw new Error('单个数据库值超过 256 KiB，已停止读取')
        }
      }
      const rowBytes = Buffer.byteLength(JSON.stringify(row)) + 1
      if (rows.length >= input.limit || bytes + rowBytes > input.byteBudget) {
        truncated = true
        return false
      }
      rows.push(row)
      bytes += rowBytes
      return true
    },
    snapshot(startedAt) {
      return {
        columns: columns ?? [],
        rows,
        rowCount: rows.length,
        bytes,
        truncated,
        elapsedMs: Math.round(performance.now() - startedAt),
      }
    },
  }
}
