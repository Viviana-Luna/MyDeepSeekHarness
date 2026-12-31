/**
 * 前端插件 SDK（`@mydsh/ui`）声明构建脚本：运行在构建期，直接从真实 renderer 插件入口
 * `src/renderer/src/plugins/sdk.ts` 生成声明，并仅裁剪保留公开接口可达的类型闭包。
 * 产物不含任何 renderer 可执行实现（运行期由宿主共享加载器注入）；按可达源码 SHA-256 缓存跳过重复编译。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const OUTPUT_DIR = join(import.meta.dirname, 'lib')
// 边界前缀须使用当前平台分隔符：Windows 下 resolve() 输出反斜杠，直接拼 '/' 会误报越界。
const OUTPUT_PREFIX = OUTPUT_DIR + sep
const CACHE_FILE = join(REPO_ROOT, '.build/ui-sdk-cache.json')
const SDK_ENTRY_FILE = join(REPO_ROOT, 'src/renderer/src/plugins/sdk.ts')
const RENDERER_TSCONFIG = join(REPO_ROOT, 'tsconfig.renderer.json')

function computeFileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function hasValidSdkCache() {
  if (!existsSync(CACHE_FILE)) return false
  if (
    !existsSync(join(OUTPUT_DIR, 'index.d.ts')) ||
    !existsSync(join(OUTPUT_DIR, 'exports.json'))
  ) {
    return false
  }
  try {
    const cache = JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
    if (!cache || typeof cache.sources !== 'object' || cache.sources === null) return false
    const entries = Object.entries(cache.sources)
    if (entries.length === 0) return false
    return entries.every(([relativePath, expectedHash]) => {
      const absolutePath = join(REPO_ROOT, relativePath)
      return existsSync(absolutePath) && computeFileSha256(absolutePath) === expectedHash
    })
  } catch {
    return false
  }
}

function buildRendererSdkProgram() {
  const rawConfig = ts.readConfigFile(RENDERER_TSCONFIG, ts.sys.readFile)
  if (rawConfig.error) {
    throw new Error(ts.flattenDiagnosticMessageText(rawConfig.error.messageText, '\n'))
  }
  const parsed = ts.parseJsonConfigFileContent(rawConfig.config, ts.sys, REPO_ROOT)
  return ts.createProgram([SDK_ENTRY_FILE], {
    ...parsed.options,
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: true,
    declarationMap: false,
    sourceMap: false,
    incremental: false,
    rootDir: join(REPO_ROOT, 'src'),
    outDir: OUTPUT_DIR,
  })
}

function normalizeDeclarationText(rawText) {
  // 样式副作用导入不属于类型契约；本地 .ts/.tsx 后缀统一转为可发布声明的 .js 定位。
  return rawText
    .replace(/^import\s+['"][^'"]+\.(?:css|less|scss)['"];?\s*$/gmu, '')
    .replace(/((?:from\s*|import\s*\()\s*['"])([^'"]+)\.tsx?(['"])/gu, '$1$2.js$3')
}

function emitDeclarationsInMemory(program) {
  const declarations = new Map()
  const emitOutcome = program.emit(undefined, (fileName, text) => {
    declarations.set(resolve(fileName), normalizeDeclarationText(text))
  })
  const diagnostics = [...ts.getPreEmitDiagnostics(program), ...emitOutcome.diagnostics]
  if (diagnostics.some(item => item.category === ts.DiagnosticCategory.Error)) {
    throw new Error(
      ts.formatDiagnosticsWithColorAndContext(diagnostics, {
        getCurrentDirectory: () => REPO_ROOT,
        getCanonicalFileName: file => file,
        getNewLine: () => '\n',
      }),
    )
  }
  return declarations
}

function traceReachableDeclarations(declarations) {
  const reachable = new Set()
  const pending = [join(OUTPUT_DIR, 'renderer/src/plugins/sdk.d.ts')]

  while (pending.length > 0) {
    const current = pending.pop()
    if (reachable.has(current)) continue
    const content = declarations.get(current)
    if (content === undefined) {
      throw new Error(`公开接口的声明未生成：${relative(OUTPUT_DIR, current)}`)
    }
    reachable.add(current)

    for (const ref of ts.preProcessFile(content, true, true).importedFiles) {
      if (!ref.fileName.startsWith('.')) continue
      const target = resolve(dirname(current), ref.fileName.replace(/\.(?:jsx?|tsx?)$/u, '.d.ts'))
      if (!target.startsWith(OUTPUT_PREFIX)) {
        throw new Error(`公开声明越过 SDK 边界：${ref.fileName}`)
      }
      pending.push(target)
    }
  }
  return reachable
}

function extractRuntimeExportNames(sourceText) {
  const names = []
  const ast = ts.createSourceFile(SDK_ENTRY_FILE, sourceText, ts.ScriptTarget.Latest, true)
  for (const statement of ast.statements) {
    const isExportedFn =
      ts.isFunctionDeclaration(statement) &&
      statement.name !== undefined &&
      Boolean(statement.modifiers?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword))
    if (isExportedFn) {
      names.push(statement.name.text)
      continue
    }
    if (
      !ts.isExportDeclaration(statement) ||
      statement.isTypeOnly ||
      !statement.exportClause ||
      !ts.isNamedExports(statement.exportClause)
    ) {
      continue
    }
    for (const specifier of statement.exportClause.elements) {
      if (!specifier.isTypeOnly) names.push(specifier.name.text)
    }
  }
  return names
}

function collectCacheFingerprints(program, reachableDeclarations) {
  const sources = {
    'packages/ui-sdk/build.mjs': computeFileSha256(join(REPO_ROOT, 'packages/ui-sdk/build.mjs')),
    'tsconfig.renderer.json': computeFileSha256(RENDERER_TSCONFIG),
  }
  const srcRoot = join(REPO_ROOT, 'src')
  const srcPrefix = srcRoot + sep

  for (const declFile of reachableDeclarations) {
    const stem = relative(OUTPUT_DIR, declFile).replace(/\.d\.ts$/u, '')
    for (const ext of ['.ts', '.tsx']) {
      const candidate = join(srcRoot, `${stem}${ext}`)
      if (existsSync(candidate)) {
        sources[relative(REPO_ROOT, candidate).replaceAll('\\', '/')] = computeFileSha256(candidate)
        break
      }
    }
  }

  // 把编译期加载到的共享类型与插件宿主源码一并纳入指纹，避免纯类型重导出变更漏检。
  for (const sourceFile of program.getSourceFiles()) {
    const resolved = resolve(sourceFile.fileName)
    if (
      !resolved.startsWith(srcPrefix) ||
      resolved.includes(`${sep}node_modules${sep}`) ||
      resolved.includes(`${sep}.umi`)
    ) {
      continue
    }
    const rel = relative(REPO_ROOT, resolved).replaceAll('\\', '/')
    if (rel.startsWith('src/shared/') || rel.startsWith('src/renderer/src/plugins/')) {
      sources[rel] = computeFileSha256(resolved)
    }
  }
  return sources
}

/**
 * 从真实 renderer 插件宿主源码构建 `@mydsh/ui` 类型声明与运行期导出清单。
 * 当可达源文件摘要未发生变化且未传 `force: true` 时直接命中增量缓存。
 * @param {{ force?: boolean }} [options] 构建选项；`force: true` 跳过缓存全量重编。
 * @returns {Promise<{ cached: boolean }>} 是否命中缓存的构建结果。
 */
