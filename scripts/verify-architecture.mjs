/**
 * 源码架构边界静态门禁：校验 `src/` 五分区目录布局、Electron 入口与主窗口安全设置、
 * Umi 内存路由与 CSP 策略、renderer 基础字体与常驻外观系统挂载，以及各运行时分区之间的单向依赖边界。
 * 运行在构建/CI 校验 Node 进程，不持有长期资源；发现违例时以退出码 1 结束。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const SOURCE_ROOT = join(REPO_ROOT, 'src')
const REQUIRED_PARTITIONS = new Set(['main', 'preload', 'renderer', 'runtime', 'shared'])
const REQUIRED_RENDERER_DEV_DEPS = ['react', 'react-dom', 'antd', '@umijs/max']
const REQUIRED_BASE_FONT_RULES = [
  'font-family: var(--font-ui)',
  'font-size: var(--text-body)',
  'font-weight: var(--weight-regular)',
]
const REQUIRED_WINDOW_SECURITY_FLAGS = [
  'sandbox: true',
  'contextIsolation: true',
  'nodeIntegration: false',
]

function walkSourceFiles(directory) {
  const collected = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.umi')) continue
    const fullPath = join(directory, entry.name)
    if (entry.isDirectory()) {
      collected.push(...walkSourceFiles(fullPath))
    } else {
      collected.push(fullPath)
    }
  }
  return collected
}

function checkPartitionLayout(failures) {
  for (const entry of readdirSync(SOURCE_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      failures.push(`src 根目录不得平铺业务文件：${entry.name}`)
      continue
    }
    if (!REQUIRED_PARTITIONS.has(entry.name)) {
      failures.push(`src 包含未声明的运行时分区：${entry.name}`)
    }
  }
  for (const partition of REQUIRED_PARTITIONS) {
    const partitionPath = join(SOURCE_ROOT, partition)
    try {
      if (!statSync(partitionPath).isDirectory()) {
        failures.push(`缺少源码分区：src/${partition}`)
      }
    } catch {
      failures.push(`缺少源码分区：src/${partition}`)
    }
  }
}

function checkManifestAndRendererConfig(failures) {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  if (manifest.main !== 'lib/main/index.js') {
    failures.push('Electron 入口必须是 lib/main/index.js')
  }
  for (const depName of REQUIRED_RENDERER_DEV_DEPS) {
    if (manifest.devDependencies?.[depName] === undefined) {
      failures.push(`缺少 renderer 构建依赖：${depName}`)
    }
  }

  const umiConfig = readFileSync(join(SOURCE_ROOT, 'renderer', 'config', 'config.ts'), 'utf8')
  if (
    !umiConfig.includes("history: { type: 'memory' }") ||
    !umiConfig.includes("outputPath: '../../lib/renderer'")
  ) {
    failures.push('Umi 必须使用内存路由并生成主进程加载的本地 renderer 产物')
  }
  if (!umiConfig.includes("script-src 'self'") || umiConfig.includes('unsafe-eval')) {
    failures.push('renderer 安全策略必须限制脚本来源且禁止动态代码求值')
  }
}

function checkRendererTypographyAndShell(failures) {
  const baseCss = readFileSync(join(SOURCE_ROOT, 'renderer', 'src', 'styles', 'base.css'), 'utf8')
  if (/font\s*:[^;]*\binherit\b/iu.test(baseCss)) {
    failures.push(
      'renderer 基础字体不得用含 inherit 的 font 简写；必须分别声明字体、字号、字重和行高',
    )
  }
  for (const declaration of REQUIRED_BASE_FONT_RULES) {
    if (!baseCss.includes(declaration)) {
      failures.push(`renderer 基础字体缺少声明：${declaration}`)
    }
  }

  const workspaceEntry = readFileSync(
    join(SOURCE_ROOT, 'renderer', 'src', 'pages', 'workspace', 'index.tsx'),
    'utf8',
  )
  if (!workspaceEntry.includes('<AppearanceSystem>')) {
    failures.push('renderer 必须常驻挂载独立外观系统，不能依赖设置对话框应用主题')
  }
}

function checkMainWindowSecurity(failures) {
  const mainEntry = readFileSync(join(SOURCE_ROOT, 'main', 'index.ts'), 'utf8')
  for (const flag of REQUIRED_WINDOW_SECURITY_FLAGS) {
    if (!mainEntry.includes(flag)) {
      failures.push(`主窗口缺少安全设置：${flag}`)
    }
  }
}

function checkPartitionImportBoundaries(failures) {
  const rendererModules = walkSourceFiles(join(SOURCE_ROOT, 'renderer', 'src')).filter(filePath =>
    ['.ts', '.tsx'].includes(extname(filePath)),
  )
  for (const filePath of rendererModules) {
    const content = readFileSync(filePath, 'utf8')
    const relPath = relative(REPO_ROOT, filePath)
    if (/from\s+['"](?:node:|electron)/u.test(content)) {
      failures.push(`${relPath} 不得导入 Node 或 Electron`)
    }
    if (/from\s+['"][^'"]*\/(?:main|runtime)\//u.test(content)) {
      failures.push(`${relPath} 不得越过平台契约导入主进程或后台运行时`)
    }
  }

  // 后台运行时可以使用 Node 与 Cordis，但禁止直接依赖 Electron 窗口或前端代码。
  const runtimeModules = walkSourceFiles(join(SOURCE_ROOT, 'runtime')).filter(
    filePath => extname(filePath) === '.ts',
  )
  for (const filePath of runtimeModules) {
    const content = readFileSync(filePath, 'utf8')
    if (/from\s+['"](?:electron|react|[^'"]*\/renderer\/)/u.test(content)) {
      failures.push(`${relative(REPO_ROOT, filePath)} 不得依赖 Electron 或 renderer`)
    }
  }

  const sharedModules = walkSourceFiles(join(SOURCE_ROOT, 'shared')).filter(
    filePath => extname(filePath) === '.ts',
  )
  for (const filePath of sharedModules) {
    const content = readFileSync(filePath, 'utf8')
    if (/from\s+['"](?:node:|electron|react)/u.test(content)) {
      failures.push(`${relative(REPO_ROOT, filePath)} 必须保持平台与框架无关`)
    }
  }

  return rendererModules.length
}

function runArchitectureVerification() {
  const failures = []
  checkPartitionLayout(failures)
  checkManifestAndRendererConfig(failures)
  checkRendererTypographyAndShell(failures)
  checkMainWindowSecurity(failures)
  const rendererCount = checkPartitionImportBoundaries(failures)

  if (failures.length > 0) {
    console.error(failures.join('\n'))
    process.exitCode = 1
    return
  }
  console.log(
    `verify-architecture: ${String(rendererCount)} 个 renderer TypeScript 模块通过边界检查`,
  )
}

runArchitectureVerification()
