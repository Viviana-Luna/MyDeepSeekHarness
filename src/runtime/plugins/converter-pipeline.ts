/**
 * 插件源码转换的静态验证与产物构建流水线。
 * 运行在后台 Runtime 进程；负责隔离依赖装配、TypeScript 类型检查、esbuild 打包、
 * Typert 契约生成、清单校验、静态语法检查及溯源元数据写入，不持有常驻句柄。
 */

import { lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { requirePluginId, type ConversionRecord } from './contracts.ts'
import type { PluginToolchainRunner, TypertGenerationResult } from './converter-runner.ts'
import { atomicJson, pluginFile, readManifest, runSequential } from './files.ts'

const SHARED_HOST_MODULES = [
  'react',
  'react-dom',
  '@types/react',
  '@types/react-dom',
  '@deepseek-ai/cordis',
  '@mydsh/ui',
  '@mydsh/sdk',
] as const

const BUNDLE_EXTERNAL_MODULES = [
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@mydsh/ui',
  '@mydsh/sdk',
] as const

// Windows 普通账户不具备符号链接特权，目录链接使用 junction；lstat 仍会将其识别为符号链接。
const DIRECTORY_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'
const BACKEND_REQUIRE_BANNER =
  'import { createRequire as __mydshCreateRequire } from "node:module"; const require = __mydshCreateRequire(import.meta.url);'

interface PluginPackageJson {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  mydshBuild?: {
    backend?: string
    frontend?: string
    tsconfig?: string
    tsconfigBackend?: string
    tsconfigFrontend?: string
  }
}

interface ValidatedSourceInputs {
  readonly manifestRaw: Record<string, unknown>
  readonly pluginId: string
  readonly dependencies: Record<string, string>
  readonly backend?: string
  readonly frontend?: string
  readonly backendConfig: string
  readonly tsconfigs: readonly string[]
}

async function resolveValidationInputs(sourceDirectory: string): Promise<ValidatedSourceInputs> {
  const pkgPath = await pluginFile(sourceDirectory, 'package.json')
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as PluginPackageJson
  const buildSpec = pkg.mydshBuild
  if (!buildSpec || (!buildSpec.backend && !buildSpec.frontend)) {
    throw new Error('请先重写插件，并在 package.json 的 mydshBuild 中声明后台或前端源码入口。')
  }
  const manifestRaw = JSON.parse(
    await readFile(await pluginFile(sourceDirectory, 'mydsh.plugin.json'), 'utf8'),
  ) as Record<string, unknown>
  if (typeof manifestRaw.id !== 'string') {
    throw new Error('请先提供有效的 MyDSH 插件清单。')
  }
  const pluginId = requirePluginId(manifestRaw.id)
  const backend = buildSpec.backend
    ? await pluginFile(sourceDirectory, buildSpec.backend)
    : undefined
  const frontend = buildSpec.frontend
    ? await pluginFile(sourceDirectory, buildSpec.frontend)
    : undefined
  const backendConfig = buildSpec.tsconfigBackend ?? buildSpec.tsconfig ?? 'tsconfig.json'
  const frontendConfig = buildSpec.tsconfigFrontend ?? buildSpec.tsconfig ?? 'tsconfig.json'
  const configNames = [
    ...new Set([...(backend ? [backendConfig] : []), ...(frontend ? [frontendConfig] : [])]),
  ]
  const tsconfigs = await Promise.all(configNames.map(file => pluginFile(sourceDirectory, file)))
  return {
    manifestRaw,
    pluginId,
    dependencies: { ...pkg.dependencies, ...pkg.devDependencies },
    ...(backend ? { backend } : {}),
    ...(frontend ? { frontend } : {}),
    backendConfig,
    tsconfigs,
  }
}

async function resolveSharedModulePath(
  unpackedRoot: string,
  toolchainDirectory: string,
  moduleName: string,
): Promise<string | undefined> {
  const candidates = [
    path.join(unpackedRoot, 'node_modules', moduleName),
    path.join(toolchainDirectory, 'node_modules', moduleName),
  ]
  const resolved = await Promise.all(
    candidates.map(candidate =>
      lstat(candidate).then(
        () => candidate,
        () => undefined,
      ),
    ),
  )
  return resolved.find((item): item is string => item !== undefined)
}

async function prepareIsolatedDependencies(options: {
  readonly root: string
  readonly sourceDirectory: string
  readonly dependencies: Record<string, string>
  readonly runner: PluginToolchainRunner
  readonly toolchainDirectory: string
  readonly signal: AbortSignal
}): Promise<void> {
  const isolated = path.join(options.root, 'dependencies')
  await mkdir(isolated, { recursive: true })
  const sharedSet = new Set<string>(SHARED_HOST_MODULES)
  const ownDependencies = Object.fromEntries(
    Object.entries(options.dependencies).filter(([name]) => !sharedSet.has(name)),
  )
  await atomicJson(path.join(isolated, 'package.json'), {
    private: true,
    dependencies: ownDependencies,
  })
  if (Object.keys(ownDependencies).length > 0) {
    await options.runner.runNpm(
      ['install', '--ignore-scripts', '--no-audit', '--no-fund'],
      isolated,
      options.signal,
    )
  }
  const modulesDir = path.join(isolated, 'node_modules')
  await mkdir(modulesDir, { recursive: true })
  const unpackedRoot = options.runner.unpackedToolchainDirectory()
  await runSequential(SHARED_HOST_MODULES, async moduleName => {
    const source = await resolveSharedModulePath(
      unpackedRoot,
      options.toolchainDirectory,
      moduleName,
    )
    if (source === undefined) return
    const destination = path.join(modulesDir, moduleName)
    await mkdir(path.dirname(destination), { recursive: true })
    await rm(destination, { recursive: true, force: true })
    await symlink(source, destination, DIRECTORY_LINK_TYPE)
  })
  const sourceModules = path.join(options.sourceDirectory, 'node_modules')
  await rm(sourceModules, { recursive: true, force: true })
  await symlink(modulesDir, sourceModules, DIRECTORY_LINK_TYPE)
}

async function compilePluginBundles(options: {
  readonly inputs: ValidatedSourceInputs
  readonly sourceDirectory: string
  readonly artifactDirectory: string
  readonly runner: PluginToolchainRunner
  readonly signal: AbortSignal
}): Promise<void> {
  const { inputs, sourceDirectory, artifactDirectory, runner, signal } = options
  await rm(artifactDirectory, { recursive: true, force: true })
  await mkdir(path.join(artifactDirectory, 'dist'), { recursive: true })
  if (inputs.backend) {
    await runner.runEsbuild(
      {
        entryPoints: [inputs.backend],
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node24',
        outfile: path.join(artifactDirectory, 'dist/backend.js'),
        external: [...BUNDLE_EXTERNAL_MODULES],
        banner: { js: BACKEND_REQUIRE_BANNER },
      },
      sourceDirectory,
      signal,
    )
  }
  if (inputs.frontend) {
    const output = path.join(artifactDirectory, 'dist/frontend.js')
    await runner.runEsbuild(
      {
        entryPoints: [inputs.frontend],
        bundle: true,
        platform: 'browser',
        format: 'cjs',
        target: 'es2022',
        outfile: output,
        external: [...BUNDLE_EXTERNAL_MODULES],
      },
      sourceDirectory,
      signal,
    )
    const compiled = await readFile(output, 'utf8')
    // 宿主提供共享模块实例；扩展脚本只登记工厂函数，加载脚本本身不直接执行业务逻辑。
    const wrapped = `globalThis.__MYDSH_PLUGINS__.define(${JSON.stringify(inputs.pluginId)}, function(require, module, exports) {\n${compiled}\n});\n`
    await writeFile(output, wrapped)
  }
}

async function hasGeneratedFrontendStyles(artifactDirectory: string): Promise<boolean> {
  try {
    return (await lstat(path.join(artifactDirectory, 'dist/frontend.css'))).isFile()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function writeArtifactManifestsAndVerify(options: {
  readonly record: ConversionRecord
  readonly inputs: ValidatedSourceInputs
  readonly artifactDirectory: string
  readonly runner: PluginToolchainRunner
  readonly signal: AbortSignal
}): Promise<void> {
  const { record, inputs, artifactDirectory, runner, signal } = options
  const generatedManifest: Record<string, unknown> = { ...inputs.manifestRaw }
  delete generatedManifest.backend
  delete generatedManifest.frontend
  delete generatedManifest.styles
  if (inputs.backend) generatedManifest.backend = 'dist/backend.js'
  if (inputs.frontend) generatedManifest.frontend = 'dist/frontend.js'
  if (await hasGeneratedFrontendStyles(artifactDirectory)) {
    generatedManifest.styles = ['dist/frontend.css']
  }
  await atomicJson(path.join(artifactDirectory, 'mydsh.plugin.json'), generatedManifest)

  let reflection: TypertGenerationResult = { generated: false }
  if (inputs.backend) {
    reflection = await runner.generateTypertReflection({
      sourceDirectory: record.directory,
      artifactDirectory,
      backendConfig: inputs.backendConfig,
      signal,
    })
  }
  await atomicJson(path.join(artifactDirectory, 'package.json'), {
    name: reflection.package ?? inputs.pluginId,
    version: inputs.manifestRaw.version,
    type: 'module',
    private: true,
    ...(reflection.generated
      ? {
          exports: {
            '.': { types: './lib/index.d.ts', default: './dist/backend.js' },
            ...reflection.exports,
          },
          files: ['dist', 'lib'],
        }
      : {}),
  })
  await readManifest(artifactDirectory)

  // 验证阶段仅执行静态语法检查，不运行待安装插件代码以避免未授权副作用。
  const builtEntries = [
    ...(inputs.backend ? ['backend.js'] : []),
    ...(inputs.frontend ? ['frontend.js'] : []),
  ]
  await runSequential(builtEntries, async entry => {
    await runner.checkNodeSyntax(
      path.join(artifactDirectory, 'dist', entry),
      record.directory,
      signal,
    )
  })
  await atomicJson(path.join(artifactDirectory, 'mydsh.provenance.json'), {
    source: record.source,
    revision: record.revision,
    validatedAt: new Date().toISOString(),
    validation: [
      'typescript',
      'esbuild',
      'node-syntax',
      ...(reflection.generated ? ['typert-host', 'typert-remote-client'] : []),
    ],
  })
}

/**
 * 执行完整的转换验证流水线：解析清单与入口、装配隔离依赖、TypeScript 类型检查、
 * esbuild 打包、Typert 契约生成、清单复核、语法检查及溯源记录落盘。
 * @throws 任意构建、类型、契约或清单校验步骤失败时抛出中文错误。
 */
export async function executeValidationPipeline(options: {
  readonly record: ConversionRecord
  readonly root: string
  readonly artifactDirectory: string
  readonly runner: PluginToolchainRunner
  readonly toolchainDirectory: string
  readonly signal: AbortSignal
}): Promise<void> {
  const { record, root, artifactDirectory, runner, toolchainDirectory, signal } = options
  const inputs = await resolveValidationInputs(record.directory)
  await prepareIsolatedDependencies({
    root,
    sourceDirectory: record.directory,
    dependencies: inputs.dependencies,
    runner,
    toolchainDirectory,
    signal,
  })
  const tscBinary = path.join(
    runner.unpackedToolchainDirectory(),
    'node_modules/typescript/bin/tsc',
  )
  await runSequential(inputs.tsconfigs, async tsconfig => {
    await runner.runNode(tscBinary, ['--project', tsconfig, '--noEmit'], record.directory, signal)
  })
  await compilePluginBundles({
    inputs,
    sourceDirectory: record.directory,
    artifactDirectory,
    runner,
    signal,
  })
  await writeArtifactManifestsAndVerify({ record, inputs, artifactDirectory, runner, signal })
}
