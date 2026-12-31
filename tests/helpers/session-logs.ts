/**
 * 会话日志与 stored ZIP 测试夹具辅助模块（运行在 Vitest Node 进程）：
 * 按生产磁盘布局生成 JSONL / Zstandard 会话日志，并提供独立的 stored ZIP 校验读取器；
 * 仅向调用方传入的临时目录落盘，由调用方负责目录清理。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { crc32, zstdCompressSync } from 'node:zlib'
import {
  sessionDirectorySegment,
  sessionProjectDirectoryKey,
} from '../../src/shared/session-paths.ts'

const ZIP_EOCD_SIZE = 22
const ZIP_EOCD_SIGNATURE = 0x06054b50
const ZIP_CENTRAL_HEADER_SIGNATURE = 0x02014b50
const ZIP_DATA_DESCRIPTOR_SIGNATURE = 0x08074b50
const ZIP_LOCAL_HEADER_FIXED_SIZE = 30
const ZIP_CENTRAL_HEADER_FIXED_SIZE = 46

/**
 * 创建会话日志测试夹具的输入选项。
 */
export interface SessionLogFixtureInput {
  readonly id: string
  readonly parentSession?: string
  readonly cwd?: string
  /** 日志物理格式版本号，默认为 3，用于拼接文件名 `session.vN.jsonl(.zstd)`。 */
  readonly version?: number
  /** 是否按逐条记录 Zstandard 分帧压缩，默认为 true。 */
  readonly compressed?: boolean
}

/**
 * 已落盘会话日志夹具的元信息与原始字节快照。
 */
export interface SessionLogFixture {
  readonly id: string
  readonly projectDirectory: string
  readonly sessionDirectory: string
  readonly logFileName: string
  readonly sourcePath: string
  readonly content: Buffer
}

/**
 * 从 stored ZIP 归档中解析出的单个文件条目。
 */
export interface ZipEntryRecord {
  readonly name: string
  readonly content: Buffer
}

function buildHeaderLine(input: SessionLogFixtureInput, version: number): string {
  const headerPayload: Record<string, unknown> = {
    type: 'session',
    version,
    id: input.id,
    createdAt: 1,
    isSeeded: false,
    delegationDepth: input.parentSession === undefined ? 0 : 1,
  }
  if (input.parentSession !== undefined) {
    headerPayload.parentSession = input.parentSession
    headerPayload.origin = 'subagent'
  }
  if (input.cwd !== undefined) {
    headerPayload.cwd = input.cwd
  }
  return `${JSON.stringify(headerPayload)}\n`
}

function buildTitleRowLine(): string {
  return `${JSON.stringify({
    type: 'session/title',
    seq: 0,
    time: 2,
    data: { title: '测试记录', messageSeqs: [], source: { kind: 'user' } },
  })}\n`
}

function formatLogFileName(version: number, compressed: boolean): string {
  const versionSuffix = version === 0 ? '' : `.v${String(version)}`
  const compressionSuffix = compressed ? '.zstd' : ''
  return `session${versionSuffix}.jsonl${compressionSuffix}`
}

/**
 * 在指定数据目录下写入单份会话日志夹具，遵循 `sessions/<项目>/<会话>/<日志>` 物理结构。
 * 压缩模式下头行与事件行独立成帧，便于验证头行扫描无需解压整份日志。
 * @throws 当目标日志文件已存在时以 `wx` 标志报错，避免意外覆盖已有夹具。
 */
export async function writeSessionLog(
  dataRoot: string,
  input: SessionLogFixtureInput,
): Promise<SessionLogFixture> {
  const version = input.version ?? 3
  const compressed = input.compressed ?? true
  const headerLine = buildHeaderLine(input, version)
  const titleLine = buildTitleRowLine()

  const content = compressed
    ? Buffer.concat([zstdCompressSync(headerLine), zstdCompressSync(titleLine)])
    : Buffer.from(headerLine + titleLine, 'utf8')

  const projectDirectory = sessionProjectDirectoryKey(input.cwd)
  const sessionDirectory = sessionDirectorySegment(input.id)
  const logFileName = formatLogFileName(version, compressed)
  const sessionDirPath = join(dataRoot, 'sessions', projectDirectory, sessionDirectory)
  const sourcePath = join(sessionDirPath, logFileName)

  await mkdir(sessionDirPath, { recursive: true })
  await writeFile(sourcePath, content, { flag: 'wx' })

  return {
    id: input.id,
    projectDirectory,
    sessionDirectory,
    logFileName,
    sourcePath,
    content,
  }
}

