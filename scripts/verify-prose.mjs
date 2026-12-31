/**
 * 自有文字与文档卫生门禁：扫描 MyDSH 自有文档与源码（跳过固定上游模块与构建产物目录），
 * 拦截未归属临时事项标记、`README.md` 中的硬编码发行版本号，以及仍描述已淘汰外部 Host 架构的过时文案。
 * 运行在构建/CI 校验 Node 进程，不持有长期资源；发现违例时以退出码 1 结束。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const ROOT_FILES = ['README.md', 'package.json', 'AGENTS.md']
const SCANNED_DIRS = ['docs', 'src', 'tests', 'scripts', 'native', 'packages']
const PROSE_EXTENSIONS = new Set(['.md', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.swift'])
const SKIPPED_DIRS = new Set(['node_modules', 'lib'])
const ARCHITECTURE_DOCS = ['README.md', 'AGENTS.md', 'docs/renderer.md', 'docs/release.md']
const OBSOLETE_HOST_PHRASES = [
  '本机安装的 `dsh` 是唯一 Host',
  '应用不内置 DSH、Node、插件',
  'dsh web --no-open',
  '启动 URL 的 Cookie 交换',
]

function loadUpstreamDirectories() {
  const manifest = JSON.parse(
    readFileSync(join(REPO_ROOT, 'docs/upstream/dsh/manifest.json'), 'utf8'),
  )
  return new Set(manifest.packages.map(record => record.path))
}

function collectProseFiles(directory, upstreamDirectories) {
  const collected = []
  for (const entry of readdirSync(join(REPO_ROOT, directory), { withFileTypes: true })) {
    if (entry.name.startsWith('.umi') || SKIPPED_DIRS.has(entry.name)) continue
    // 上游清单记录 POSIX 风格路径；Windows 下先统一斜杠后再比对跳过目录。
    const posixPath = join(directory, entry.name).replaceAll('\\', '/')
    if (upstreamDirectories.has(posixPath)) continue
    if (entry.isDirectory()) {
      collected.push(...collectProseFiles(posixPath, upstreamDirectories))
      continue
    }
    if (PROSE_EXTENSIONS.has(extname(entry.name))) {
      collected.push(posixPath)
    }
  }
  return collected
}

function createTemporaryMarkerRegex() {
  // 通过拆分拼接构造正则，防止本检查脚本自身触发临时事项标记告警。
  const tokens = [['TO', 'DO'].join(''), ['FIX', 'ME'].join(''), ['X', 'XX'].join('')]
  return new RegExp(`(?:${tokens.join('|')})(?:\\([^)]*\\))?:`, 'u')
}

function checkTemporaryMarkers(files, failures) {
  const markerRegex = createTemporaryMarkerRegex()
  for (const file of files) {
    const content = readFileSync(join(REPO_ROOT, file), 'utf8')
    if (markerRegex.test(content)) {
      failures.push(`${file} 包含未归属的临时事项标记`)
    }
  }
}

function checkDocumentContracts(failures) {
  const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
  if (/\bv\d+\.\d+\.\d+(?:-[\da-z.-]+)?\b/iu.test(readme)) {
    failures.push('README.md 不应硬编码当前发行版本')
  }

  for (const docPath of ARCHITECTURE_DOCS) {
    const content = readFileSync(join(REPO_ROOT, docPath), 'utf8')
    for (const phrase of OBSOLETE_HOST_PHRASES) {
      if (content.includes(phrase)) {
        failures.push(`${docPath} 仍描述旧运行架构：${phrase}`)
      }
    }
  }
}

function runProseGate() {
  const upstreamDirectories = loadUpstreamDirectories()
  const files = [
    ...ROOT_FILES,
    ...SCANNED_DIRS.flatMap(dir => collectProseFiles(dir, upstreamDirectories)),
  ]
  const failures = []
  checkTemporaryMarkers(files, failures)
  checkDocumentContracts(failures)

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`verify-prose: ${failure}`)
    }
    process.exitCode = 1
    return
  }
  console.log(`verify-prose: 已检查 ${String(files.length)} 个自有文字文件。`)
}

runProseGate()
