/**
 * Windows 私有配置目录权限保护单元测试（运行在 Vitest Node 进程，仅 Windows 启用）：
 * 校验 `protectPrivateDirectory` 对目录与凭据文件的幂等 ACL/完整性标签设置，以及对目录联接的拒绝行为；
 * 使用系统临时目录并在每次测试的 `finally` 块中删除。
 */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { protectPrivateDirectory } from '../packages/runtime/windows-private-directory.mjs'

const execFileAsync = promisify(execFile)

async function withTempDir(prefix, task) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  try {
    await task(root)
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

describe.skipIf(process.platform !== 'win32')('Windows 私有配置目录保护', () => {
  it('幂等设置目录和凭据文件的 Medium NRNW 强制标签并保持凭据原文不变', async () => {
    await withTempDir('mydsh-private-acl-', async root => {
      const configDir = join(root, 'config')
      const credentialsFile = join(configDir, 'credentials.yaml')

      await protectPrivateDirectory(configDir)
      await writeFile(credentialsFile, '验收凭据内容')
      await protectPrivateDirectory(configDir)
      await protectPrivateDirectory(configDir)

      expect(await readFile(credentialsFile, 'utf8')).toBe('验收凭据内容')
      const { stdout } = await execFileAsync('icacls', [credentialsFile], { windowsHide: true })
      expect(stdout).toMatch(/Medium Mandatory Level:\((?:NW,NR|NR,NW)\)/u)
    })
  })

  it('拒绝目录联接重解析点且不触碰其指向的外部文件', async () => {
    await withTempDir('mydsh-private-junction-', async root => {
      const externalDir = join(root, 'outside')
      const externalFile = join(externalDir, '保留.txt')
      const junctionPath = join(root, 'config')

      await mkdir(externalDir)
      await writeFile(externalFile, '保留')
      await symlink(externalDir, junctionPath, 'junction')

      await expect(protectPrivateDirectory(junctionPath)).rejects.toThrow('普通目录')
      expect(await readFile(externalFile, 'utf8')).toBe('保留')
    })
  })
})
