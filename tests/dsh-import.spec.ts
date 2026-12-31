/**
 * DSH 一次性迁移导入单元测试（运行在 Vitest Node 进程）：
 * 使用真实随包 `dsh-session-format-catalog` 校验导入预览、会话关系与归档迁移、
 * 配置合并与内联密钥剥离、独立凭据写入、重复导入幂等、来源漂移/不支持版本/中途取消保护，
 * 以及双目录切换中断后的事务回滚恢复；全部临时目录在 `afterEach` 中清理。
 */
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  commitDshImport,
  importDshCredentials,
  previewDshImport,
  recoverDshImport,
  type SessionImportCatalog,
} from '../src/runtime/import/dsh-import.ts'

// 直接加载随包移植的真实会话格式目录，避免测试桩偏离生产协议校验。
const formatCatalogRequire = createRequire(
  new URL('../packages/session/session-format-catalog/package.json', import.meta.url),
)
const { createSessionFormatCatalogWithChildren } = formatCatalogRequire(
  '@deepseek-ai/dsh-session-format-catalog',
) as {
  createSessionFormatCatalogWithChildren: (children: readonly unknown[]) => SessionImportCatalog
}
const realFormatCatalog = createSessionFormatCatalogWithChildren([])

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function createImportFixture() {
  const root = await mkdtemp(join(tmpdir(), 'mydsh-dsh-import-'))
  tempRoots.push(root)

  const sourceHome = join(root, 'dsh')
  const mydshHome = join(root, 'mydsh')
  await Promise.all([
    mkdir(join(sourceHome, 'sessions/--tmp-project--/parent'), { recursive: true }),
    mkdir(join(sourceHome, 'sessions/--tmp-project--/child'), { recursive: true }),
    mkdir(join(sourceHome, 'storages'), { recursive: true }),
    mkdir(join(mydshHome, 'data'), { recursive: true }),
    mkdir(join(mydshHome, 'config'), { recursive: true }),
  ])

  const parentHeader = `${JSON.stringify({
    type: 'session',
    version: 3,
    id: 'parent',
    createdAt: 1,
    cwd: '/tmp/project',
    isSeeded: false,
    delegationDepth: 0,
  })}\n`
  const childHeader = `${JSON.stringify({
    type: 'session',
    version: 3,
    id: 'child',
    parentSession: 'parent',
    createdAt: 2,
    cwd: '/tmp/project',
    isSeeded: false,
    delegationDepth: 1,
    origin: 'subagent',
  })}\n`
  const workspaceStorage = {
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['project'], archivedSessionIds: ['child'] },
    tables: {
      workspaces: {
        project: {
          title: '原项目',
          path: '/tmp/project',
          sessionIds: ['parent', 'child'],
          createdAt: '2026-09-18T00:00:00.000Z',
          updatedAt: '2026-09-18T00:00:00.000Z',
        },
      },
    },
  }

  await Promise.all([
    writeFile(join(sourceHome, 'sessions/--tmp-project--/parent/session.v3.jsonl'), parentHeader),
    writeFile(
      join(sourceHome, 'sessions/--tmp-project--/child/session.v3.jsonl.zstd'),
      zstdCompressSync(childHeader),
    ),
    writeFile(join(sourceHome, 'storages/workspace.json'), JSON.stringify(workspaceStorage)),
    writeFile(
      join(sourceHome, 'settings.yaml'),
      'llm-deepseek:\n  model: imported-model\n  apiKey: forbidden-inline-secret\nunknown-plugin:\n  enabled: true\n',
    ),
    writeFile(
      join(sourceHome, '.credentials.yaml'),
      'version: 1\nrefs:\n  API_KEY: test-import-secret\n',
    ),
    writeFile(join(mydshHome, 'data/format.json'), '{"schemaVersion":1}\n'),
    writeFile(join(mydshHome, 'config/settings.yaml'), 'goal:\n  enabled: false\n'),
    writeFile(join(mydshHome, 'config/credentials.enc'), '测试密文占位'),
  ])

  return { sourceHome, mydshHome, sessionFormat: realFormatCatalog }
}

async function listStagingArtifacts(mydshHome: string): Promise<string[]> {
  return (await readdir(mydshHome)).filter(name => name.startsWith('.import-'))
}

