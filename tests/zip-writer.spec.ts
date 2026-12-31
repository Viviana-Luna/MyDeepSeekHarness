/**
 * 会话日志 stored ZIP 写入器单元测试（运行在 Vitest Node 进程）：
 * 校验 `SessionLogZipWriter` 的条目写入、CRC 与数据描述符正确性、大小上限中止、
 * 非法条目名称拦截、空文件兼容、大文件取消流释放及收尾后幂等保护；
 * 全部写入器实例与系统临时目录在 `afterEach` 中释放。
 */
import { createWriteStream, mkdtempSync, rmSync } from 'node:fs'
import { stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionLogZipWriter } from '../src/main/session-exports/zip-writer.ts'
import { readStoredZip } from './helpers/session-logs.ts'

const tempDirs: string[] = []
const activeWriters: SessionLogZipWriter[] = []

afterEach(async () => {
  await Promise.all(activeWriters.splice(0).map(writer => writer.dispose()))
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

async function createSampleInputs() {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-zip-writer-test-'))
  tempDirs.push(workDir)

  const textFilePath = join(workDir, 'first.bin')
  const binaryFilePath = join(workDir, 'second.bin')
  const textPayload = Buffer.from('第一个条目的内容\n包含换行与多字节字符')
  const binaryPayload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 1, 2, 3])

  await writeFile(textFilePath, textPayload)
  await writeFile(binaryFilePath, binaryPayload)

  return { workDir, textFilePath, binaryFilePath, textPayload, binaryPayload }
}

function openTrackedWriter(targetPath: string, maxBytes: number) {
  const stream = createWriteStream(targetPath)
  const writer = new SessionLogZipWriter(stream, { maxBytes })
  activeWriters.push(writer)
  return { stream, writer }
}

describe('会话日志 stored ZIP 写入器', () => {
  it('按顺序写入多字节文本与二进制条目，并通过独立 ZIP 解析与 CRC 校验', async () => {
    const { workDir, textFilePath, binaryFilePath, textPayload, binaryPayload } =
      await createSampleInputs()
    const zipPath = join(workDir, '归档.zip')
    const { writer } = openTrackedWriter(zipPath, 1024 * 1024)

    await writer.addEntry('sessions/--项目--/session-a/session.v3.jsonl.zstd', textFilePath)
    await writer.addEntry('sessions/--项目--/session-b/session.v3.jsonl', binaryFilePath)
    await writer.finish()

    const entries = await readStoredZip(zipPath)
    expect(entries.map(entry => entry.name)).toEqual([
      'sessions/--项目--/session-a/session.v3.jsonl.zstd',
      'sessions/--项目--/session-b/session.v3.jsonl',
    ])
    expect(entries[0]?.content).toEqual(textPayload)
    expect(entries[1]?.content).toEqual(binaryPayload)
  })

  it('累计输出超出设定字节上限时立即报错中止', async () => {
    const { workDir, textFilePath } = await createSampleInputs()
    const { writer } = openTrackedWriter(join(workDir, '超限.zip'), 40)

    await expect(writer.addEntry('too-large.bin', textFilePath)).rejects.toThrow(
      '会话日志导出超过 2 GB 桌面上限',
    )
  })

  it('拒绝绝对路径、反斜杠、父目录穿越、空路径段、空字节及超长条目名', async () => {
    const { workDir, textFilePath } = await createSampleInputs()
    const { writer } = openTrackedWriter(join(workDir, 'names.zip'), 1024)

    const rejectedNames = [
      '/绝对路径.bin',
      'C:/windows.bin',
      '反斜杠\\名称.bin',
      '上跳/../escape.bin',
      '空//段.bin',
      '空\u0000字节.bin',
      '长'.repeat(22_000),
    ]

    // 条目名校验在打开文件与写流前同步拒绝，可安全并发断言。
    await Promise.all(
      rejectedNames.map(name =>
        expect(writer.addEntry(name, textFilePath)).rejects.toThrow('ZIP 条目名称无效'),
      ),
    )
  })

  it('复制大文件期间触发中止信号后关闭目标文件流并停止继续写入', async () => {
    const { workDir, textFilePath } = await createSampleInputs()
    const largeSize = 2 * 1024 * 1024
    await writeFile(textFilePath, Buffer.alloc(largeSize, 1))

    const zipPath = join(workDir, '取消.zip')
    const { stream, writer } = openTrackedWriter(zipPath, 4 * 1024 * 1024)
    const abortController = new AbortController()
    const copyTask = writer.addEntry('large.bin', textFilePath, abortController.signal)

    stream.once('open', () => abortController.abort(new Error('复制已取消')))
    await expect(copyTask).rejects.toThrow()
    await writer.dispose()

    expect(stream.closed).toBe(true)
    const fileStats = await stat(zipPath)
    expect(fileStats.size).toBeLessThan(largeSize)
  })

  it('零字节源文件同样生成校验通过的 stored 条目', async () => {
    const { workDir, textFilePath } = await createSampleInputs()
    await writeFile(textFilePath, '')

    const zipPath = join(workDir, '空文件.zip')
    const { writer } = openTrackedWriter(zipPath, 1024)
    await writer.addEntry('empty.bin', textFilePath)
    await writer.finish()

    expect(await readStoredZip(zipPath)).toEqual([{ name: 'empty.bin', content: Buffer.alloc(0) }])
  })

  it('完成收尾后拒绝继续追加条目以及重复调用 finish', async () => {
    const { workDir, textFilePath } = await createSampleInputs()
    const { writer } = openTrackedWriter(join(workDir, 'closed.zip'), 1024)

    await writer.addEntry('entry.bin', textFilePath)
    await writer.finish()

    await expect(writer.addEntry('another.bin', textFilePath)).rejects.toThrow('不能再追加条目')
    await expect(writer.finish()).rejects.toThrow('ZIP 已收尾')
  })
})
