/**
 * 会话日志导出专用流式 ZIP 写入器：运行在 Electron 主进程，顺序生成无压缩（stored）ZIP 归档。
 * 会话日志本身已采用 Zstandard 压缩，stored 模式配合后置数据描述符（flags 0x0808）可边读边算 CRC，
 * 无需把整份日志常驻内存。本模块不拥有目标文件，由调用方创建写入流并在失败或取消后清理 `.part` 文件。
 */

import { constants, type WriteStream } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { finished } from 'node:stream/promises'
import { crc32 } from 'node:zlib'

/** 标准 ZIP32 中央目录与文件名长度字段均为 16 位无符号整数。 */
const ZIP_UINT16_LIMIT = 65_535
const ZIP_VERSION_NEEDED = 20
const ZIP_STORE_METHOD = 0
/** 第 3 位声明使用后置数据描述符，第 11 位声明文件名按 UTF-8 编码。 */
const ZIP_GENERAL_FLAGS = 0x0808
const LOCAL_FILE_SIGNATURE = 0x04034b50
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50
const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50
const DOS_MIN_YEAR = 1980
const DOS_MAX_YEAR = 2107

interface ZipEntryMetadata {
  readonly encodedName: Buffer
  readonly dosTime: number
  readonly dosDate: number
  readonly localHeaderOffset: number
  readonly crc: number
  readonly size: number
}

