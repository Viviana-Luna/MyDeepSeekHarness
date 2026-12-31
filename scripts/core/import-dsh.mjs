/**
 * 上游 DeepSeek Harness 源码基线导入脚本：仅用于开发维护期，从命令行显式指定的上游工作树
 * 按受控清单同步框架与业务源码到 `packages/`、`vendor/`，生成 `docs/upstream/dsh/manifest.json`
 * 与 `packages/runtime/roster.json`，并按顺序重放 MyDSH 本地补丁与进程启动适配。
 * 运行在开发者终端 Node 进程，不持有后台资源；普通应用构建与运行不会访问上游工作树。
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const UPSTREAM_REPO_URL = 'https://github.com/deepseek-ai/deepseek-harness'

// 仅保留桌面工作台需要的运行时插件，剔除 CLI、官方 Web 外壳、遥测及非目标平台入口。
const OMITTED_ROSTER_IDS = new Set([
  'tool-plugin-manager',
  'plugin-manager',
  'hmr',
  'plugin-package-inventory-deepseek',
  'session-telemetry-otel',
  'ptc-runtime',
  'workflow-ptc',
  'tool-workflow',
  'tool-ralph',
  'web',
  'web-search-deepseek',
  'web-fetch-http',
  'tool-web',
])

const ADDED_ROSTER_NAMES = [
  'workspace',
  'session-reference',
  'file-reference-local',
  'session-stats',
  'session-turn-outline',
  'message-feedback',
  'api-session-controller',
  'api-workspace-controller',
  'api-workspace-files',
  'api-settings-controller',
  'api-remotes',
  'client-connection',
  'client-file-upload',
  'agent-preset-registry',
  'host-plugin-inventory',
]

const EXTRA_CORE_PACKAGES = [
  '@deepseek-ai/cordis-plugin-loader',
  '@deepseek-ai/cordis-plugin-include',
  '@deepseek-ai/dsh-typert-generator',
]

// 原生系统模块直接固定为已发布二进制版本，避免把原生仓库的构建工具链带入产品。
const PINNED_NATIVE_VERSIONS = {
  '@deepseek-ai/node-addon-system': '0.1.2',
}

const IGNORED_SCAN_DIRS = new Set(['node_modules', 'lib', '.git', 'tests', 'fixtures'])
const COPIED_PACKAGE_ENTRIES = [
  'assets',
  'presets',
  'config',
  'LICENSE',
  'LICENSE.md',
  'README.zh.md',
]
const CONTRACT_SNAPSHOT_FILES = [
  'typert.host.js',
  'typert.remote-client.js',
  'typert.host.d.ts',
  'typert.remote-client.d.ts',
]
const STRIPPED_MANIFEST_KEYS = ['scripts', 'devDependencies', 'publishConfig', 'dsh']
const DEPENDENCY_SECTIONS = ['dependencies', 'peerDependencies', 'optionalDependencies']

function readGitRevision(cwd) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
}

function extractPackageName(specifier) {
  if (specifier.startsWith('@')) {
    return specifier.split('/').slice(0, 2).join('/')
  }
  return specifier.split('/')[0]
}

function loadUpstreamRoster(sourceDir) {
  const requireFromSource = createRequire(join(sourceDir, 'package.json'))
  const yaml = requireFromSource('js-yaml')
  const schema = yaml.JSON_SCHEMA.extend(
    new yaml.Type('tag:yaml.org,2002:js', {
      kind: 'scalar',
      construct: value => ({ __jsExpr: value }),
    }),
  )
  const patchDocument = yaml.load(
    readFileSync(join(sourceDir, 'packages/bundle/base/cordis.patch.yml'), 'utf8'),
    { schema },
  )
  const baseEntries = patchDocument[0].insert.filter(row => !OMITTED_ROSTER_IDS.has(row.id))
  const extraEntries = ADDED_ROSTER_NAMES.map(name => ({
    id: name,
    name: `@deepseek-ai/dsh-${name}`,
  }))
  return [...baseEntries, ...extraEntries]
}

function scanPackageDirectory(directory, index) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || IGNORED_SCAN_DIRS.has(entry.name)) continue
    const entryPath = join(directory, entry.name)
    const manifestPath = join(entryPath, 'package.json')
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (manifest.name) {
        index.set(manifest.name, { path: entryPath, manifest })
      }
      continue
    }
    scanPackageDirectory(entryPath, index)
  }
}

function buildSourcePackageIndex(sourceDir) {
  const index = new Map()
  scanPackageDirectory(join(sourceDir, 'packages'), index)
  scanPackageDirectory(join(sourceDir, 'vendor'), index)
  return index
}

function resolveDependencyClosure(packageIndex, seedNames) {
  const pending = [...seedNames]
  const selected = new Map()
  while (pending.length > 0) {
    const name = pending.shift()
    if (name === undefined || selected.has(name)) continue
    const record = packageIndex.get(name)
    if (record === undefined) {
      throw new Error(`找不到所选上游包：${name}`)
    }
    selected.set(name, record)
    const mergedDeps = {
      ...record.manifest.dependencies,
      ...record.manifest.peerDependencies,
    }
    for (const depName of Object.keys(mergedDeps)) {
      if (packageIndex.has(depName)) {
        pending.push(depName)
      }
    }
  }
  return selected
}

function rewriteExportField(value, isTypesField = false) {
  if (typeof value === 'string') {
    const targetPrefix = isTypesField || value.endsWith('.d.ts') ? '$1types/' : '$1lib/'
    return value.replace(/^(\.\/)?lib\/types\//u, targetPrefix)
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, rewriteExportField(item, key === 'types')]),
    )
  }
  return value
}

function pinNativeDependencies(manifest) {
  for (const section of DEPENDENCY_SECTIONS) {
    const current = manifest[section]
    if (!current) continue
    const nextSection = { ...current }
    for (const depName of Object.keys(nextSection)) {
      const pinnedVersion = PINNED_NATIVE_VERSIONS[depName]
      if (pinnedVersion !== undefined) {
        nextSection[depName] = pinnedVersion
      }
    }
    manifest[section] = nextSection
  }
}

function createAdaptedManifest(sourceManifest) {
  const adapted = {
    ...sourceManifest,
    private: true,
    types: rewriteExportField(sourceManifest.types, true),
    exports: rewriteExportField(sourceManifest.exports),
  }
  for (const key of STRIPPED_MANIFEST_KEYS) {
    delete adapted[key]
  }
  pinNativeDependencies(adapted)
  return adapted
}

function copyContractSnapshots(upstreamDir, localDir) {
  for (const fileName of CONTRACT_SNAPSHOT_FILES) {
    const sourceFile = join(upstreamDir, 'lib', fileName)
    if (!existsSync(sourceFile)) continue
    mkdirSync(join(localDir, 'contracts'), { recursive: true })
    cpSync(sourceFile, join(localDir, 'contracts', fileName))
  }
}

function importSinglePackage({ sourceDir, name, upstreamDir, manifest }) {
  const localDir = join(REPO_ROOT, relative(sourceDir, upstreamDir))
  const sourceCodeDir = join(upstreamDir, 'src')
  mkdirSync(localDir, { recursive: true })

  if (existsSync(sourceCodeDir)) {
    cpSync(sourceCodeDir, join(localDir, 'src'), {
      recursive: true,
      filter: itemPath => !/(?:\.spec|\.test)\.[cm]?tsx?$/u.test(itemPath),
    })
  }
  for (const entryName of COPIED_PACKAGE_ENTRIES) {
    const candidate = join(upstreamDir, entryName)
    if (existsSync(candidate)) {
      cpSync(candidate, join(localDir, entryName), { recursive: true })
    }
  }
  const upstreamTypesDir = join(upstreamDir, 'lib/types')
  if (existsSync(upstreamTypesDir)) {
    cpSync(upstreamTypesDir, join(localDir, 'types'), {
      recursive: true,
      filter: itemPath => !itemPath.endsWith('.map'),
    })
  }
  // 固定基线的协议模型保留为源码快照；后续修改 Remote 契约时由 Typert 重新生成。
  copyContractSnapshots(upstreamDir, localDir)

  writeFileSync(join(localDir, 'upstream-package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  const adapted = createAdaptedManifest(manifest)
  writeFileSync(join(localDir, 'package.json'), `${JSON.stringify(adapted, null, 2)}\n`)
  return {
    name,
    path: relative(REPO_ROOT, localDir),
    source: relative(sourceDir, upstreamDir),
    version: manifest.version,
  }
}

function applyGitPatch(patchName) {
  execFileSync('git', ['apply', join(REPO_ROOT, 'scripts/core/patches', patchName)], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  })
}

function applyMydshLocalAdaptations() {
  // 先完整重放 Windows ACL 修复，再应用 MyDSH 的启动与异步终端适配。
  applyGitPatch('windows-acl-delete.patch')
  applyGitPatch('windows-runtime.patch')

  // utilityProcess 的可执行文件不能直接充当 CLI；改由应用主程序的 Node 模式拉起私有 runner。
  const runnerPath = join(REPO_ROOT, 'packages/subprocess/subprocess-local/src/runner-launch.ts')
  const patchedRunner = readFileSync(runnerPath, 'utf8')
    .replace(
      'return [process.execPath,',
      'return [process.env.MYDSH_NODE_EXECUTABLE ?? process.execPath,',
    )
    .replace(
      "SYSTEMD_LOG_TARGET: 'null',",
      "SYSTEMD_LOG_TARGET: 'null',\n    ...(process.env.MYDSH_NODE_EXECUTABLE ? { ELECTRON_RUN_AS_NODE: '1' } : {}),",
    )
  writeFileSync(runnerPath, patchedRunner)

  // MyDSH 桌面端仅暴露本地 IPC 通道；若上游变更导致补丁无法重放必须人工审查。
  applyGitPatch('connection-ipc.patch')
}

function runImportPipeline() {
  const rawSourceArg = process.argv[2]
  if (!rawSourceArg) {
    throw new Error('请显式提供 DSH 源码目录')
  }
  const sourceDir = resolve(rawSourceArg)
  const provenanceDir = join(REPO_ROOT, 'docs/upstream/dsh')
  const previousProvenance = JSON.parse(readFileSync(join(provenanceDir, 'manifest.json'), 'utf8'))
  const sourceRevision = readGitRevision(sourceDir)
  if (sourceRevision !== previousProvenance.revision) {
    throw new Error('更新基线前必须先审查并重建 MyDSH 补丁，不能直接覆盖固定移植层')
  }

  const roster = loadUpstreamRoster(sourceDir)
  const packageIndex = buildSourcePackageIndex(sourceDir)
  const seedNames = [...roster.map(row => extractPackageName(row.name)), ...EXTRA_CORE_PACKAGES]
  const selectedPackages = resolveDependencyClosure(packageIndex, seedNames)

  const records = []
  for (const [name, { path: upstreamDir, manifest }] of selectedPackages) {
    records.push(importSinglePackage({ sourceDir, name, upstreamDir, manifest }))
  }

  mkdirSync(provenanceDir, { recursive: true })
  cpSync(join(sourceDir, 'LICENSE'), join(provenanceDir, 'LICENSE'))
  const revision = readGitRevision(sourceDir)
  const provenanceManifest = {
    repository: UPSTREAM_REPO_URL,
    revision,
    backports: previousProvenance.backports,
    packages: records,
  }
  writeFileSync(
    join(provenanceDir, 'manifest.json'),
    `${JSON.stringify(provenanceManifest, null, 2)}\n`,
  )

  const feedbackRow = roster.find(row => row.id === 'message-feedback')
  feedbackRow.config = { maxNoteBytes: 8192 }
  writeFileSync(
    join(REPO_ROOT, 'packages/runtime/roster.json'),
    `${JSON.stringify(roster, null, 2)}\n`,
  )

  applyMydshLocalAdaptations()
  console.log(`导入 ${String(records.length)} 个框架与业务源码包；基线 ${revision}`)
}

runImportPipeline()
