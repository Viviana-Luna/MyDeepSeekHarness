/**
 * 数据库模块构建脚本：在离线核心构建阶段生成 `@mydsh/database` 的 Typert `@Remote` 宿主与客户端契约。
 * 运行在构建 Node 进程；拥有临时隔离工作目录，无论成功或失败均在 `finally` 中回收。
 */
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { generatePluginTypert } from '../../runtime/plugin-typert.mjs'

const PACKAGE_ROOT = import.meta.dirname
const EXCLUDED_DIRS = new Set(['node_modules', 'lib'])
const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

function shouldCopyEntry(entryPath) {
  for (const name of EXCLUDED_DIRS) {
    if (entryPath === join(PACKAGE_ROOT, name)) return false
  }
  return true
}

/**
 * 将 `@mydsh/database` 源码复制到临时隔离目录并调用固定版本 Typert 生成器输出远程契约到 `lib/`。
 * @param {string} toolchain 核心构建暂存目录（需包含 `node_modules` 与 `package.json`）。
 * @throws 未能生成 Remote 契约或编译期类型校验失败时抛出；临时目录在退出前自动清理。
 */
export async function buildDatabase(toolchain) {
  const stagingRoot = await mkdtemp(join(tmpdir(), 'mydsh-database-contract-'))
  const stagedSource = join(stagingRoot, 'source')
  try {
    await cp(PACKAGE_ROOT, stagedSource, {
      recursive: true,
      filter: shouldCopyEntry,
    })
    await symlink(join(toolchain, 'node_modules'), join(stagedSource, 'node_modules'), LINK_TYPE)
    const tsconfig = {
      extends: resolve(PACKAGE_ROOT, '../../../tsconfig.json'),
      compilerOptions: { rootDir: 'src', noEmit: true },
      include: ['src'],
    }
    await writeFile(join(stagedSource, 'tsconfig.json'), `${JSON.stringify(tsconfig, null, 2)}\n`)
    const outcome = await generatePluginTypert(stagedSource, PACKAGE_ROOT, toolchain)
    if (!outcome.generated) throw new Error('数据库服务未生成 Remote 契约')
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
  }
}
