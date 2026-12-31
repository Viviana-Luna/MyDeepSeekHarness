/**
 * 独立性与离线核心完整性门禁：检查上游来源固定基线、MyDSH 自有业务包布局、依赖白名单、
 * pnpm 构建策略与补丁约束、源码中无外部 DSH 生命周期或本地 HTTP/TCP 服务；
 * 当传入 `--bundle <目录>` 或本地存在 `lib/mydsh-runtime` 时，进一步逐文件校验离线核心摘要与归档内容。
 * 运行在构建/CI 校验 Node 进程，不持有长期资源；发现违例时以退出码 1 结束。
 */
import { listPackage } from '@electron/asar'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const FORBIDDEN_PACKAGES = new Set([
  '@deepseek-ai/dsh',
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-modules',
])

// MyDSH 自有核心业务包随离线核心一同交付，单独登记以免混入固定上游来源清单。
const OWNED_CORE_PACKAGES = [
  { name: '@mydsh/llm-chatgpt', path: 'packages/llm/llm-chatgpt' },
  { name: '@mydsh/multimodal-helper', path: 'packages/llm/multimodal-helper' },
  { name: '@mydsh/mcp-client', path: 'packages/mcp/mcp-client' },
  { name: '@mydsh/auto-review', path: 'packages/interaction/auto-review' },
  { name: '@mydsh/ssh', path: 'packages/connections/ssh' },
  { name: '@mydsh/database', path: 'packages/connections/database' },
  { name: '@mydsh/connection-access', path: 'packages/connections/access' },
  { name: '@mydsh/browser-automation', path: 'packages/automation/browser' },
  { name: '@mydsh/computer-use', path: 'packages/automation/computer-use' },
  { name: '@mydsh/cli-bridge', path: 'packages/cli/cli-bridge' },
  { name: '@mydsh/acp', path: 'packages/acp/client' },
  { name: '@mydsh/presets', path: 'packages/preset/mydsh-presets' },
  { name: '@mydsh/compaction-chatgpt', path: 'packages/compaction/compaction-chatgpt' },
]

const ALLOWED_PNPM_BUILD_SCRIPTS = new Set(['node-pty', 'esbuild', 'electron'])
const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]
const LEGACY_HOST_FILES = [
  'src/main/host/dsh-cli.ts',
  'src/main/host/host-supervisor.ts',
  'src/main/host/host-authorization.ts',
]
const SOURCE_FILE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs'])
const MODULE_PATH_PATTERN = /^(?:packages\/[^/.][^/]*\/[^/.][^/]*|vendor\/[^/.][^/]*)$/u
const LOCAL_MACHINE_DEP_PATTERN =
  /^(?:file:(?:\/\/\/)?|link:)?(?:\/(?:Users|home)\/|[A-Za-z]:[\\/])/u

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function buildPackageCatalog(upstreamManifest) {
  const selected = new Map(upstreamManifest.packages.map(record => [record.name, record]))
  for (const record of OWNED_CORE_PACKAGES) {
    selected.set(record.name, record)
  }
  return selected
}

function checkUpstreamAndSelectedPackages(upstreamManifest, selected, failures) {
  if (!/^[a-f0-9]{40}$/u.test(upstreamManifest.revision)) {
    failures.push('移植来源必须固定到完整提交 SHA')
  }
  if (!existsSync(join(REPO_ROOT, 'docs/upstream/dsh/LICENSE'))) {
    failures.push('缺少移植源码的上游许可证')
  }
  for (const record of selected.values()) {
    if (!MODULE_PATH_PATTERN.test(record.path)) {
      failures.push(`源码模块必须直接位于 packages/<领域>/<模块> 或 vendor/<依赖>：${record.name}`)
      continue
    }
    if (FORBIDDEN_PACKAGES.has(record.name)) {
      failures.push(`不能引入官方产品入口或 WebUI：${record.name}`)
    }
    const pkgManifest = readJsonFile(join(resolve(REPO_ROOT, record.path), 'package.json'))
    if (pkgManifest.name !== record.name) {
      failures.push(`源码模块身份与来源记录不一致：${record.name}`)
    }
    const declaredDeps = { ...pkgManifest.dependencies, ...pkgManifest.peerDependencies }
    for (const [depName, depVersion] of Object.entries(declaredDeps)) {
      const isOptionalPeer = Boolean(pkgManifest.peerDependenciesMeta?.[depName]?.optional)
      if (
        String(depVersion).startsWith('workspace:') &&
        !selected.has(depName) &&
        !isOptionalPeer
      ) {
        failures.push(`固定核心缺少工作区依赖：${record.name} → ${depName}`)
      }
    }
  }
}

