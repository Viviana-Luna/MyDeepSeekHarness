/**
 * 插件源码转换的工具链子进程执行器与多来源获取模块。
 * 运行在后台 Runtime 进程；封装受控子进程调用（git、npm、esbuild、typert、node --check）
 * 以及 local/git/npm 三类来源的安全复制与固定版本检出；每个子进程受 5 分钟超时与取消信号约束，退出前强制回收。
 */

import { cp, lstat, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  MYDSH_PLUGIN_VERSION,
  type ConversionSource,
  type MydshPluginServicesConfig,
} from './contracts.ts'
import { atomicJson, directoryDigest } from './files.ts'

const COMMAND_TIMEOUT_MS = 300_000
const CHILD_TERMINATE_GRACE_MS = 1_000
const MAX_OUTPUT_CHARS = 64 * 1024
const GIT_COMMIT_HASH_PATTERN = /^[a-f0-9]{40,64}$/u
const NPM_PACKAGE_NAME_PATTERN = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/u

/** 执行单条受控工具链子进程命令的具名参数对象。 */
export interface ToolchainCommandRequest {
  readonly executable: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly signal: AbortSignal
  readonly environment?: NodeJS.ProcessEnv
}

/** 随包 Typert 反射生成器返回的标准输出描述结构。 */
export interface TypertGenerationResult {
  readonly generated: boolean
  readonly package?: string
  readonly exports?: Record<string, unknown>
}

async function resolveFirstExistingPath(candidates: readonly string[]): Promise<string> {
  const checks = await Promise.all(
    candidates.map(candidate =>
      lstat(candidate).then(
        () => candidate,
        () => undefined,
      ),
    ),
  )
  return checks.find((item): item is string => item !== undefined) ?? candidates.at(-1)!
}

/**
 * 封装随核心交付的工具链执行环境，将所有转换子进程纳入 Runtime 统一监督与超时控制。
 */
export class PluginToolchainRunner {
  constructor(private readonly config: MydshPluginServicesConfig) {}

  /** 返回核心归档对应的解包工具链目录路径（非 `.asar` 时原样返回）。 */
  unpackedToolchainDirectory(): string {
    return this.config.toolchainDirectory.toLowerCase().endsWith('.asar')
      ? `${this.config.toolchainDirectory}.unpacked`
      : this.config.toolchainDirectory
  }

