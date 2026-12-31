/**
 * 会话日志导出扫描单元测试（运行在 Vitest Node 进程）：
 * 校验 `collectSessionLogsForExport` 对跨项目父子会话闭包的定位、最高格式版本选取、
 * 未压缩 JSONL 支持、损坏/目录失配/重复 ID/符号链接与超限头行拒绝，以及尾部未写完容错与中止传播；
 * 全部临时数据目录在 `afterEach` 中清理。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { copyFile, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectSessionLogsForExport } from '../src/main/session-exports/session-log-discovery.ts'
import { type SessionLogFixture, writeSessionLog } from './helpers/session-logs.ts'

const tempDirs: string[] = []

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-session-discovery-test-'))
  tempDirs.push(dir)
  return dir
}

function expectedArchivePath(fixture: SessionLogFixture): string {
  return `sessions/${fixture.projectDirectory}/${fixture.sessionDirectory}/${fixture.logFileName}`
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

describe('会话日志导出定位与安全扫描', () => {
  it('按头行 parentSession 递归收集跨项目目录的子会话闭包并排除无关会话', async () => {
    const dataRoot = join(createTempDir(), 'data')
    const parent = await writeSessionLog(dataRoot, { id: 'session-parent', cwd: '/tmp/alpha' })
    const child = await writeSessionLog(dataRoot, {
      id: 'session-child',
      parentSession: 'session-parent',
      cwd: '/tmp/beta',
    })
    const grandchild = await writeSessionLog(dataRoot, {
      id: 'session-grandchild',
      parentSession: 'session-child',
    })
    await writeSessionLog(dataRoot, { id: 'session-unrelated', cwd: '/tmp/alpha' })

    const discovered = await collectSessionLogsForExport(dataRoot, 'session-parent')

    expect(discovered.map(entry => entry.sessionId)).toEqual([
      'session-parent',
      'session-child',
      'session-grandchild',
    ])
    expect(discovered.map(entry => entry.sourcePath)).toEqual([
      parent.sourcePath,
      child.sourcePath,
      grandchild.sourcePath,
    ])
    expect(discovered.map(entry => entry.archivePath)).toEqual([
      expectedArchivePath(parent),
      expectedArchivePath(child),
      expectedArchivePath(grandchild),
    ])
  })

  it('在同目录存在多代际日志与锁文件时仅选取最高版本日志', async () => {
    const dataRoot = join(createTempDir(), 'data')
    await writeSessionLog(dataRoot, { id: 'session-alpha', cwd: '/tmp/alpha', version: 1 })
    const latest = await writeSessionLog(dataRoot, {
      id: 'session-alpha',
      cwd: '/tmp/alpha',
      version: 3,
    })
    await writeFile(join(dirname(latest.sourcePath), 'session.lock'), '')

    const discovered = await collectSessionLogsForExport(dataRoot, 'session-alpha')
    expect(discovered).toHaveLength(1)
    expect(discovered[0]?.sourcePath).toBe(latest.sourcePath)
    expect(discovered[0]?.archivePath).toBe(expectedArchivePath(latest))
  })

  it('兼容未压缩的纯文本 JSONL 会话日志', async () => {
    const dataRoot = join(createTempDir(), 'data')
    const plain = await writeSessionLog(dataRoot, {
      id: 'session-plain',
      cwd: '/tmp/alpha',
      compressed: false,
    })

    const discovered = await collectSessionLogsForExport(dataRoot, 'session-plain')
    expect(discovered).toHaveLength(1)
    expect(discovered[0]?.archivePath).toBe(expectedArchivePath(plain))
  })

  it('会话缺失、空目录无日志以及头行损坏时分别返回清晰的用户提示', async () => {
    const dataRoot = join(createTempDir(), 'data')
    await writeSessionLog(dataRoot, { id: 'session-good', cwd: '/tmp/alpha' })

    await expect(collectSessionLogsForExport(dataRoot, 'session-gone')).rejects.toThrow(
      '要导出的会话已不存在',
    )

    const empty = await writeSessionLog(dataRoot, { id: 'session-empty', cwd: '/tmp/alpha' })
    await rm(empty.sourcePath)
    await expect(collectSessionLogsForExport(dataRoot, 'session-empty')).rejects.toThrow(
      '要导出的会话还没有可导出的日志',
    )

    const corrupt = await writeSessionLog(dataRoot, { id: 'session-corrupt', cwd: '/tmp/alpha' })
    await writeFile(corrupt.sourcePath, Buffer.from('not-json'))
    await expect(collectSessionLogsForExport(dataRoot, 'session-corrupt')).rejects.toThrow(
      '要导出的会话日志已损坏',
    )
  })

  it('头行内会话 ID 与所在会话目录名不一致时判定损坏并拒绝导出', async () => {
    const dataRoot = join(createTempDir(), 'data')
    await writeSessionLog(dataRoot, { id: 'session-honest', cwd: '/tmp/alpha' })

    const forgedDir = join(dataRoot, 'sessions', '--tmp-alpha--', 'session-impostor')
    await mkdir(forgedDir, { recursive: true })
    await writeFile(
      join(forgedDir, 'session.v3.jsonl'),
      `${JSON.stringify({ type: 'session', version: 3, id: 'session-honest', cwd: '/tmp/alpha' })}\n`,
    )

    await expect(collectSessionLogsForExport(dataRoot, 'session-impostor')).rejects.toThrow(
      '要导出的会话日志已损坏',
    )
  })

  it('项目路径仅大小写不同时仍能准确定位并沿用头行归档路径', async () => {
    const dataRoot = join(createTempDir(), 'data')
    await writeSessionLog(dataRoot, { id: 'first', cwd: '/tmp/Project' })
    const second = await writeSessionLog(dataRoot, { id: 'second', cwd: '/tmp/project' })

    const [entry] = await collectSessionLogsForExport(dataRoot, 'second')
    expect(await realpath(entry!.sourcePath)).toBe(await realpath(second.sourcePath))
    expect(entry?.archivePath).toBe(expectedArchivePath(second))
  })

  it('跨目录出现重复会话 ID 时同时阻断目标会话与关联父会话的导出', async () => {
    const dataRoot = join(createTempDir(), 'data')
    await writeSessionLog(dataRoot, { id: 'parent' })
    await writeSessionLog(dataRoot, { id: 'child', parentSession: 'parent', cwd: '/tmp/alpha' })
    await writeSessionLog(dataRoot, { id: 'child', parentSession: 'parent', cwd: '/tmp/beta' })

    await expect(collectSessionLogsForExport(dataRoot, 'child')).rejects.toThrow('重复 ID')
    await expect(collectSessionLogsForExport(dataRoot, 'parent')).rejects.toThrow('重复 ID')
  })

  it.each(['空目录', '损坏日志'] as const)(
    '同名%s不会掩盖跨目录重复 ID 冲突，也不会遗漏另一份日志的父会话',
    async anomalyKind => {
      const dataRoot = join(createTempDir(), 'data')
      await writeSessionLog(dataRoot, { id: 'parent-alpha' })
      await writeSessionLog(dataRoot, { id: 'parent-beta' })
      await writeSessionLog(dataRoot, {
        id: 'child',
        parentSession: 'parent-alpha',
        cwd: '/tmp/alpha',
      })
      await writeSessionLog(dataRoot, {
        id: 'child',
        parentSession: 'parent-beta',
        cwd: '/tmp/beta',
      })

      const extraCopy = await writeSessionLog(dataRoot, { id: 'child', cwd: '/tmp/gamma' })
      if (anomalyKind === '空目录') {
        await rm(extraCopy.sourcePath)
      } else {
        await writeFile(extraCopy.sourcePath, '损坏的日志')
      }

      await expect(collectSessionLogsForExport(dataRoot, 'child')).rejects.toThrow('重复 ID')
      await expect(collectSessionLogsForExport(dataRoot, 'parent-alpha')).rejects.toThrow('重复 ID')
      await expect(collectSessionLogsForExport(dataRoot, 'parent-beta')).rejects.toThrow('重复 ID')
    },
  )

  it.skipIf(process.platform === 'win32')(
    '跳过项目目录、会话目录及日志文件三层符号链接以防止越界泄露',
    async () => {
      const baseDir = createTempDir()
      const outside = await writeSessionLog(join(baseDir, 'outside'), { id: 'outside' })
      const dataRoot = join(baseDir, 'data')
      const normal = await writeSessionLog(dataRoot, { id: 'normal' })

      await symlink(
        dirname(dirname(outside.sourcePath)),
        join(dataRoot, 'sessions', 'linked-project'),
      )
      await symlink(
        dirname(outside.sourcePath),
        join(dirname(dirname(normal.sourcePath)), 'outside'),
      )
      await expect(collectSessionLogsForExport(dataRoot, 'outside')).rejects.toThrow('已不存在')

      await rm(normal.sourcePath)
      await symlink(outside.sourcePath, normal.sourcePath)
      await expect(collectSessionLogsForExport(dataRoot, 'normal')).rejects.toThrow('已损坏')
    },
  )

  it('拒绝头行字节超限及文件名版本与头行物理版本失配的日志', async () => {
    const dataRoot = join(createTempDir(), 'data')
    const oversized = await writeSessionLog(dataRoot, { id: 'large', compressed: false })
    await writeFile(oversized.sourcePath, `${' '.repeat(1024 * 1024 + 1)}\n`)
    await expect(collectSessionLogsForExport(dataRoot, 'large')).rejects.toThrow('已损坏')

    const v1 = await writeSessionLog(dataRoot, { id: 'version', version: 1 })
    await copyFile(v1.sourcePath, join(dirname(v1.sourcePath), 'session.v3.jsonl.zstd'))
    await expect(collectSessionLogsForExport(dataRoot, 'version')).rejects.toThrow('已损坏')
  })

  it('头帧完整但尾部记录仍在追加时依然能正常定位会话', async () => {
    const dataRoot = join(createTempDir(), 'data')
    const running = await writeSessionLog(dataRoot, { id: 'running' })
    await writeFile(running.sourcePath, running.content.subarray(0, running.content.length - 5))

    const discovered = await collectSessionLogsForExport(dataRoot, 'running')
    expect(discovered[0]?.sourcePath).toBe(running.sourcePath)
  })

  it('中止信号已触发时直接透传取消原因，数据目录不存在时报会话不存在', async () => {
    const missingDataRoot = join(createTempDir(), 'missing-data')

    await expect(
      collectSessionLogsForExport(missingDataRoot, 'any', AbortSignal.abort(new Error('验收取消'))),
    ).rejects.toThrow('验收取消')
    await expect(collectSessionLogsForExport(missingDataRoot, 'session-any')).rejects.toThrow(
      '要导出的会话已不存在',
    )
  })
})
