/**
 * 插件 Typert 编译期契约生成器：将单个待转换插件隔离映射为临时单包工作区，生成 `@Remote` 宿主与客户端契约。
 * 运行在构建进程或后台插件转换器的隔离 Node 子进程；临时分析目录在 `finally` 中完整清理。
 */
import { cp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalRuntimePath } from './canonical-path.mjs'

/** Windows 普通账户没有符号链接特权，目录链接改用 junction；lstat 仍把它报告为符号链接。 */
const DIRECTORY_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

/** TypeScript 统一返回正斜杠路径；Windows 的本地路径是反斜杠，比较与写入前先统一。 */
const slash = value => value.replaceAll('\\', '/')

function preferUnpackedPath(targetPath) {
  const unpacked = targetPath.replace(/\.asar(?=[\\/]|$)/iu, '.asar.unpacked')
  return unpacked !== targetPath && existsSync(unpacked) ? unpacked : targetPath
}

/**
 * 将一个扩展临时映射为 Typert 的单包工作区，复用上游分析器与产物格式。
 * 不修改原始源码、不分析全部核心插件，也不以源码反射代替编译期校验。
 * @param {string} sourceInput 待分析源码目录。
 * @param {string} artifact 编译输出产物目录。
 * @param {string} toolchainInput 核心工具链根目录（可为 `runtime.asar` 或解包目录）。
 * @param {string} [configFile='tsconfig.json'] TypeScript 配置文件相对路径。
 */
