/**
 * 评测用源码工作区模块解析器：在仅编译工作区产物的源码测试与评测环境中，
 * 通过 Node `registerHooks` 与 Cordis Loader 钩子解析 `@deepseek-ai/*` 与 `@mydsh/*` 包路径。
 * 运行在 Node / Vitest 进程；进程级解析钩子仅注册一次，无外部文件写入。
 */
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))

const MYDSH_WORKSPACE_PACKAGES = [
  ['@mydsh/llm-chatgpt', 'packages/llm/llm-chatgpt'],
  ['@mydsh/compaction-chatgpt', 'packages/compaction/compaction-chatgpt'],
  ['@mydsh/auto-review', 'packages/interaction/auto-review'],
  ['@mydsh/ssh', 'packages/connections/ssh'],
  ['@mydsh/database', 'packages/connections/database'],
  ['@mydsh/connection-access', 'packages/connections/access'],
  ['@mydsh/browser-automation', 'packages/automation/browser'],
  ['@mydsh/computer-use', 'packages/automation/computer-use'],
  ['@mydsh/cli-bridge', 'packages/cli/cli-bridge'],
  ['@mydsh/acp', 'packages/acp/client'],
  ['@mydsh/presets', 'packages/preset/mydsh-presets'],
]

function loadWorkspacePackageMap() {
  const upstreamManifest = JSON.parse(
    readFileSync(join(REPO_ROOT, 'docs/upstream/dsh/manifest.json'), 'utf8'),
  )
  const directoryByPackage = new Map()
  for (const record of upstreamManifest.packages) {
    directoryByPackage.set(record.name, join(REPO_ROOT, record.path))
  }
  for (const [name, relativePath] of MYDSH_WORKSPACE_PACKAGES) {
    directoryByPackage.set(name, join(REPO_ROOT, relativePath))
  }
  return directoryByPackage
}

const PACKAGE_DIRECTORIES = loadWorkspacePackageMap()
const MANIFEST_CACHE = new Map()
let hooksRegistered = false

function readPackageManifest(pkgDir) {
  const cached = MANIFEST_CACHE.get(pkgDir)
  if (cached) return cached
  const parsed = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  MANIFEST_CACHE.set(pkgDir, parsed)
  return parsed
}

function parsePackageSpecifier(specifier) {
  const segments = specifier.split('/')
  const nameSegments = specifier.startsWith('@') ? 2 : 1
  const pkgName = segments.slice(0, nameSegments).join('/')
  const subpathPart = segments.slice(nameSegments).join('/')
  return { pkgName, subpath: subpathPart ? `./${subpathPart}` : '.' }
}

function resolveExportRelativePath(manifest, subpath) {
  const exportEntry = manifest.exports?.[subpath]
  if (typeof exportEntry === 'string') return exportEntry
  if (typeof exportEntry === 'object' && exportEntry !== null) {
    return exportEntry.default ?? exportEntry.import
  }
  if (subpath === '.') return manifest.main ?? './lib/index.js'
  return undefined
}

function mapWorkspaceSpecifierToUrl(specifier) {
  if (!specifier.startsWith('@deepseek-ai/') && !specifier.startsWith('@mydsh/')) {
    return undefined
  }
  const { pkgName, subpath } = parsePackageSpecifier(specifier)
  const pkgDir = PACKAGE_DIRECTORIES.get(pkgName)
  if (!pkgDir) return undefined
  if (subpath === './package.json') {
    return pathToFileURL(join(pkgDir, 'package.json')).href
  }
  const manifest = readPackageManifest(pkgDir)
  const relativeTarget = resolveExportRelativePath(manifest, subpath)
  if (!relativeTarget) return undefined
  return pathToFileURL(resolve(pkgDir, relativeTarget)).href
}

/**
 * 确保当前 Node 进程已注册一次源码工作区 ESM 解析钩子。
 */
export function ensureWorkspaceModuleHooks() {
  if (hooksRegistered) return
  hooksRegistered = true
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const targetUrl = mapWorkspaceSpecifierToUrl(specifier)
      if (targetUrl) return { url: targetUrl, shortCircuit: true }
      return nextResolve(specifier, context)
    },
  })
}

ensureWorkspaceModuleHooks()

/**
 * 将工作区包说明符映射为本地编译产物的 `file://` URL；未命中时原样返回。
 * @param {string} specifier 包名或带子路径的模块说明符。
 * @returns {string}
 */
export function resolveWorkspaceModuleUrl(specifier) {
  return mapWorkspaceSpecifierToUrl(specifier) ?? specifier
}

/**
 * 向评测或单元测试的 Cordis 根上下文注入工作区包元信息与模块导入钩子，
 * 使 `Loader` 与 `AgentPresets` 能够直接从本地编译目录加载插件。
 * @param {any} ctx 目标 Cordis 根上下文。
 */
export function installWorkspacePresetResolver(ctx) {
  ensureWorkspaceModuleHooks()
  ctx.provide('pluginPackages', {
    packageOf(specifier) {
      const { pkgName } = parsePackageSpecifier(specifier)
      const dir = PACKAGE_DIRECTORIES.get(pkgName)
      if (!dir) return undefined
      const manifestPath = join(dir, 'package.json')
      const manifest = readPackageManifest(dir)
      return {
        name: typeof manifest.name === 'string' ? manifest.name : pkgName,
        version: typeof manifest.version === 'string' ? manifest.version : undefined,
        dir,
        manifestPath,
        manifest,
      }
    },
  })
  ctx.loader.internal = {
    import(specifier) {
      const targetUrl = resolveWorkspaceModuleUrl(specifier)
      return import(/* @vite-ignore */ targetUrl)
    },
  }
}
