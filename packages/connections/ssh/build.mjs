/**
 * SSH 插件构建脚本：运行在离线核心构建阶段，将当前包源码暂存到隔离临时目录，
 * 调用公共 Typert 生成器输出宿主与远端客户端契约，并在结束时回收临时目录。
 */
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { generatePluginTypert } from '../../runtime/plugin-typert.mjs'

const EXCLUDED_TOP_LEVEL = new Set(['node_modules', 'lib'])

async function stagePackageSource(packageRoot, stagingSource, toolchain) {
  await cp(packageRoot, stagingSource, {
    recursive: true,
    filter: entryPath => {
      for (const excluded of EXCLUDED_TOP_LEVEL) {
        if (entryPath === join(packageRoot, excluded)) return false
      }
      return true
    },
  })
  // Windows 普通用户无符号链接权限，目录挂载统一采用 junction。
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(join(toolchain, 'node_modules'), join(stagingSource, 'node_modules'), linkType)
  await writeFile(
    join(stagingSource, 'tsconfig.json'),
    JSON.stringify({
      extends: resolve(packageRoot, '../../../tsconfig.json'),
      compilerOptions: { rootDir: 'src', noEmit: true },
      include: ['src'],
    }),
  )
}

/**
 * 为 `@mydsh/ssh` 生成编译期 Typert 宿主与远端契约产物，并确保临时分析目录始终清理。
 * @param {string} toolchain 核心工具链根目录路径。
 * @throws 未检测到或未能生成 SSH Remote 契约时抛出。
 */
export async function buildSsh(toolchain) {
  const packageRoot = import.meta.dirname
  const workspaceDir = await mkdtemp(join(tmpdir(), 'mydsh-ssh-contract-'))
  const stagingSource = join(workspaceDir, 'source')
  try {
    await stagePackageSource(packageRoot, stagingSource, toolchain)
    const outcome = await generatePluginTypert(stagingSource, packageRoot, toolchain)
    if (!outcome.generated) throw new Error('SSH 服务未生成 Remote 契约')
  } finally {
    await rm(workspaceDir, { recursive: true, force: true })
  }
}