export async function buildUiSdk(options = {}) {
  if (options.force !== true && hasValidSdkCache()) {
    return { cached: true }
  }

  const program = buildRendererSdkProgram()
  const declarations = emitDeclarationsInMemory(program)
  const reachable = traceReachableDeclarations(declarations)

  await rm(OUTPUT_DIR, { recursive: true, force: true })
  await Promise.all(
    [...reachable].map(async fileName => {
      await mkdir(dirname(fileName), { recursive: true })
      await writeFile(fileName, declarations.get(fileName))
    }),
  )

  await writeFile(
    join(OUTPUT_DIR, 'index.d.ts'),
    "// 由真实 renderer SDK 生成，修改源码后重新运行 build.mjs。\nexport * from './renderer/src/plugins/sdk.js'\n",
  )

  const runtimeExports = extractRuntimeExportNames(await readFile(SDK_ENTRY_FILE, 'utf8'))
  await writeFile(
    join(OUTPUT_DIR, 'exports.json'),
    `${JSON.stringify({ apiVersion: 1, exports: runtimeExports.toSorted() }, null, 2)}\n`,
  )

  const sources = collectCacheFingerprints(program, reachable)
  await mkdir(dirname(CACHE_FILE), { recursive: true })
  await writeFile(CACHE_FILE, `${JSON.stringify({ sources }, null, 2)}\n`)

  console.log(
    `@mydsh/ui 已从真实接口生成 ${String(reachable.size)} 个声明文件，${String(runtimeExports.length)} 个运行导出。`,
  )
  return { cached: false }
}

if (import.meta.main) {
  await buildUiSdk({ force: process.argv.includes('--force') })
}
