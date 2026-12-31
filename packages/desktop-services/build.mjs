/**
 * 桌面业务服务构建脚本：在系统临时目录组装隔离的标准包，执行独立 TypeScript 严格校验，
 * 并调用固定版本 Typert 编译器生成 `@mydsh/desktop-services` 宿主与客户端 Remote 契约。
 * 运行在构建进程；临时工作目录在 `finally` 中完整删除，不污染仓库与 renderer 编译边界。
 */
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { generatePluginTypert } from '../runtime/plugin-typert.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const PACKAGE_DIR = import.meta.dirname

const STAGED_SOURCE_DIRECTORIES = [
  'packages/desktop-services/src',
  'src/runtime/workspace',
  'src/runtime/terminal',
  'src/shared',
  'src/runtime/filesystem',
  'src/runtime/github',
]

function buildStagedTsConfig() {
  return {
    compilerOptions: {
      target: 'ES2024',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      lib: ['ES2024', 'DOM'],
      strict: true,
      exactOptionalPropertyTypes: true,
      noUncheckedIndexedAccess: true,
      noImplicitOverride: true,
      noUnusedLocals: true,
      noUnusedParameters: true,
      types: ['node'],
      noEmit: true,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
    },
    files: [
      'src/packages/desktop-services/src/index.ts',
      'src/packages/desktop-services/src/types.ts',
    ],
  }
}

async function stageSourcesForAnalysis(sourceDir, toolchainDir, manifest) {
  await mkdir(sourceDir, { recursive: true })
  // 维持与主仓库一致的相对目录层级，使单一源码在隔离包内无需改写导入路径。
  await Promise.all(
    STAGED_SOURCE_DIRECTORIES.map(relativePath =>
      cp(join(REPO_ROOT, relativePath), join(sourceDir, 'src', relativePath), { recursive: true }),
    ),
  )
  await writeFile(join(sourceDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  // Windows 普通账户无符号链接特权，目录链接使用 junction 以保持跨平台一致构建。
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(join(toolchainDir, 'node_modules'), join(sourceDir, 'node_modules'), linkType)
}

async function verifyStagedTypeScript(ts, sourceDir) {
  const tsConfig = buildStagedTsConfig()
  const configFile = join(sourceDir, 'tsconfig.json')
  await writeFile(configFile, `${JSON.stringify(tsConfig, null, 2)}\n`)

  const parsed = ts.parseJsonConfigFileContent(tsConfig, ts.sys, sourceDir, undefined, configFile)
  const program = ts.createProgram(parsed.fileNames, parsed.options)
  const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)]
  if (diagnostics.length === 0) return

  throw new Error(
    ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: file => file,
      getCurrentDirectory: () => sourceDir,
      getNewLine: () => '\n',
    }),
  )
}

/**
 * 构建 `@mydsh/desktop-services` 编译产物与 Typert 宿主/客户端契约。
 * 调用前 `toolchain` 目录须已具备固定版本 Cordis、Typert、TypeScript、esbuild 及 `@mydsh/sdk`。
 * @param {string} toolchain 工具链根目录（含 `package.json` 与 `node_modules`）。
 * @param {string} destination 目标产物输出目录。
 * @returns {Promise<string>} 构建完成后的产物目录路径。
 * @throws TypeScript 严格校验失败或未生成 Remote 契约时抛出错误。
 */
export async function buildDesktopServices(toolchain, destination) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'mydsh-desktop-services-'))
  const stagedSource = join(workspaceRoot, 'source')
  const requireFromToolchain = createRequire(join(toolchain, 'package.json'))
  const ts = requireFromToolchain('typescript')

  try {
    const manifest = JSON.parse(await readFile(join(PACKAGE_DIR, 'package.json'), 'utf8'))
    await stageSourcesForAnalysis(stagedSource, toolchain, manifest)
    await verifyStagedTypeScript(ts, stagedSource)

    await mkdir(destination, { recursive: true })
    await writeFile(join(destination, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    await cp(join(PACKAGE_DIR, 'README.md'), join(destination, 'README.md'))

    const outcome = await generatePluginTypert(stagedSource, destination, toolchain)
    if (!outcome.generated) {
      throw new Error('桌面核心服务没有生成 Remote 契约')
    }
    return destination
  } finally {
    await rm(workspaceRoot, { recursive: true, force: true })
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const toolchainDir = resolve(process.argv[2] ?? REPO_ROOT)
  const outputDir = resolve(process.argv[3] ?? join(REPO_ROOT, 'lib/desktop-services'))
  await buildDesktopServices(toolchainDir, outputDir)
  console.log(`桌面核心服务与 Remote 契约已构建：${outputDir}`)
}
