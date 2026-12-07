/**
 * `@mydsh/acp` 的 Typert 契约构建器：在隔离临时目录生成宿主与客户端 Remote 契约。
 * 运行在构建进程；临时分析目录在 `finally` 中完整清理。
 */
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { generatePluginTypert } from '../../runtime/plugin-typert.mjs'

/**
 * 为 `@mydsh/acp` 生成严格的 Typert Remote 契约产物。
 * 调用方需传入包含完整 `node_modules` 工具链的暂存目录。
 * @throws 当未检测到 `@Remote` 声明或契约生成失败时抛出。
 */
export async function buildAcp(toolchain) {
  const temporary = await mkdtemp(join(tmpdir(), 'mydsh-acp-contract-'))
  const source = join(temporary, 'source')
  try {
    await cp(import.meta.dirname, source, {
      recursive: true,
      filter: path =>
        !['node_modules', 'lib'].some(name => path === join(import.meta.dirname, name)),
    })
    await symlink(
      join(toolchain, 'node_modules'),
      join(source, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    await writeFile(
      join(source, 'tsconfig.json'),
      JSON.stringify({
        extends: resolve(import.meta.dirname, '../../../tsconfig.json'),
        compilerOptions: { rootDir: 'src', noEmit: true },
        include: ['src'],
      }),
    )
    const result = await generatePluginTypert(source, import.meta.dirname, toolchain)
    if (!result.generated) throw new Error('ACP 服务未生成 Remote 契约')
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