describe('DSH 历史数据一次性导入', () => {
  it('完成预览、会话压缩迁入、归档与配置合并、独立凭据导入，并保持来源只读与重入幂等', async () => {
    const context = await createImportFixture()
    const preview = await previewDshImport(context)

    expect(preview.issues.filter(issue => issue.severity === 'error')).toEqual([])
    expect(preview.sessions).toHaveLength(2)
    expect(preview.sessions.find(session => session.id === 'child')?.parentSession).toBe('parent')
    expect(preview.credentialNames).toEqual(['ref:API_KEY'])
    expect(JSON.stringify(preview)).not.toContain('test-import-secret')
    expect(JSON.stringify(preview)).not.toContain('forbidden-inline-secret')

    const parentLogPath = join(
      context.sourceHome,
      'sessions/--tmp-project--/parent/session.v3.jsonl',
    )
    const sourceBytesBefore = await readFile(parentLogPath)

    const firstCommit = await commitDshImport({
      ...context,
      expectedFingerprint: preview.fingerprint,
    })
    expect(firstCommit.importedSessions).toBe(2)

    const migratedCompressed = await readFile(
      join(context.mydshHome, 'data/sessions/--tmp-project--/parent/session.v3.jsonl.zstd'),
    )
    expect(zstdDecompressSync(migratedCompressed)).toEqual(sourceBytesBefore)

    const workspaceJson = JSON.parse(
      await readFile(join(context.mydshHome, 'data/storages/workspace.json'), 'utf8'),
    )
    expect(workspaceJson.tables.workspaces.project.sessionIds).toEqual(['parent', 'child'])
    expect(workspaceJson.global.archivedSessionIds).toEqual(['child'])

    const mergedSettings = await readFile(join(context.mydshHome, 'config/settings.yaml'), 'utf8')
    expect(mergedSettings).toContain('model: imported-model')
    expect(mergedSettings).toContain('enabled: false')
    expect(mergedSettings).not.toContain('forbidden-inline-secret')

    const migratedDataEntries = await readdir(join(context.mydshHome, 'data'))
    expect(migratedDataEntries).not.toContain('.credentials.yaml')
    expect(migratedDataEntries).not.toContain('settings.yaml')
    expect(await readFile(join(context.mydshHome, 'config/credentials.enc'), 'utf8')).toBe(
      '测试密文占位',
    )

    const writtenSecrets: string[] = []
    const importedNames = await importDshCredentials({
      sourceHome: context.sourceHome,
      names: ['ref:API_KEY'],
      async writeCredential(entry) {
        writtenSecrets.push(String(entry.value))
      },
    })
    expect(importedNames).toEqual(['ref:API_KEY'])
    expect(writtenSecrets).toEqual(['test-import-secret'])

    const repeatedCommit = await commitDshImport({
      ...context,
      expectedFingerprint: preview.fingerprint,
    })
    expect(repeatedCommit).toMatchObject({ importedSessions: 0, skippedSessions: 2 })
    expect(await readFile(parentLogPath)).toEqual(sourceBytesBefore)
    expect(await listStagingArtifacts(context.mydshHome)).toEqual([])
  })

  it('在来源漂移、不支持日志版本、提交中途取消以及双目录切换崩溃时完整保护原数据与配置', async () => {
    const context = await createImportFixture()
    const originalFormat = await readFile(join(context.mydshHome, 'data/format.json'))
    const originalSettings = await readFile(join(context.mydshHome, 'config/settings.yaml'))

    const initialPreview = await previewDshImport(context)
    await writeFile(
      join(context.sourceHome, 'settings.yaml'),
      'llm-deepseek:\n  model: changed-model\n',
    )
    await expect(
      commitDshImport({ ...context, expectedFingerprint: initialPreview.fingerprint }),
    ).rejects.toThrow('预览后发生变化')

    const futureVersionFile = join(
      context.sourceHome,
      'sessions/--tmp-project--/parent/session.v5.jsonl',
    )
    await writeFile(futureVersionFile, '{"type":"session","version":5}\n')
    const unsupportedPreview = await previewDshImport(context)
    expect(unsupportedPreview.issues.some(issue => issue.code === 'session-version')).toBe(true)
    await expect(
      commitDshImport({ ...context, expectedFingerprint: unsupportedPreview.fingerprint }),
    ).rejects.toThrow('阻止导入')

    await rm(futureVersionFile)
    const cleanPreview = await previewDshImport(context)
    const abortController = new AbortController()
    let restoreCalls = 0
    const abortingCatalog: SessionImportCatalog = {
      currentVersion: realFormatCatalog.currentVersion,
      createRestore(header, restoreOptions) {
        // 第 3 次调用进入提交阶段二次复核，触发中止以检验暂存区彻底清理。
        restoreCalls += 1
        if (restoreCalls === 3) {
          abortController.abort()
        }
        return realFormatCatalog.createRestore(header, restoreOptions)
      },
    }

    await expect(
      commitDshImport({
        ...context,
        sessionFormat: abortingCatalog,
        expectedFingerprint: cleanPreview.fingerprint,
        signal: abortController.signal,
      }),
    ).rejects.toThrow()

    expect(await readFile(join(context.mydshHome, 'data/format.json'))).toEqual(originalFormat)
    expect(await readdir(join(context.mydshHome, 'data'))).toEqual(['format.json'])
    expect(await readFile(join(context.mydshHome, 'config/settings.yaml'))).toEqual(
      originalSettings,
    )
    expect(await listStagingArtifacts(context.mydshHome)).toEqual([])

    // 模拟 data 与 config 均已切换但事务完成标记尚未写盘时的异常中断，验证联动回滚。
    const interruptedTxDir = await mkdtemp(join(context.mydshHome, '.import-'))
    await writeFile(
      join(interruptedTxDir, 'transaction.json'),
      JSON.stringify({ version: 1, hadData: true, hadConfig: true }),
    )
    await rename(join(context.mydshHome, 'data'), join(interruptedTxDir, 'previous-data'))
    await rename(join(context.mydshHome, 'config'), join(interruptedTxDir, 'previous-config'))
    await mkdir(join(context.mydshHome, 'data'))
    await mkdir(join(context.mydshHome, 'config'))
    await writeFile(join(context.mydshHome, 'data/uncommitted'), '未提交数据')
    await writeFile(join(context.mydshHome, 'config/settings.yaml'), '未提交配置')

    await recoverDshImport(context.mydshHome)

    expect(await readFile(join(context.mydshHome, 'data/format.json'))).toEqual(originalFormat)
    expect(await readdir(join(context.mydshHome, 'data'))).toEqual(['format.json'])
    expect(await readFile(join(context.mydshHome, 'config/settings.yaml'))).toEqual(
      originalSettings,
    )
    expect(await readFile(join(context.mydshHome, 'config/credentials.enc'), 'utf8')).toBe(
      '测试密文占位',
    )
    expect(await listStagingArtifacts(context.mydshHome)).toEqual([])
  })
})
