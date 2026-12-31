/**
 * MyDSH 自有源码枚举工具：遍历仓库中受 `docs/code-style.md` 约束的自有源码文件，
 * 自动跳过 `docs/upstream/dsh/manifest.json` 登记的固定上游模块及构建产物目录，
 * 供注释门禁等静态检查脚本共享。运行在 Node 工具进程，不持有长期资源。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'

const MANAGED_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs'])
const SCAN_ROOTS = ['src', 'scripts', 'tests', 'packages']
const GENERATED_DIR_NAMES = new Set(['node_modules', 'lib'])
// 位于上游模块目录内但由 MyDSH 新增和维护的文件，可在此补充纳入检查。
const EXTRA_OWNED_IN_UPSTREAM = []

function loadUpstreamDirectories(root) {
  const manifestPath = join(root, 'docs/upstream/dsh/manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  return new Set(manifest.packages.map(record => record.path))
}

function isManagedSourceFile(fileName) {
  return MANAGED_EXTENSIONS.has(extname(fileName)) && !fileName.endsWith('.d.ts')
}

function shouldSkipDirectory(entryName, relativePosixPath, upstreamDirectories) {
  if (GENERATED_DIR_NAMES.has(entryName) || entryName.startsWith('.umi')) {
    return true
  }
  return upstreamDirectories.has(relativePosixPath)
}

function walkManagedDirectory(root, relativePosixDir, upstreamDirectories) {
  const collected = []
  const absoluteDir = join(root, relativePosixDir)
  for (const entry of readdirSync(absoluteDir, { withFileTypes: true })) {
    // 统一使用 `/` 拼接相对路径：上游来源清单采用 POSIX 路径，Windows 下使用 path.join 会得到反斜杠。
    const relativePosixPath = `${relativePosixDir}/${entry.name}`
    if (entry.isDirectory()) {
      if (shouldSkipDirectory(entry.name, relativePosixPath, upstreamDirectories)) continue
      collected.push(...walkManagedDirectory(root, relativePosixPath, upstreamDirectories))
      continue
    }
    if (isManagedSourceFile(entry.name)) {
      collected.push(relativePosixPath)
    }
  }
  return collected
}

/**
 * 列出仓库中全部受代码规范约束的 MyDSH 自有源码文件（包含尚未提交到 Git 的本地新增文件）。
 * 跳过固定上游模块、类型声明文件（`.d.ts`）以及 `node_modules`/`lib`/`.umi*` 目录。
 * @param {string} root 仓库根目录的绝对路径。
 * @returns {string[]} 按字典序排列、相对仓库根目录的 POSIX 路径列表。
 */
export function listMydshSourceFiles(root) {
  const upstreamDirectories = loadUpstreamDirectories(root)
  const discovered = SCAN_ROOTS.flatMap(dir => walkManagedDirectory(root, dir, upstreamDirectories))
  return [...discovered, ...EXTRA_OWNED_IN_UPSTREAM].toSorted()
}