  /**
   * 在受控子进程监督器中运行外部工具，统一施加外部取消信号与 5 分钟超时保护。
   * 无论成功或失败都在退出前终止进程并解除输出监听。
   * @throws 缺少子进程监督器、操作取消、执行超时或退出码非零时抛出中文错误。
   */
  async run(request: ToolchainCommandRequest): Promise<string> {
    const { executable, args, cwd, signal, environment = {} } = request
    signal.throwIfAborted()
    if (this.config.subprocess === undefined) {
      throw new Error('插件转换器缺少子进程监督器')
    }
    const deadline = AbortSignal.timeout(COMMAND_TIMEOUT_MS)
    const combinedSignal = AbortSignal.any([signal, deadline])
    const child = this.config.subprocess.spawn({
      argv: [executable, ...args],
      cwd,
      signal: combinedSignal,
      graceMs: CHILD_TERMINATE_GRACE_MS,
      env: { GIT_TERMINAL_PROMPT: '0', ...environment },
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    })
    let output = ''
    const collect = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-MAX_OUTPUT_CHARS)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    try {
      const outcome = await child.done
      if (signal.aborted) throw new Error('插件工具操作已取消。')
      if (deadline.aborted) throw new Error('插件工具执行超时，请检查依赖下载或构建错误。')
      if (outcome.exitCode !== 0) {
        const codeLabel = String(outcome.exitCode ?? '信号退出')
        throw new Error(`插件工具执行失败（${codeLabel}）：${output.trim()}`)
      }
      return output
    } finally {
      child.terminate()
      await child.waitForExit()
      child.stdout?.off('data', collect)
      child.stderr?.off('data', collect)
    }
  }

  /** 使用受控 Node 进程执行随包脚本，隔离 npm 缓存并强制忽略第三方生命周期脚本。 */
  runNode(
    script: string,
    args: readonly string[],
    cwd: string,
    signal: AbortSignal,
  ): Promise<string> {
    return this.run({
      executable: this.config.nodeExecutable,
      args: [script, ...args],
      cwd,
      signal,
      environment: {
        ELECTRON_RUN_AS_NODE: '1',
        npm_config_cache: path.join(this.config.home, 'cache', 'npm'),
        npm_config_ignore_scripts: 'true',
        npm_config_update_notifier: 'false',
        GIT_TERMINAL_PROMPT: '0',
      },
    })
  }

  /** 调用随包 `npm-cli.js` 执行受限依赖安装。 */
  runNpm(args: readonly string[], cwd: string, signal: AbortSignal): Promise<string> {
    return this.runNode(
      path.join(this.config.toolchainDirectory, 'node_modules/npm/bin/npm-cli.js'),
      args,
      cwd,
      signal,
    )
  }

  /** 通过随包 esbuild JS API 同步打包，避免 bin 脚本在打包环境中被替换而失效。 */
  runEsbuild(options: Record<string, unknown>, cwd: string, signal: AbortSignal): Promise<string> {
    return this.run({
      executable: this.config.nodeExecutable,
      args: [
        '-e',
        'require(process.argv[1]).buildSync(JSON.parse(process.argv[2]))',
        path.join(this.unpackedToolchainDirectory(), 'node_modules/esbuild/lib/main.js'),
        JSON.stringify(options),
      ],
      cwd,
      signal,
      environment: { ELECTRON_RUN_AS_NODE: '1' },
    })
  }

  /** 对单个生成产物脚本执行 `node --check` 静态语法检查，不执行业务代码。 */
  checkNodeSyntax(filePath: string, cwd: string, signal: AbortSignal): Promise<string> {
    return this.run({
      executable: this.config.nodeExecutable,
      args: ['--check', filePath],
      cwd,
      signal,
      environment: { ELECTRON_RUN_AS_NODE: '1' },
    })
  }

  /** 解析随包 Typert 反射生成器并生成宿主与远端客户端契约元数据。 */
  async generateTypertReflection(options: {
    readonly sourceDirectory: string
    readonly artifactDirectory: string
    readonly backendConfig: string
    readonly signal: AbortSignal
  }): Promise<TypertGenerationResult> {
    const unpackedRoot = this.unpackedToolchainDirectory()
    const candidates = [
      path.join(unpackedRoot, 'plugin-typert.js'),
      path.join(this.config.toolchainDirectory, 'plugin-typert.js'),
      path.join(this.config.toolchainDirectory, 'packages/runtime/plugin-typert.mjs'),
    ]
    const generator = await resolveFirstExistingPath(candidates)
    const stdout = await this.runNode(
      generator,
      [
        options.sourceDirectory,
        options.artifactDirectory,
        this.config.toolchainDirectory,
        options.backendConfig,
      ],
      options.sourceDirectory,
      options.signal,
    )
    return JSON.parse(stdout.trim()) as TypertGenerationResult
  }
}

async function acquireLocalSource(options: {
  readonly sourcePath: string
  readonly directory: string
  readonly home: string
  readonly signal: AbortSignal
}): Promise<string> {
  const origin = await realpath(options.sourcePath)
  if (!(await lstat(origin)).isDirectory()) {
    throw new Error('转换来源必须是源码目录。')
  }
  const conversionRoot = path.resolve(options.home, 'conversions')
  if (conversionRoot === origin || conversionRoot.startsWith(`${origin}${path.sep}`)) {
    throw new Error('源码目录不能包含 MyDSH 转换工作区。')
  }
  await cp(origin, options.directory, {
    recursive: true,
    filter: async item => {
      options.signal.throwIfAborted()
      const parts = path.relative(origin, item).split(path.sep)
      if (parts.some(part => part === '.git' || part === 'node_modules')) return false
      if ((await lstat(item)).isSymbolicLink()) {
        throw new Error('转换来源包含符号链接，请先准备独立源码副本。')
      }
      return true
    },
  })
  return directoryDigest(options.directory)
}