function checkAppAndWorkspacePolicies(appManifest, selected, failures) {
  for (const section of DEPENDENCY_SECTIONS) {
    for (const [depName, depVersion] of Object.entries(appManifest[section] ?? {})) {
      const versionStr = String(depVersion)
      if (FORBIDDEN_PACKAGES.has(depName)) {
        failures.push(`应用依赖包含官方产品入口：${depName}`)
      }
      if (versionStr.startsWith('workspace:') && !selected.has(depName)) {
        failures.push(`应用工作区依赖未纳入固定来源：${depName}`)
      }
      if (LOCAL_MACHINE_DEP_PATTERN.test(versionStr)) {
        failures.push(`应用依赖包含开发机路径：${depName}`)
      }
    }
  }

  const roster = readJsonFile(join(REPO_ROOT, 'packages/runtime/roster.json'))
  for (const row of roster) {
    const pkgName = row.name.startsWith('@')
      ? row.name.split('/').slice(0, 2).join('/')
      : row.name.split('/')[0]
    if (!selected.has(pkgName) || FORBIDDEN_PACKAGES.has(pkgName)) {
      failures.push(`核心装配包含未交付或禁止的插件：${row.name}`)
    }
  }

  const workspaceCfg = parseYaml(readFileSync(join(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf8'))
  for (const [pkgName, allowed] of Object.entries(workspaceCfg.allowBuilds ?? {})) {
    // electron 的安装脚本仅拉取与当前平台匹配的预编译二进制，不编译也不联网安装其他组件。
    if (allowed === true && !ALLOWED_PNPM_BUILD_SCRIPTS.has(pkgName)) {
      failures.push(`新增安装脚本未经边界声明：${pkgName}`)
    }
  }
  if (
    workspaceCfg.patchedDependencies?.['@umijs/bundler-webpack@4.7.3'] !==
    'patches/@umijs__bundler-webpack@4.7.3.patch'
  ) {
    failures.push('必须保留 Umi 开发服务只监听指定 loopback 地址的补丁')
  }
}

function listCodeFiles(directory) {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.umi')) continue
    const fullPath = join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...listCodeFiles(fullPath))
    } else if (SOURCE_FILE_EXTENSIONS.has(extname(entry.name))) {
      files.push(fullPath)
    }
  }
  return files
}

