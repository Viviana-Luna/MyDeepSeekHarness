/**
 * 插件 Typert 编译期契约生成器：将单个待构建或待转换扩展映射至隔离临时工作区，
 * 调用固定版本 Typert 分析器生成 `@Remote` 宿主与客户端契约并校验公开导出产物。
 * 运行在构建进程或插件转换器的隔离 Node 子进程；临时 `.typert-workspace` 目录在 `finally` 中回收。
 */
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalRuntimePath } from './canonical-path.mjs'

// Windows 普通账户无符号链接特权，目录链接统一使用 junction，lstat 仍会将其识别为链接。
const DIRECTORY_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

const REQUIRED_TYPERT_FILES = [
  'lib/typert.host.js',
  'lib/typert.host.d.ts',
  'lib/typert.remote-client.js',
  'lib/typert.remote-client.d.ts',
  'lib/typert.remote-client.d.ts.map',
]

function toPosixPath(targetPath) {
  return targetPath.replaceAll('\\', '/')
}

function preferUnpackedAsarPath(targetPath) {
  const unpacked = targetPath.replace(/\.asar(?=[\\/]|$)/iu, '.asar.unpacked')
  return unpacked !== targetPath && existsSync(unpacked) ? unpacked : targetPath
}

function createDiagnosticHost(ts) {
  return {
    getCanonicalFileName: file => file,
    getCurrentDirectory: ts.sys.getCurrentDirectory,
    getNewLine: () => '\n',
  }
}