async function acquireGitSource(options: {
  readonly url: string
  readonly ref: string
  readonly root: string
  readonly directory: string
  readonly runner: PluginToolchainRunner
  readonly signal: AbortSignal
}): Promise<string> {
  const parsed = new URL(options.url)
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    !options.ref ||
    options.ref.startsWith('-')
  ) {
    throw new Error('Git 来源需要无内嵌凭据的 HTTPS 地址和明确分支、标签或提交。')
  }
  const gitExecutable = process.env.MYDSH_GIT_EXECUTABLE ?? 'git'
  await mkdir(options.directory, { recursive: true })
  await options.runner.run({
    executable: gitExecutable,
    args: ['init', '--quiet', options.directory],
    cwd: options.root,
    signal: options.signal,
  })
  await options.runner.run({
    executable: gitExecutable,
    args: ['fetch', '--depth=1', '--', options.url, options.ref],
    cwd: options.directory,
    signal: options.signal,
  })
  const revision = (
    await options.runner.run({
      executable: gitExecutable,
      args: ['rev-parse', 'FETCH_HEAD'],
      cwd: options.directory,
      signal: options.signal,
    })
  ).trim()
  if (!GIT_COMMIT_HASH_PATTERN.test(revision)) {
    throw new Error('无法固定 Git 来源提交。')
  }
  await options.runner.run({
    executable: gitExecutable,
    args: ['-c', 'advice.detachedHead=false', 'checkout', '--detach', revision],
    cwd: options.directory,
    signal: options.signal,
  })
  return revision
}

async function acquireNpmSource(options: {
  readonly name: string
  readonly version: string
  readonly root: string
  readonly directory: string
  readonly runner: PluginToolchainRunner
  readonly signal: AbortSignal
}): Promise<string> {
  if (!NPM_PACKAGE_NAME_PATTERN.test(options.name) || !MYDSH_PLUGIN_VERSION.test(options.version)) {
    throw new Error('npm 来源必须提供有效包名和明确版本，不能使用 latest 等标签。')
  }
  const acquisition = path.join(options.root, 'acquisition')
  await mkdir(acquisition, { recursive: true })
  await atomicJson(path.join(acquisition, 'package.json'), {
    private: true,
    dependencies: { [options.name]: options.version },
  })
  await options.runner.runNpm(
    ['install', '--ignore-scripts', '--no-audit', '--no-fund'],
    acquisition,
    options.signal,
  )
  const packageDir = path.join(acquisition, 'node_modules', options.name)
  await cp(packageDir, options.directory, {
    recursive: true,
    filter: item => !path.relative(packageDir, item).split(path.sep).includes('node_modules'),
  })
  const lock = JSON.parse(await readFile(path.join(acquisition, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, { integrity?: string }>
  }
  const integrity =
    lock.packages?.[`node_modules/${options.name}`]?.integrity ??
    (await directoryDigest(options.directory))
  await rm(acquisition, { recursive: true, force: true })
  return `${options.name}@${options.version}:${integrity}`
}

/**
 * 根据转换来源类型准备独立的隔离源码副本，并返回用于溯源记录的固定修订号或目录摘要。
 * @throws 来源格式不合法、包含符号链接、下载失败或操作被取消时抛出中文错误。
 */
export async function acquireConversionSource(options: {
  readonly source: ConversionSource
  readonly root: string
  readonly directory: string
  readonly home: string
  readonly runner: PluginToolchainRunner
  readonly signal: AbortSignal
}): Promise<string> {
  const { source, root, directory, home, runner, signal } = options
  if (source.kind === 'local') {
    return acquireLocalSource({ sourcePath: source.path, directory, home, signal })
  }
  if (source.kind === 'git') {
    return acquireGitSource({ url: source.url, ref: source.ref, root, directory, runner, signal })
  }
  if (source.kind === 'npm') {
    return acquireNpmSource({
      name: source.name,
      version: source.version,
      root,
      directory,
      runner,
      signal,
    })
  }
  throw new Error('不支持的转换来源。')
}
