/**
 * `@mydsh/llm-chatgpt` 的 Typert 契约构建脚本：在隔离临时目录分析 `@Remote` 方法，
 * 并把宿主与客户端 Remote 校验产物输出回本包 `lib/` 目录。
 * 运行在构建进程；临时目录在 `finally` 中无条件清理。
 */
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { generatePluginTypert } from '../../runtime/plugin-typert.mjs'

const PACKAGE_ROOT = import.meta.dirname
const STAGING_EXCLUDES = new Set(['node_modules', 'lib'])

function shouldCopyEntry(entryPath) {
  for (const excluded of STAGING_EXCLUDES) {
    if (entryPath === join(PACKAGE_ROOT, excluded)) return false
  }
  return true
}

function buildStagedTsConfig() {
  return JSON.stringify({
    extends: resolve(PACKAGE_ROOT, '../../../tsconfig.json'),
    compilerOptions: { rootDir: 'src', noEmit: true },
    include: ['src'],
  })
}

/**
 * 为 ChatGPT 订阅服务生成编译期 Typert Remote 契约。
 * 调用方需传入包含完整依赖工具链的目录；分析工作区只存在于系统临时目录。
 * @param {string} toolchain 包含 `node_modules` 的核心工具链目录。
 * @returns {Promise<void>}
 * @throws 未检测到 `@Remote` 声明或契约生成失败时抛出。
 */
export async function buildChatGPT(toolchain) {
  const stagingRoot = await mkdtemp(join(tmpdir(), 'mydsh-chatgpt-contract-'))
  const stagedSource = join(stagingRoot, 'source')
  // Windows 普通账户创建目录符号链接需特权，统一改为 junction。
  const linkKind = process.platform === 'win32' ? 'junction' : 'dir'

  try {
    await cp(PACKAGE_ROOT, stagedSource, {
      recursive: true,
      filter: shouldCopyEntry,
    })
    await symlink(join(toolchain, 'node_modules'), join(stagedSource, 'node_modules'), linkKind)
    await writeFile(join(stagedSource, 'tsconfig.json'), buildStagedTsConfig())
    const outcome = await generatePluginTypert(stagedSource, PACKAGE_ROOT, toolchain)
    if (!outcome.generated) {
      throw new Error('ChatGPT 订阅服务未生成 Remote 契约')
    }
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
  }
}