export async function generatePluginTypert(
  sourceInput,
  artifact,
  toolchainInput,
  configFile = 'tsconfig.json',
) {
  // TypeScript 的模块解析按真实路径记录文件（Windows 上是长路径），调用方传入的短路径无法与它比较，入口统一成规范路径。
  const source = canonicalRuntimePath(sourceInput)
  const toolchain = canonicalRuntimePath(toolchainInput)
  const requireTool = createRequire(join(toolchain, 'package.json'))
  const ts = requireTool('typescript')
  const configPath = join(source, configFile)
  const config = ts.readConfigFile(configPath, ts.sys.readFile)
  if (config.error) throw new Error('无法读取插件 TypeScript 配置。')
  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    dirname(configPath),
    undefined,
    configPath,
  )
  if (parsed.errors.length)
    throw new Error(ts.formatDiagnosticsWithColorAndContext(parsed.errors, diagnosticHost(ts)))
  const program = ts.createProgram(parsed.fileNames, parsed.options)
  const checker = program.getTypeChecker()
  let remoteMethods = 0
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile || !resolve(file.fileName).startsWith(resolve(source) + sep))
      continue
    const visit = node => {
      if (ts.canHaveDecorators(node))
        for (const decorator of ts.getDecorators(node) ?? []) {
          const expression = ts.isCallExpression(decorator.expression)
            ? decorator.expression.expression
            : decorator.expression
          let symbol = checker.getSymbolAtLocation(expression)
          if (symbol && symbol.flags & ts.SymbolFlags.Alias)
            symbol = checker.getAliasedSymbol(symbol)
          if (symbol?.name === 'Remote' || symbol?.name === 'RemoteScope') remoteMethods++
        }
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  if (!remoteMethods) return { generated: false }
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  if (!manifest.exports?.['./typert'] || !manifest.exports?.['./remote'])
    throw new Error(
      '后台声明了 @Remote：package.json 必须公开 ./typert、./remote，并按 MyDSH 插件开发文档列出生成文件；不能使用运行时反射回退。',
    )
  if (typeof manifest.name !== 'string') throw new Error('公开 Remote 的插件必须声明 npm 包名。')
  const compiler = join(dirname(source), '.typert-workspace')
  const packageDirectory = join(compiler, 'packages', 'plugin')
  await rm(compiler, { recursive: true, force: true })
  try {
    await cp(source, packageDirectory, {
      recursive: true,
      filter: file =>
        !relative(source, file)
          .split(sep)
          .some(part => part === 'node_modules' || part === '.git'),
    })
    await symlink(
      join(source, 'node_modules'),
      join(packageDirectory, 'node_modules'),
      DIRECTORY_LINK_TYPE,
    )
    // 上游分析器通过包归属识别 Remote 符号。只登记固定协议的声明快照，不编译核心。
    const protocolDirectory = join(compiler, 'packages', 'protocol')
    const protocolPackage = preferUnpackedPath(
      dirname(requireTool.resolve('@deepseek-ai/dsh-typert-protocol/package.json')),
    )
    await cp(join(protocolPackage, 'types'), join(protocolDirectory, 'types'), { recursive: true })
    const hasRemoteInfo = existsSync(join(protocolDirectory, 'types/remote-info.d.ts'))
    await json(join(protocolDirectory, 'package.json'), {
      name: '@deepseek-ai/dsh-typert-protocol',
      type: 'module',
      exports: {
        '.': './types/index.d.ts',
        './types': './types/types.d.ts',
        ...(hasRemoteInfo ? { './remote-info': './types/remote-info.d.ts' } : {}),
      },
    })
    await json(join(protocolDirectory, 'tsconfig.json'), {
      extends: join(source, configFile),
      compilerOptions: {
        rootDir: protocolDirectory,
        allowImportingTsExtensions: true,
        noEmit: true,
      },
      files: [
        './types/index.d.ts',
        './types/types.d.ts',
        ...(hasRemoteInfo ? ['./types/remote-info.d.ts'] : []),
      ],
      include: [],
      exclude: [],
    })
    const sdkDirectory = join(compiler, 'packages', 'sdk')
    const sdkSource = preferUnpackedPath(dirname(requireTool.resolve('@mydsh/sdk')))
    await mkdir(sdkDirectory, { recursive: true })
    await cp(join(sdkSource, 'index.d.ts'), join(sdkDirectory, 'index.d.ts'))
    await json(join(sdkDirectory, 'package.json'), {
      name: '@mydsh/sdk',
      type: 'module',
      exports: { '.': './index.d.ts' },
    })
    await json(join(sdkDirectory, 'tsconfig.json'), {
      extends: join(source, configFile),
      compilerOptions: {
        rootDir: sdkDirectory,
        allowImportingTsExtensions: true,
        noEmit: true,
      },
      files: ['./index.d.ts'],
      include: [],
      exclude: [],
    })
    const toolchainModules = preferUnpackedPath(join(toolchain, 'node_modules'))
    const sharedModules = existsSync(toolchainModules)
      ? toolchainModules
      : join(source, 'node_modules')
    await symlink(sharedModules, join(sdkDirectory, 'node_modules'), DIRECTORY_LINK_TYPE)
    await symlink(sharedModules, join(protocolDirectory, 'node_modules'), DIRECTORY_LINK_TYPE)
    const paths = {
      ...parsed.options.paths,
      '@mydsh/sdk': ['./packages/sdk/index.d.ts'],
      '@deepseek-ai/dsh-typert-protocol': ['./packages/protocol/types/index.d.ts'],
      '@deepseek-ai/dsh-typert-protocol/types': ['./packages/protocol/types/types.d.ts'],
      ...(hasRemoteInfo
        ? {
            '@deepseek-ai/dsh-typert-protocol/remote-info': [
              './packages/protocol/types/remote-info.d.ts',
            ],
          }
        : {}),
    }
    // references 仅包含当前扩展。原配置通过绝对路径继承，保持用户的模块解析约定。
    // TypeScript 返回正斜杠路径，Windows 上直接与本地反斜杠前缀比较会把全部文件滤掉，先统一再比较与写入。
    const sourcePrefix = `${slash(resolve(source))}/`
    await json(join(packageDirectory, 'tsconfig.json'), {
      extends: join(source, configFile),
      compilerOptions: { rootDir: packageDirectory },
      files: parsed.fileNames
        .filter(file => slash(file).startsWith(sourcePrefix))
        .map(file => slash(relative(source, file))),
      include: [],
      exclude: [],
    })
    await json(join(compiler, 'tsconfig.host.json'), {
      extends: join(source, configFile),
      compilerOptions: { rootDir: compiler, paths, allowImportingTsExtensions: true, noEmit: true },
      files: [],
      include: [],
      references: [
        { path: './packages/plugin/tsconfig.json' },
        { path: './packages/protocol/tsconfig.json' },
        { path: './packages/sdk/tsconfig.json' },
      ],
    })
    const { WorkspaceAnalyzer, FaceModelEmitter } = await import(
      pathToFileURL(requireTool.resolve('@deepseek-ai/dsh-typert-generator')).href
    )
    // 仅分析当前扩展本身：protocol 与 sdk 留在 allRegistrations 中提供装饰器符号归属，
    // 不作为贡献包重复分析，避免宿主依赖包合并扩展 TypertResourceMap 时触发跨 face 拒绝。
    const workspace = new WorkspaceAnalyzer({
      root: compiler,
      packages: [manifest.name],
      faces: ['host'],
      checkDiagnostics: false,
    }).analyze()
    const hostFace = workspace.faces.find(item => item.face === 'host')
    const host =
      hostFace && hostFace.packages.some(item => item.name === manifest.name)
        ? new FaceModelEmitter(hostFace).emit(manifest.name)
        : undefined
    if (!host?.remote)
      throw new Error(
        '检测到 @Remote，但公共导出未生成调用契约。请公开服务入口、显式类型和相关类型子路径。',
      )
    const files = Array.isArray(manifest.files) ? manifest.files : []
    for (const requiredFile of [
      'lib/typert.host.js',
      'lib/typert.host.d.ts',
      'lib/typert.remote-client.js',
      'lib/typert.remote-client.d.ts',
      'lib/typert.remote-client.d.ts.map',
    ]) {
      if (!files.includes(requiredFile)) {
        throw new Error(`typert(host): ${manifest.name} package files must include ${requiredFile}`)
      }
    }
    const directory = join(artifact, 'lib')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'typert.host.js'), host.js)
    await writeFile(join(directory, 'typert.host.d.ts'), host.dts)
    await writeFile(join(directory, 'typert.remote-client.js'), host.remote.js)
    await writeFile(join(directory, 'typert.remote-client.d.ts'), host.remote.dts)
    if (host.remote.dtsMap !== undefined) {
      await writeFile(join(directory, 'typert.remote-client.d.ts.map'), host.remote.dtsMap)
    }
    // 为生成的客户端声明保留插件公开类型；绝不把整个 TypeScript 项目放进产物。
    const declarationProgram = ts.createProgram(parsed.fileNames, {
      ...parsed.options,
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: false,
      declarationMap: false,
      sourceMap: false,
      incremental: false,
      composite: false,
      rewriteRelativeImportExtensions: true,
      rootDir: join(source, 'src'),
      outDir: directory,
    })
    const emitted = declarationProgram.emit()
    if (emitted.emitSkipped || emitted.diagnostics.length)
      throw new Error(
        ts.formatDiagnosticsWithColorAndContext(emitted.diagnostics, diagnosticHost(ts)) ||
          '无法生成插件公开类型声明。',
      )
    const { build } = requireTool('esbuild')
    const registryRequire = createRequire(requireTool.resolve('@deepseek-ai/dsh-typert-registry'))
    // Zod 随生成产物打包；其他插件不需要为了类型校验另行安装运行依赖。
    for (const name of ['typert.host.js', 'typert.remote-client.js']) {
      const file = join(directory, name)
      await build({
        stdin: { contents: await readFile(file, 'utf8'), sourcefile: name, resolveDir: toolchain },
        bundle: true,
        platform: 'neutral',
        format: 'esm',
        target: 'es2022',
        outfile: file,
        alias: { zod: registryRequire.resolve('zod') },
        logLevel: 'silent',
      })
    }
    // 公共类型子路径是客户端声明的组成部分，不能在产物清单中静默删掉。
    const checkTarget = async value => {
      if (typeof value === 'string') {
        if (value === './package.json') return
        if (
          !value.startsWith('./') ||
          value.split('/').includes('..') ||
          value.includes('*') ||
          !(await stat(join(artifact, value)).catch(() => undefined))?.isFile()
        )
          throw new Error(`插件公开导出没有对应构建产物：${value}`)
      } else if (value && typeof value === 'object')
        await Promise.all(Object.values(value).map(checkTarget))
      else throw new Error('插件公开导出必须指向明确的构建文件。')
    }
    await checkTarget(manifest.exports)
    return { generated: true, package: manifest.name, exports: manifest.exports }
  } finally {
    await rm(compiler, { recursive: true, force: true })
  }
}

function diagnosticHost(ts) {
  return {
    getCanonicalFileName: file => file,
    getCurrentDirectory: ts.sys.getCurrentDirectory,
    getNewLine: () => '\n',
  }
}
async function json(file, value) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(value, null, 2) + '\n')
}

if (
  process.argv[1] &&
  canonicalRuntimePath(process.argv[1]) === canonicalRuntimePath(fileURLToPath(import.meta.url))
) {
  const result = await generatePluginTypert(...process.argv.slice(2))
  process.stdout.write(JSON.stringify(result) + '\n')
}
