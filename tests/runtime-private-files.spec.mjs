/**
 * 运行时私有配置文件隔离单元测试（运行在 Vitest Node 进程）：
 * 校验 `privateFileSystem` 拦截直接与符号链接/联接读取私有凭据文件，
 * 并在 macOS 下校验 `privateProcessSpec`（含已有 Seatbelt 沙箱包装）阻止子进程访问私有目录；
 * 使用系统临时目录与 Cordis 上下文，执行完毕在 `finally` 中释放。
 */
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { LocalFileSystem } from '../packages/fs/fs-local/lib/index.js'
import { privateFileSystem, privateProcessSpec } from '../packages/runtime/private-files.mjs'
import { seatbeltProfileArgs } from '../packages/sandbox/sandbox-local/lib/profiles.js'

async function createPrivateFileFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mydsh-private-test-')))
  const configDir = join(root, 'config')
  const workDir = join(root, 'work')
  const credentialsFile = join(configDir, 'credentials.yaml')
  const normalFile = join(workDir, 'normal')

  await mkdir(configDir)
  await mkdir(workDir)
  await writeFile(credentialsFile, 'fixture-private-only', { mode: 0o600 })
  await writeFile(normalFile, '普通文件')

  // Windows 非开发者模式无法创建文件符号链接，使用目录联接指向 config 同样能验证别名逃逸拦截。
  let aliasPath = join(workDir, 'alias')
  if (process.platform === 'win32') {
    const aliasDir = join(workDir, 'alias-dir')
    await symlink(configDir, aliasDir, 'junction')
    aliasPath = join(aliasDir, 'credentials.yaml')
  } else {
    await symlink(credentialsFile, aliasPath)
  }

  return { root, configDir, workDir, credentialsFile, normalFile, aliasPath }
}

function runWrappedCommand(argv, configDir) {
  const wrapped = privateProcessSpec({ argv }, configDir)
  return spawnSync(wrapped.argv[0], wrapped.argv.slice(1), {
    encoding: 'utf8',
    timeout: 5_000,
  })
}

describe('MyDSH 私有配置文件防护', () => {
  it('文件服务与 macOS 子进程沙箱同时阻断私有配置访问并放行普通工作区文件', async () => {
    const fixture = await createPrivateFileFixture()
    const ctx = new Context()

    try {
      await ctx
        .plugin(privateFileSystem(LocalFileSystem, fixture.configDir), {
          cwd: fixture.workDir,
        })
        .await()

      expect(await ctx.fs.readText(await ctx.fs.resolve('normal'))).toBe('普通文件')
      await expect(ctx.fs.resolve(fixture.credentialsFile)).rejects.toThrow('私有配置')
      await expect(ctx.fs.resolve(fixture.aliasPath)).rejects.toThrow('私有配置')
      await expect(
        ctx.fs.readText({
          targetKey: fixture.credentialsFile,
          displayPath: fixture.credentialsFile,
        }),
      ).rejects.toThrow('私有配置')

      if (process.platform === 'darwin') {
        expect(runWrappedCommand(['/bin/cat', fixture.normalFile], fixture.configDir).stdout).toBe(
          '普通文件',
        )
        expect(
          runWrappedCommand(['/bin/cat', fixture.credentialsFile], fixture.configDir).status,
        ).not.toBe(0)
        expect(runWrappedCommand(['/bin/cat', fixture.aliasPath], fixture.configDir).stdout).toBe(
          '',
        )

        const nestedSandboxedArgv = [
          '/usr/bin/sandbox-exec',
          ...seatbeltProfileArgs({ mode: 'workspace-write', workspaceRoot: fixture.workDir }),
          '--',
          '/bin/cat',
          fixture.credentialsFile,
        ]
        expect(runWrappedCommand(nestedSandboxedArgv, fixture.configDir).status).not.toBe(0)
      }
    } finally {
      await ctx.fiber.dispose()
      await rm(fixture.root, { recursive: true, force: true })
    }
  })
})