function parseCentralEntry(
  archive: Buffer,
  cursor: number,
): { readonly entry: ZipEntryRecord; readonly nextCursor: number } {
  if (archive.readUInt32LE(cursor) !== ZIP_CENTRAL_HEADER_SIGNATURE) {
    throw new Error('中央目录记录签名无效')
  }
  const compressionMethod = archive.readUInt16LE(cursor + 10)
  const expectedCrc = archive.readUInt32LE(cursor + 16)
  const entrySize = archive.readUInt32LE(cursor + 20)
  const nameLength = archive.readUInt16LE(cursor + 28)
  const localHeaderOffset = archive.readUInt32LE(cursor + 42)
  const nameStart = cursor + ZIP_CENTRAL_HEADER_FIXED_SIZE
  const name = archive.subarray(nameStart, nameStart + nameLength).toString('utf8')

  if (compressionMethod !== 0) {
    throw new Error(`条目 ${name} 不是 stored 编码`)
  }

  const contentStart = localHeaderOffset + ZIP_LOCAL_HEADER_FIXED_SIZE + nameLength
  const contentEnd = contentStart + entrySize
  const content = archive.subarray(contentStart, contentEnd)

  if (crc32(content) !== expectedCrc) {
    throw new Error(`条目 ${name} CRC 不符`)
  }
  // 本仓库生成的 stored ZIP 采用流式写头，条目正文后紧接 16 字节数据描述符。
  if (archive.readUInt32LE(contentEnd) !== ZIP_DATA_DESCRIPTOR_SIGNATURE) {
    throw new Error(`条目 ${name} 缺少数据描述符`)
  }
  if (archive.readUInt32LE(contentEnd + 4) !== expectedCrc) {
    throw new Error(`条目 ${name} 描述符 CRC 不符`)
  }
  if (archive.readUInt32LE(contentEnd + 8) !== entrySize) {
    throw new Error(`条目 ${name} 描述符尺寸不符`)
  }

  return {
    entry: { name, content },
    nextCursor: nameStart + nameLength,
  }
}

/**
 * 读取并校验本仓库生成的无注释 stored ZIP 归档，核对每个条目的 CRC32 与数据描述符。
 * @throws 当 EOCD、中央目录签名、压缩方式、CRC32 或数据描述符校验失败时抛出。
 */
export async function readStoredZip(path: string): Promise<ZipEntryRecord[]> {
  const archive = await readFile(path)
  if (archive.length < ZIP_EOCD_SIZE) {
    throw new Error('ZIP 文件太小')
  }
  // 写入器不附加归档注释，EOCD 固定位于文件末尾 22 字节处。
  const eocdOffset = archive.length - ZIP_EOCD_SIZE
  if (archive.readUInt32LE(eocdOffset) !== ZIP_EOCD_SIGNATURE) {
    throw new Error('未找到 EOCD')
  }

  const entryCount = archive.readUInt16LE(eocdOffset + 10)
  const centralDirSize = archive.readUInt32LE(eocdOffset + 12)
  const centralDirOffset = archive.readUInt32LE(eocdOffset + 16)

  const entries: ZipEntryRecord[] = []
  let cursor = centralDirOffset
  for (let index = 0; index < entryCount; index += 1) {
    const parsed = parseCentralEntry(archive, cursor)
    entries.push(parsed.entry)
    cursor = parsed.nextCursor
  }

  if (cursor !== centralDirOffset + centralDirSize) {
    throw new Error('中央目录长度与 EOCD 不符')
  }
  return entries
}
