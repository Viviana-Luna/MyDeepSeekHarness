/**
 * 会话日志导出主进程流程单元测试（运行在 Vitest Node 进程）：
 * 覆盖真实文件打包、导出后与 `previewDshImport` 往返互通、取消保存与对话期间中止、
 * 缺失会话前置校验、相对路径与覆盖原始日志/别名路径拦截、符号链接替换防护及 `.part` 半成品清理；
 * 全部临时目录在 `afterEach` 中清理。
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { saveSessionLog } from '../src/main/session-exports/session-log-export.ts'
import { previewDshImport, type SessionImportCatalog } from '../src/runtime/import/dsh-import.ts'
import { readStoredZip, type SessionLogFixture, writeSessionLog } from './helpers/session-logs.ts'

const formatCatalogRequire = createRequire(
  new URL('../packages/session/session-format-catalog/package.json', import.meta.url),
)
const { createSessionFormatCatalogWithChildren } = formatCatalogRequire(
  '@deepseek-ai/dsh-session-format-catalog',
) as {
  createSessionFormatCatalogWithChildren: (children: readonly unknown[]) => SessionImportCatalog
}
const sessionFormatCatalog = createSessionFormatCatalogWithChildren([])

const tempDirs: string[] = []

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-session-export-test-'))
  tempDirs.push(dir)
  return dir
}

function archiveKey(fixture: SessionLogFixture): string {
  return `sessions/${fixture.projectDirectory}/${fixture.sessionDirectory}/${fixture.logFileName}`
}

async function createSessionHierarchy() {
  const dataRoot = join(createTempDir(), 'data')
  const parent = await writeSessionLog(dataRoot, { id: 'session-parent', cwd: '/tmp/alpha' })
  const child = await writeSessionLog(dataRoot, {
    id: 'session-child',
    parentSession: 'session-parent',
    cwd: '/tmp/beta',
  })
  const unrelated = await writeSessionLog(dataRoot, { id: 'session-unrelated', cwd: '/tmp/alpha' })
  return { dataRoot, parent, child, unrelated }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

describe('会话日志导出流程', () => {
  it('收集父子会话闭包并流式写入保留目录结构的 stored ZIP', async () => {
    const { dataRoot, parent, child } = await createSessionHierarchy()
    const outputDir = createTempDir()
    const zipPath = join(outputDir, '会话日志.zip')
    const offeredNames: string[] = []

    const outcome = await saveSessionLog({
      dataRoot,
      sessionId: 'session-parent',
      chooseDestination: async suggestedName => {
        offeredNames.push(suggestedName)
        return zipPath
      },
    })

    expect(outcome).toEqual({ status: 'saved', fileName: '会话日志.zip' })
    expect(offeredNames).toEqual(['MyDSH-会话日志.zip'])

    const entries = await readStoredZip(zipPath)
    const parentKey = archiveKey(parent)
    const childKey = archiveKey(child)
    expect(entries.map(entry => entry.name).toSorted()).toEqual([childKey, parentKey].toSorted())

    const entryMap = new Map(entries.map(entry => [entry.name, entry.content]))
    expect(entryMap.get(parentKey)).toEqual(parent.content)
    expect(entryMap.get(childKey)).toEqual(child.content)
  })

  it('导出的压缩包解压后可直接通过真实格式目录完成 DSH 导入预览', async () => {
    const { dataRoot } = await createSessionHierarchy()
    const workDir = createTempDir()
    const zipPath = join(workDir, '往返.zip')

    await saveSessionLog({
      dataRoot,
      sessionId: 'session-parent',
      chooseDestination: async () => zipPath,
    })

    const unpackedRoot = join(workDir, 'unpacked')
    const entries = await readStoredZip(zipPath)
    await Promise.all(
      entries.map(async entry => {
        const dest = join(unpackedRoot, entry.name)
        await mkdir(dirname(dest), { recursive: true })
        await writeFile(dest, entry.content)
      }),
    )

    const preview = await previewDshImport({
      sourceHome: unpackedRoot,
      mydshHome: join(workDir, 'mydsh'),
      sessionFormat: sessionFormatCatalog,
    })

    expect(preview.issues.filter(issue => issue.severity === 'error')).toEqual([])
    expect(preview.sessions.map(session => session.id).toSorted()).toEqual([
      'session-child',
      'session-parent',
    ])
    expect(preview.sessions.find(session => session.id === 'session-child')?.parentSession).toBe(
      'session-parent',
    )
  })

  it('用户取消保存对话框时返回 cancelled 且不创建文件', async () => {
    const { dataRoot } = await createSessionHierarchy()

    const outcome = await saveSessionLog({
      dataRoot,
      sessionId: 'session-parent',
      chooseDestination: async () => null,
    })
    expect(outcome).toEqual({ status: 'cancelled' })
  })

  it('会话不存在时在唤起保存对话框前直接报错，且拒绝非绝对导出路径', async () => {
    const { dataRoot } = await createSessionHierarchy()
    let openedDialog = false

    await expect(
      saveSessionLog({
        dataRoot,
        sessionId: 'session-missing',
        chooseDestination: async () => {
          openedDialog = true
          return join(createTempDir(), '不应出现.zip')
        },
      }),
    ).rejects.toThrow('要导出的会话已不存在')
    expect(openedDialog).toBe(false)

    await expect(
      saveSessionLog({
        dataRoot,
        sessionId: 'session-parent',
        chooseDestination: async () => '相对/路径.zip',
      }),
    ).rejects.toThrow('会话日志导出目标路径无效')
  })

  it('写入中途源文件消失或目标目录缺失时清理全部 .part 半成品', async () => {
    const { dataRoot, child } = await createSessionHierarchy()
    const failedDir = createTempDir()
    const failedZip = join(failedDir, '失败.zip')

    await expect(
      saveSessionLog({
        dataRoot,
        sessionId: 'session-parent',
        chooseDestination: async () => {
          await rm(child.sourcePath)
          return failedZip
        },
      }),
    ).rejects.toThrow('会话日志导出失败')
    expect(existsSync(failedZip)).toBe(false)
    expect(readdirSync(failedDir).filter(name => name.endsWith('.part'))).toEqual([])

    const fresh = await createSessionHierarchy()
    const emptyDir = createTempDir()
    await expect(
      saveSessionLog({
        dataRoot: fresh.dataRoot,
        sessionId: 'session-parent',
        chooseDestination: async () => join(emptyDir, '不存在', '失败.zip'),
      }),
    ).rejects.toThrow('会话日志导出失败')
    expect(readdirSync(emptyDir)).toEqual([])
  })

  it('保存对话框停留期间收到中止信号时保留已有目标文件且不产生半成品', async () => {
    const { dataRoot } = await createSessionHierarchy()
    const outputDir = createTempDir()
    const existingZip = join(outputDir, '已有.zip')
    await writeFile(existingZip, '保留旧内容')

    const abortController = new AbortController()
    const dialogOpened = Promise.withResolvers<void>()
    const dialogSelection = Promise.withResolvers<string>()

    const exportTask = saveSessionLog({
      dataRoot,
      sessionId: 'session-parent',
      signal: abortController.signal,
      chooseDestination: () => {
        dialogOpened.resolve()
        return dialogSelection.promise
      },
    })

    await dialogOpened.promise
    abortController.abort(new Error('验收退出'))
    await expect(exportTask).rejects.toThrow('验收退出')

    dialogSelection.resolve(existingZip)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(await readFile(existingZip, 'utf8')).toBe('保留旧内容')
    expect(readdirSync(outputDir)).toEqual(['已有.zip'])
  })

  it('拒绝把导出目标指向原始会话日志文件并保持源文件内容不变', async () => {
    const { dataRoot, parent } = await createSessionHierarchy()

    await expect(
      saveSessionLog({
        dataRoot,
        sessionId: 'session-parent',
        chooseDestination: async () => parent.sourcePath,
      }),
    ).rejects.toThrow('不能覆盖原始日志')
    expect(await readFile(parent.sourcePath)).toEqual(parent.content)
  })

  it.skipIf(process.platform === 'win32')(
    '拦截通过目录符号链接写回原始日志目录以及中途将源日志替换为符号链接',
    async () => {
      const { dataRoot, parent, child } = await createSessionHierarchy()
      const workDir = createTempDir()
      const aliasDir = join(workDir, 'data-alias')
      await symlink(dirname(parent.sourcePath), aliasDir)

      await expect(
        saveSessionLog({
          dataRoot,
          sessionId: 'session-parent',
          chooseDestination: async () => join(aliasDir, parent.logFileName),
        }),
      ).rejects.toThrow('不能覆盖原始日志')
      expect(await readFile(parent.sourcePath)).toEqual(parent.content)

      const externalSecret = join(workDir, '不应导出的内容')
      const preservedTarget = join(workDir, '已有.zip')
      await writeFile(externalSecret, '私有数据')
      await writeFile(preservedTarget, '原目标')

      await expect(
        saveSessionLog({
          dataRoot,
          sessionId: 'session-parent',
          chooseDestination: async () => {
            await rm(child.sourcePath)
            await symlink(externalSecret, child.sourcePath)
            return preservedTarget
          },
        }),
      ).rejects.toThrow('会话日志导出失败')

      expect(await readFile(preservedTarget, 'utf8')).toBe('原目标')
      expect(readdirSync(workDir).some(name => name.endsWith('.part'))).toBe(false)
    },
  )
})