async function writeJsonFile(filePath, payload) {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`)
}

function parsePluginTsConfig(ts, sourceDir, configFile) {
  const configPath = join(sourceDir, configFile)
  const raw = ts.readConfigFile(configPath, ts.sys.readFile)
  if (raw.error) throw new Error('无法读取插件 TypeScript 配置。')

  const parsed = ts.parseJsonConfigFileContent(
    raw.config,
    ts.sys,
    dirname(configPath),
    undefined,
    configPath,
  )
  if (parsed.errors.length > 0) {
    throw new Error(
      ts.formatDiagnosticsWithColorAndContext(parsed.errors, createDiagnosticHost(ts)),
    )
  }
  return { configPath, parsed }
}

function hasRemoteDecorator(ts, checker, node) {
  if (!ts.canHaveDecorators(node)) return false
  let count = 0
  for (const decorator of ts.getDecorators(node) ?? []) {
    const targetExpr = ts.isCallExpression(decorator.expression)
      ? decorator.expression.expression
      : decorator.expression
    let symbol = checker.getSymbolAtLocation(targetExpr)
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
      symbol = checker.getAliasedSymbol(symbol)
    }
    if (symbol?.name === 'Remote' || symbol?.name === 'RemoteScope') {
      count += 1
    }
  }
  return count
}

function countRemoteDeclarations(ts, parsed, sourceDir) {
  const program = ts.createProgram(parsed.fileNames, parsed.options)
  const checker = program.getTypeChecker()
  const sourceBoundary = resolve(sourceDir) + sep
  let total = 0

  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile || !resolve(sourceFile.fileName).startsWith(sourceBoundary)) {
      continue
    }
    const traverse = node => {
      total += hasRemoteDecorator(ts, checker, node)
      ts.forEachChild(node, traverse)
    }
    traverse(sourceFile)
  }
  return total
}

function assertRemoteManifestReady(manifest) {
  if (!manifest.exports?.['./typert'] || !manifest.exports?.['./remote']) {
    throw new Error(
      '后台声明了 @Remote：package.json 必须公开 ./typert、./remote，并按 MyDSH 插件开发文档列出生成文件；不能使用运行时反射回退。',
    )
  }
  if (typeof manifest.name !== 'string') {
    throw new Error('公开 Remote 的插件必须声明 npm 包名。')
  }
}

async function stagePluginSourcePackage({ workspaceDir, sourceDir, configPath, parsed }) {
  const packageDir = join(workspaceDir, 'packages', 'plugin')
  await cp(sourceDir, packageDir, {
    recursive: true,
    filter: file =>
      !relative(sourceDir, file)
        .split(sep)
        .some(segment => segment === 'node_modules' || segment === '.git'),
  })
  await symlink(
    join(sourceDir, 'node_modules'),
    join(packageDir, 'node_modules'),
    DIRECTORY_LINK_TYPE,
  )

  // TypeScript 始终返回正斜杠路径，Windows 上比较前必须先统一分隔符，否则会把全部文件滤掉。
  const sourcePrefix = `${toPosixPath(resolve(sourceDir))}/`
  const relativeFiles = parsed.fileNames
    .filter(file => toPosixPath(file).startsWith(sourcePrefix))
    .map(file => toPosixPath(relative(sourceDir, file)))

  await writeJsonFile(join(packageDir, 'tsconfig.json'), {
    extends: configPath,
    compilerOptions: { rootDir: packageDir },
    files: relativeFiles,
    include: [],
    exclude: [],
  })
}

async function stageProtocolAndSdkStubs({
  workspaceDir,
  sourceDir,
  toolchainDir,
  configPath,
  requireTool,
}) {
  // 上游分析器按包归属识别 @Remote 符号；仅挂载声明快照，避免编译整个核心仓库。
  const protocolDir = join(workspaceDir, 'packages', 'protocol')
  const protocolRoot = preferUnpackedAsarPath(
    dirname(requireTool.resolve('@deepseek-ai/dsh-typert-protocol/package.json')),
  )
  await cp(join(protocolRoot, 'types'), join(protocolDir, 'types'), { recursive: true })
  const hasRemoteInfo = existsSync(join(protocolDir, 'types/remote-info.d.ts'))
  await writeJsonFile(join(protocolDir, 'package.json'), {
    name: '@deepseek-ai/dsh-typert-protocol',
    type: 'module',
    exports: {
      '.': './types/index.d.ts',
      './types': './types/types.d.ts',
      ...(hasRemoteInfo ? { './remote-info': './types/remote-info.d.ts' } : {}),
    },
  })
  await writeJsonFile(join(protocolDir, 'tsconfig.json'), {
    extends: configPath,
    compilerOptions: { rootDir: protocolDir, allowImportingTsExtensions: true, noEmit: true },
    files: [
      './types/index.d.ts',
      './types/types.d.ts',
      ...(hasRemoteInfo ? ['./types/remote-info.d.ts'] : []),
    ],
    include: [],
    exclude: [],
  })

  const sdkDir = join(workspaceDir, 'packages', 'sdk')
  const sdkRoot = preferUnpackedAsarPath(dirname(requireTool.resolve('@mydsh/sdk')))
  await mkdir(sdkDir, { recursive: true })
  await cp(join(sdkRoot, 'index.d.ts'), join(sdkDir, 'index.d.ts'))
  await writeJsonFile(join(sdkDir, 'package.json'), {
    name: '@mydsh/sdk',
    type: 'module',
    exports: { '.': './index.d.ts' },
  })
  await writeJsonFile(join(sdkDir, 'tsconfig.json'), {
    extends: configPath,
    compilerOptions: { rootDir: sdkDir, allowImportingTsExtensions: true, noEmit: true },
    files: ['./index.d.ts'],
    include: [],
    exclude: [],
  })

  const toolchainModules = preferUnpackedAsarPath(join(toolchainDir, 'node_modules'))
  const sharedModules = existsSync(toolchainModules)
    ? toolchainModules
    : join(sourceDir, 'node_modules')
  await symlink(sharedModules, join(sdkDir, 'node_modules'), DIRECTORY_LINK_TYPE)
  await symlink(sharedModules, join(protocolDir, 'node_modules'), DIRECTORY_LINK_TYPE)
  return hasRemoteInfo
}

async function writeHostWorkspaceTsConfig({ workspaceDir, configPath, parsed, hasRemoteInfo }) {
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

  await writeJsonFile(join(workspaceDir, 'tsconfig.host.json'), {
    extends: configPath,
    compilerOptions: {
      rootDir: workspaceDir,
      paths,
      allowImportingTsExtensions: true,
      noEmit: true,
    },
    files: [],
    include: [],
    references: [
      { path: './packages/plugin/tsconfig.json' },
      { path: './packages/protocol/tsconfig.json' },
      { path: './packages/sdk/tsconfig.json' },
    ],
  })
}

async function emitTypertContracts({ workspaceDir, manifest, artifactDir, requireTool }) {
  const { WorkspaceAnalyzer, FaceModelEmitter } = await import(
    pathToFileURL(requireTool.resolve('@deepseek-ai/dsh-typert-generator')).href
  )
  // 仅对当前扩展执行贡献分析；protocol 与 sdk 留在工作区提供符号归属，避免跨 face 冲突。
  const workspace = new WorkspaceAnalyzer({
    root: workspaceDir,
    packages: [manifest.name],
    faces: ['host'],
    checkDiagnostics: false,
  }).analyze()
  const hostFace = workspace.faces.find(face => face.face === 'host')
  const hasPackage = Boolean(hostFace?.packages.some(pkg => pkg.name === manifest.name))
  const hostModel = hasPackage ? new FaceModelEmitter(hostFace).emit(manifest.name) : undefined
  if (!hostModel?.remote) {
    throw new Error(
      '检测到 @Remote，但公共导出未生成调用契约。请公开服务入口、显式类型和相关类型子路径。',
    )
  }

  const declaredFiles = Array.isArray(manifest.files) ? manifest.files : []
  for (const requiredFile of REQUIRED_TYPERT_FILES) {
    if (!declaredFiles.includes(requiredFile)) {
      throw new Error(`typert(host): ${manifest.name} package files must include ${requiredFile}`)
    }
  }

  const libDir = join(artifactDir, 'lib')
  await mkdir(libDir, { recursive: true })
  await writeFile(join(libDir, 'typert.host.js'), hostModel.js)
  await writeFile(join(libDir, 'typert.host.d.ts'), hostModel.dts)
  await writeFile(join(libDir, 'typert.remote-client.js'), hostModel.remote.js)
  await writeFile(join(libDir, 'typert.remote-client.d.ts'), hostModel.remote.dts)
  if (hostModel.remote.dtsMap !== undefined) {
    await writeFile(join(libDir, 'typert.remote-client.d.ts.map'), hostModel.remote.dtsMap)
  }
  return libDir
}

async function emitTypesAndBundleContracts({
  ts,
  parsed,
  sourceDir,
  libDir,
  toolchainDir,
  requireTool,
}) {
  // 同步输出公开类型声明与编译产物，保留客户端声明引用的子路径而不把完整源码带入包内。
  const emitProgram = ts.createProgram(parsed.fileNames, {
    ...parsed.options,
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: false,
    declarationMap: false,
    sourceMap: false,
    incremental: false,
    composite: false,
    rewriteRelativeImportExtensions: true,
    rootDir: join(sourceDir, 'src'),
    outDir: libDir,
  })
  const emitResult = emitProgram.emit()
  if (emitResult.emitSkipped || emitResult.diagnostics.length > 0) {
    const formatted = ts.formatDiagnosticsWithColorAndContext(
      emitResult.diagnostics,
      createDiagnosticHost(ts),
    )
    throw new Error(formatted || '无法生成插件公开类型声明。')
  }

  const { build } = requireTool('esbuild')
  const registryRequire = createRequire(requireTool.resolve('@deepseek-ai/dsh-typert-registry'))
  const zodEntry = registryRequire.resolve('zod')
  // 将校验器依赖的 Zod 内联进契约脚本，使扩展产物不依赖额外的运行期第三方安装。
  await Promise.all(
    ['typert.host.js', 'typert.remote-client.js'].map(async filename => {
      const targetFile = join(libDir, filename)
      await build({
        stdin: {
          contents: await readFile(targetFile, 'utf8'),
          sourcefile: filename,
          resolveDir: toolchainDir,
        },
        bundle: true,
        platform: 'neutral',
        format: 'esm',
        target: 'es2022',
        outfile: targetFile,
        alias: { zod: zodEntry },
        logLevel: 'silent',
      })
    }),
  )
}

async function verifyManifestExportFiles(artifactDir, node) {
  if (typeof node === 'string') {
    if (node === './package.json') return
    const isInvalidPattern =
      !node.startsWith('./') || node.split('/').includes('..') || node.includes('*')
    const exists = !isInvalidPattern
      ? (await stat(join(artifactDir, node)).catch(() => undefined))?.isFile()
      : false
    if (!exists) throw new Error(`插件公开导出没有对应构建产物：${node}`)
    return
  }
  if (node && typeof node === 'object') {
    await Promise.all(
      Object.values(node).map(child => verifyManifestExportFiles(artifactDir, child)),
    )
    return
  }
  throw new Error('插件公开导出必须指向明确的构建文件。')
}

/**
 * 为声明了 `@Remote` / `@RemoteScope` 的扩展生成编译期 Typert 宿主与客户端契约产物。
 * 不修改原始源码，也不使用运行时反射回退；临时分析工作区会在 `finally` 中无条件清理。
 * @param {string} sourceInput 待分析的扩展源码根目录。
 * @param {string} artifact 编译输出产物根目录。
 * @param {string} toolchainInput 核心工具链根目录（支持 `runtime.asar` 或普通目录）。
 * @param {string} [configFile='tsconfig.json'] 相对于源码目录的 TypeScript 配置文件路径。
 * @returns {Promise<{ generated: boolean; package?: string; exports?: Record<string, unknown> }>} 生成结果摘要。
 */
export async function generatePluginTypert(
  sourceInput,
  artifact,
  toolchainInput,
  configFile = 'tsconfig.json',
) {
  // TypeScript 始终使用规范真实路径登记文件；入口统一转换以消除 Windows 8.3 短路径差异。
  const sourceDir = canonicalRuntimePath(sourceInput)
  const toolchainDir = canonicalRuntimePath(toolchainInput)
  const requireTool = createRequire(join(toolchainDir, 'package.json'))
  const ts = requireTool('typescript')
  const { configPath, parsed } = parsePluginTsConfig(ts, sourceDir, configFile)

  if (countRemoteDeclarations(ts, parsed, sourceDir) === 0) {
    return { generated: false }
  }

  const manifest = JSON.parse(await readFile(join(sourceDir, 'package.json'), 'utf8'))
  assertRemoteManifestReady(manifest)

  const workspaceDir = join(dirname(sourceDir), '.typert-workspace')
  await rm(workspaceDir, { recursive: true, force: true })
  try {
    await stagePluginSourcePackage({ workspaceDir, sourceDir, configPath, parsed })
    const hasRemoteInfo = await stageProtocolAndSdkStubs({
      workspaceDir,
      sourceDir,
      toolchainDir,
      configPath,
      requireTool,
    })
    await writeHostWorkspaceTsConfig({ workspaceDir, configPath, parsed, hasRemoteInfo })
    const libDir = await emitTypertContracts({
      workspaceDir,
      manifest,
      artifactDir: artifact,
      requireTool,
    })
    await emitTypesAndBundleContracts({
      ts,
      parsed,
      sourceDir,
      libDir,
      toolchainDir,
      requireTool,
    })
    await verifyManifestExportFiles(artifact, manifest.exports)
    return { generated: true, package: manifest.name, exports: manifest.exports }
  } finally {
    await rm(workspaceDir, { recursive: true, force: true })
  }
}

if (
  process.argv[1] &&
  canonicalRuntimePath(process.argv[1]) === canonicalRuntimePath(fileURLToPath(import.meta.url))
) {
  const outcome = await generatePluginTypert(...process.argv.slice(2))
  process.stdout.write(`${JSON.stringify(outcome)}\n`)
}
