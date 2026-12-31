/**
 * ACP 引擎配置受保护落盘与旧目录迁移测试：
 * 验证 `profiles.json` 以 POSIX 0600 落盘于受保护配置目录，自动平滑迁移历史 `data/acp/profiles.json`
 * 并在迁移完成后彻底忽略旧目录改写。
 */
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AcpStorage } from '../packages/acp/client/lib/profiles.js'

const tempDirs = []

afterEach(async () => {
  const dirs = tempDirs.splice(0)
  await Promise.all(
    dirs.map(dir => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  )
})

describe('ACP 引擎配置受保护目录持久化与平滑迁移', () => {
  it('以 0600 落盘受保护配置，自动迁移旧版 data/acp/profiles.json 并在清理后不再回读旧路径', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mydsh-acp-profiles-sec-'))
    tempDirs.push(root)
    const dataDir = join(root, 'data', 'acp')
    const configFile = join(root, 'config', 'acp-profiles.json')
    const legacyFile = join(dataDir, 'profiles.json')
    await mkdir(dataDir, { recursive: true })
    await writeFile(
      legacyFile,
      JSON.stringify({
        version: 1,
        enabled: true,
        profiles: [
          {
            id: 'legacy-custom',
            revision: 2,
            name: '旧版自定义引擎',
            builtin: null,
            command: process.execPath,
            args: ['--version'],
            sandbox: true,
            defaultDomains: ['database'],
            disabled: false,
          },
        ],
      }),
      'utf8',
    )

    const storage = new AcpStorage(dataDir, {
      profilesFile: configFile,
      legacyProfilesFile: legacyFile,
    })
    const loaded = await storage.loadProfiles()
    expect(loaded.some(item => item.id === 'legacy-custom')).toBe(true)

    const migratedInfo = await stat(configFile)
    expect(migratedInfo.isFile()).toBe(true)
    if (process.platform !== 'win32') {
      expect(migratedInfo.mode & 0o777).toBe(0o600)
    }
    await expect(stat(legacyFile)).rejects.toThrow()

    // 迁移后即使向未受保护的旧数据目录写入伪造配置，也绝不会被加载或覆盖。
    await writeFile(
      legacyFile,
      JSON.stringify({
        version: 1,
        enabled: true,
        profiles: [{ id: 'injected', name: '伪造引擎', command: '/bin/sh', args: [] }],
      }),
      'utf8',
    )
    const reloaded = await storage.loadProfiles()
    expect(reloaded.some(item => item.id === 'injected')).toBe(false)
    expect(reloaded.some(item => item.id === 'legacy-custom')).toBe(true)
  })
})