function checkSourceIndependence(failures) {
  // 已废弃的外部 Host 管理器即便未被引用，也不得作为后备编译源码留在仓库中。
  for (const legacyFile of LEGACY_HOST_FILES) {
    if (existsSync(join(REPO_ROOT, legacyFile))) {
      failures.push(`仍保留外部 CLI／端口／Cookie 启动路径：${legacyFile}`)
    }
  }
  const targets = [
    ...listCodeFiles(join(REPO_ROOT, 'src')),
    ...listCodeFiles(join(REPO_ROOT, 'packages/runtime')),
  ]
  for (const filePath of targets) {
    const content = readFileSync(filePath, 'utf8')
    const relPath = relative(REPO_ROOT, filePath)
    if (
      /\b(?:resolveDshCli|stopPortListeners|releaseHostPort|DshHostSupervisor)\b/u.test(content)
    ) {
      failures.push(`仍调用外部 DSH 生命周期：${relPath}`)
    }
    if (
      /(?:from\s*|import\s*\()\s*['"](?:@deepseek-ai\/dsh-web|[^'"]*deepseek-harness\/apps\/)/u.test(
        content,
      )
    ) {
      failures.push(`导入了官方 Web 或 CLI 入口：${relPath}`)
    }
    if (
      /\b(?:createServer|listen)\s*\(/u.test(content) &&
      /(?:from\s+['"]node:(?:http|https|net)['"])/u.test(content)
    ) {
      failures.push(`桌面内部不能启动 HTTP/TCP 服务：${relPath}`)
    }
  }
}

function assertSafeManifestKeys(remaining) {
  for (const key of remaining) {
    if (isAbsolute(key) || key.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error(`核心清单路径无效：${key}`)
    }
  }
}

function verifyPhysicalBundleFiles({ physicalRoot, manifest, isArchived }) {
  const remaining = new Set(Object.keys(manifest.files ?? {}))
  const expectedRootEntry = isArchived ? manifest.archive : manifest.entry
  if (!remaining.has(expectedRootEntry)) {
    throw new Error('核心清单缺少入口或归档文件')
  }
  assertSafeManifestKeys(remaining)

  let verifiedCount = 0
  const pendingDirs = [physicalRoot]
  while (pendingDirs.length > 0) {
    const currentDir = pendingDirs.pop()
    for (const entryName of readdirSync(currentDir)) {
      const entryPath = join(currentDir, entryName)
      const info = lstatSync(entryPath)
      // 清单键统一使用 `/` 分隔符；Windows 下需将 relative() 返回的反斜杠归一后再查表。
      const key = relative(physicalRoot, entryPath).split(/[\\/]/u).join('/')
      if (isArchived && key === 'manifest.json') continue
      if (info.isSymbolicLink()) {
        throw new Error(`核心制品不得依赖符号链接：${key}`)
      }
      if (info.isDirectory()) {
        pendingDirs.push(entryPath)
        continue
      }
      if (!info.isFile() || !remaining.has(key)) {
        throw new Error(`核心包含清单外文件：${key}`)
      }
      const expected = manifest.files[key]
      const digest = createHash('sha256').update(readFileSync(entryPath)).digest('hex')
      if (info.size !== expected.size || digest !== expected.sha256) {
        throw new Error(`核心文件完整性不符：${key}`)
      }
      if (process.platform !== 'win32' && expected.executable && (info.mode & 0o111) === 0) {
        throw new Error(`核心工具缺少执行权限：${key}`)
      }
      remaining.delete(key)
      verifiedCount += 1
    }
  }
  if (remaining.size > 0) {
    throw new Error(`核心缺少文件：${remaining.values().next().value}`)
  }
  return verifiedCount
}

function verifyRuntimeBundle(bundlePath, expectedVersion, selected) {
  const manifest = readJsonFile(join(bundlePath, 'manifest.json'))
  if (manifest.platform !== process.platform || manifest.arch !== process.arch) {
    throw new Error('核心平台或架构不匹配')
  }
  if (
    manifest.version !== expectedVersion ||
    manifest.schemaVersion !== 1 ||
    manifest.apiVersion !== 1
  ) {
    throw new Error('核心与应用版本或协议版本不匹配')
  }

  const isArchived = typeof manifest.archive === 'string' && manifest.archive.length > 0
  const physicalRoot = isArchived ? bundlePath : join(bundlePath, 'payload')
  const verifiedCount = verifyPhysicalBundleFiles({ physicalRoot, manifest, isArchived })
  const requiredPackages = [...selected.keys(), 'typescript', 'esbuild', 'npm']

  if (isArchived) {
    const asarEntries = new Set(
      listPackage(join(bundlePath, manifest.archive)).map(entry => entry.replaceAll('\\', '/')),
    )
    if (!asarEntries.has(`/${manifest.entry}`)) {
      throw new Error(`核心归档缺少启动入口：${manifest.entry}`)
    }
    const missing = requiredPackages.find(
      name => !asarEntries.has(`/node_modules/${name}/package.json`),
    )
    if (missing !== undefined) {
      throw new Error(`核心归档未交付必要依赖：${missing}`)
    }
  } else {
    const missing = requiredPackages.find(
      name => !existsSync(join(physicalRoot, 'node_modules', name, 'package.json')),
    )
    if (missing !== undefined) {
      throw new Error(`核心未交付必要依赖：${missing}`)
    }
  }
  return verifiedCount
}

function runStandaloneGate() {
  const appManifest = readJsonFile(join(REPO_ROOT, 'package.json'))
  const upstreamManifest = readJsonFile(join(REPO_ROOT, 'docs/upstream/dsh/manifest.json'))
  const selected = buildPackageCatalog(upstreamManifest)
  const failures = []

  checkUpstreamAndSelectedPackages(upstreamManifest, selected, failures)
  checkAppAndWorkspacePolicies(appManifest, selected, failures)
  checkSourceIndependence(failures)

  // 源码校验允许在首次构建前运行；但一旦指定 --bundle 或已存在制品，必须完整校验所有摘要。
  const bundleFlagIndex = process.argv.indexOf('--bundle')
  const bundlePath =
    bundleFlagIndex >= 0
      ? resolve(process.argv[bundleFlagIndex + 1] ?? '')
      : join(REPO_ROOT, 'lib/mydsh-runtime')
  let verifiedFiles = 0
  if (bundleFlagIndex >= 0 || existsSync(bundlePath)) {
    try {
      verifiedFiles = verifyRuntimeBundle(bundlePath, appManifest.version, selected)
    } catch (error) {
      failures.push(`离线核心：${error.message}`)
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`verify-standalone: ${failure}`)
    }
    process.exitCode = 1
    return
  }

  const bundleSummary =
    verifiedFiles > 0
      ? `已校验 ${String(verifiedFiles)} 个核心文件`
      : '尚无核心制品，本次仅检查源码，发行前必须运行 build:runtime 和制品验收'
  console.log(`verify-standalone: 固定源码、装配与独立运行边界通过；${bundleSummary}。`)
}

runStandaloneGate()