function hasDisallowedControlChar(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function validateAndEncodeEntryName(archivePath: string): Buffer {
  const encoded = Buffer.from(archivePath, 'utf8')
  const segments = archivePath.split('/')
  const hasInvalidSegment = segments.some(part => part === '' || part === '.' || part === '..')
  if (
    encoded.length > ZIP_UINT16_LIMIT ||
    archivePath.includes('\\') ||
    archivePath.includes(':') ||
    hasDisallowedControlChar(archivePath) ||
    hasInvalidSegment
  ) {
    throw new Error('ZIP 条目名称无效')
  }
  return encoded
}

function toDosDateTime(date: Date): { readonly time: number; readonly date: number } {
  const clampedYear = Math.min(Math.max(date.getFullYear(), DOS_MIN_YEAR), DOS_MAX_YEAR)
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((clampedYear - DOS_MIN_YEAR) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

function buildLocalFileHeader(encodedName: Buffer, dosTime: number, dosDate: number): Buffer {
  const header = Buffer.alloc(30)
  header.writeUInt32LE(LOCAL_FILE_SIGNATURE, 0)
  header.writeUInt16LE(ZIP_VERSION_NEEDED, 4)
  header.writeUInt16LE(ZIP_GENERAL_FLAGS, 6)
  header.writeUInt16LE(ZIP_STORE_METHOD, 8)
  header.writeUInt16LE(dosTime, 10)
  header.writeUInt16LE(dosDate, 12)
  // CRC 与压缩/原始长度留零，条目正文写完后紧跟 16 字节数据描述符补齐。
  header.writeUInt16LE(encodedName.length, 26)
  return Buffer.concat([header, encodedName])
}

function buildDataDescriptor(crc: number, size: number): Buffer {
  const descriptor = Buffer.alloc(16)
  descriptor.writeUInt32LE(DATA_DESCRIPTOR_SIGNATURE, 0)
  descriptor.writeUInt32LE(crc, 4)
  descriptor.writeUInt32LE(size, 8)
  descriptor.writeUInt32LE(size, 12)
  return descriptor
}

function buildCentralDirectoryHeader(entry: ZipEntryMetadata): Buffer {
  const header = Buffer.alloc(46)
  header.writeUInt32LE(CENTRAL_DIRECTORY_SIGNATURE, 0)
  header.writeUInt16LE(ZIP_VERSION_NEEDED, 4)
  header.writeUInt16LE(ZIP_VERSION_NEEDED, 6)
  header.writeUInt16LE(ZIP_GENERAL_FLAGS, 8)
  header.writeUInt16LE(ZIP_STORE_METHOD, 10)
  header.writeUInt16LE(entry.dosTime, 12)
  header.writeUInt16LE(entry.dosDate, 14)
  header.writeUInt32LE(entry.crc, 16)
  header.writeUInt32LE(entry.size, 20)
  header.writeUInt32LE(entry.size, 24)
  header.writeUInt16LE(entry.encodedName.length, 28)
  header.writeUInt32LE(entry.localHeaderOffset, 42)
  return Buffer.concat([header, entry.encodedName])
}

function buildEndOfCentralDirectory(
  entryCount: number,
  directorySize: number,
  directoryOffset: number,
): Buffer {
  const footer = Buffer.alloc(22)
  footer.writeUInt32LE(END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0)
  footer.writeUInt16LE(entryCount, 8)
  footer.writeUInt16LE(entryCount, 10)
  footer.writeUInt32LE(directorySize, 12)
  footer.writeUInt32LE(directoryOffset, 16)
  return footer
}

/** 创建会话日志流式 ZIP 写入器所需的容量约束。 */
export interface SessionLogZipWriterOptions {
  readonly maxBytes: number
}

/**
 * 流式写入 stored ZIP 条目并在末尾输出中央目录的写入器。
 * 写入期间遵守目标流背压并校验总字节上限；异常或取消时调用 `dispose()` 释放底层句柄。
 */
export class SessionLogZipWriter {
  private readonly entries: ZipEntryMetadata[] = []
  private bytesWritten = 0
  private closed = false
  private streamFailure?: Error
  private readonly handleStreamError = (error: Error): void => {
    this.streamFailure ??= error
  }

  /**
   * @param destination 调用方打开的目标写入流；`finish()` 调用前不会主动结束该流。
   * @param options.maxBytes 归档总字节上限（含本地头、数据描述符与中央目录），超出即中止。
   */
  constructor(
    private readonly destination: WriteStream,
    private readonly options: SessionLogZipWriterOptions,
  ) {
    // 提前监听 error 事件防止未捕获流异常击穿进程，后续写入和收尾统一复查该错误。
    destination.on('error', this.handleStreamError)
  }

  /**
   * 顺序追加单个日志文件条目：写本地头、流式复制源文件定长快照并计算 CRC32、写数据描述符。
   * @throws 归档已收尾、条目名非法、源非普通文件、超出容量上限或信号取消时抛出。
   */
  async addEntry(archivePath: string, sourcePath: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.closed) throw new Error('ZIP 已收尾，不能再追加条目')
    if (this.entries.length >= ZIP_UINT16_LIMIT) throw new Error('ZIP 条目数超过上限')

    const encodedName = validateAndEncodeEntryName(archivePath)
    const fileInfo = await lstat(sourcePath)
    if (!fileInfo.isFile()) throw new Error('会话日志不是普通文件')

    const { time: dosTime, date: dosDate } = toDosDateTime(fileInfo.mtime)
    const localHeaderOffset = this.bytesWritten
    await this.writeChunk(buildLocalFileHeader(encodedName, dosTime, dosDate))

    const { crc, size } = await this.copyFileSnapshot(sourcePath, fileInfo.size, signal)
    if (size !== fileInfo.size) throw new Error('会话日志在导出期间发生截断，请重试')

    signal?.throwIfAborted()
    await this.writeChunk(buildDataDescriptor(crc, size))
    this.entries.push({ encodedName, dosTime, dosDate, localHeaderOffset, crc, size })
  }

  /**
   * 写出中央目录与 EOCD 并关闭目标写入流，等待操作系统落盘完成。
   * @throws 重复收尾、超出字节上限或目标写入流失败时抛出。
   */
  async finish(): Promise<void> {
    if (this.closed) throw new Error('ZIP 已收尾')
    this.assertHealthy()

    const directoryOffset = this.bytesWritten
    const centralHeaders = this.entries.map(buildCentralDirectoryHeader)
    const directorySize = centralHeaders.reduce((sum, block) => sum + block.length, 0)

    /* oxlint-disable no-await-in-loop -- 中央目录块必须按条目顺序串行落盘并尊重流背压。 */
    for (const block of centralHeaders) {
      await this.writeChunk(block)
    }
    /* oxlint-enable no-await-in-loop */
    await this.writeChunk(
      buildEndOfCentralDirectory(this.entries.length, directorySize, directoryOffset),
    )

    this.closed = true
    this.destination.end()
    await finished(this.destination, { cleanup: true })
    this.assertHealthy()
  }

  /** 失败或取消后销毁目标流并等待句柄关闭，确保调用方（含 Windows）可以立即删除半成品。 */
  async dispose(): Promise<void> {
    this.closed = true
    this.destination.destroy()
    await finished(this.destination, { cleanup: true }).catch(() => undefined)
    this.destination.off('error', this.handleStreamError)
  }

  private async copyFileSnapshot(
    sourcePath: string,
    expectedSize: number,
    signal?: AbortSignal,
  ): Promise<{ readonly crc: number; readonly size: number }> {
    const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
    const handle = await open(sourcePath, openFlags)
    if (expectedSize === 0) {
      await handle.close().catch(() => undefined)
      return { crc: 0, size: 0 }
    }
    // 固定按打开时记录的长度截取，避免追逐运行中持续追加的日志导致归档膨胀或死循环。
    const source = handle.createReadStream({ signal, start: 0, end: expectedSize - 1 })
    let crc = 0
    let copied = 0
    try {
      for await (const chunk of source) {
        signal?.throwIfAborted()
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        crc = crc32(buffer, crc)
        copied += buffer.length
        await this.writeChunk(buffer)
      }
      return { crc, size: copied }
    } finally {
      source.destroy()
      await finished(source, { cleanup: true }).catch(() => undefined)
    }
  }

  private async writeChunk(chunk: Buffer): Promise<void> {
    this.assertHealthy()
    if (this.bytesWritten + chunk.length > this.options.maxBytes) {
      throw new Error('会话日志导出超过 2 GB 桌面上限')
    }
    // 等待每一块的写入回调，既自然遵循背压又能捕获未触发 drain 的小块异步错误。
    await new Promise<void>((resolve, reject) => {
      this.destination.write(chunk, error => {
        if (error) reject(error)
        else resolve()
      })
    })
    this.bytesWritten += chunk.length
  }

  private assertHealthy(): void {
    if (this.streamFailure !== undefined) throw this.streamFailure
  }
}
