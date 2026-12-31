/**
 * macOS 应用打包脚本：将编译后的主进程/渲染层、最小桌面依赖与离线核心 `lib/mydsh-runtime`
 * 通过 `@electron/packager` 封装为 `.app`，支持默认 ad-hoc、自签名证书与 Apple Developer ID 签名，
 * 并在深度签名后重算离线核心摘要再重封外层代码签名。
 * 运行在 macOS 打包 Node 进程；拥有临时暂存目录，结束时在 `finally` 中统一清理。
 */
import { packager } from '@electron/packager'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PRODUCT_BUNDLE_ID, PRODUCT_NAME, PRODUCT_SLUG } from '../lib/shared/product.js'
import { buildFinalCodesignArgs, resolveMacSigningConfig } from './macos-signing.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const CORE_BUNDLE_DIR = join(REPO_ROOT, 'lib', 'mydsh-runtime')
const ENTITLEMENTS_PATH = join(REPO_ROOT, 'build', 'entitlements.mac.plist')
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/iu
const POSITIVE_INT_PATTERN = /^\d+$/u
const SUPPORTED_ARCHS = new Set(['arm64', 'x64'])

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function locateCachedElectronZip(archiveName) {
  const searchRoots = [
    join(REPO_ROOT, 'node_modules', '.cache', 'electron-packager'),
    join(homedir(), 'Library', 'Caches', 'electron'),
  ]
  for (const baseDir of searchRoots) {
    if (!existsSync(baseDir)) continue
    if (existsSync(join(baseDir, archiveName))) return baseDir
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const nestedDir = join(baseDir, entry.name)
      if (existsSync(join(nestedDir, archiveName))) return nestedDir
    }
  }
  return undefined
}

function validatePackagingInputs({ manifest, arch, buildVersion, desktopDependencies }) {
  if (process.platform !== 'darwin') {
    throw new Error('MyDSH 的 macOS 应用只能在 macOS 上构建。')
  }
  if (arch !== process.arch) {
    throw new Error(`当前核心原生依赖未构建为 darwin-${arch}，请在对应架构构建。`)
  }
  if (!SUPPORTED_ARCHS.has(arch)) {
    throw new Error(`不支持的 macOS 架构：${arch}`)
  }
  if (manifest.productName !== PRODUCT_NAME || manifest.name !== PRODUCT_SLUG) {
    throw new Error('package.json 的产品身份与发行脚本不一致。')
  }
  if (typeof manifest.version !== 'string' || !SEMVER_PATTERN.test(manifest.version)) {
    throw new Error('package.json 必须包含有效的语义化版本。')
  }
  if (!POSITIVE_INT_PATTERN.test(buildVersion) || Number(buildVersion) < 1) {
    throw new Error('MYDSH_BUILD_VERSION 必须是正整数。')
  }
  for (const [depName, depVersion] of Object.entries(desktopDependencies)) {
    if (typeof depVersion !== 'string' || depVersion === '') {
      throw new Error(`package.json 缺少桌面运行依赖 ${depName}。`)
    }
  }
  const coreManifestPath = join(CORE_BUNDLE_DIR, 'manifest.json')
  if (!existsSync(coreManifestPath) || !existsSync(join(CORE_BUNDLE_DIR, 'runtime.asar'))) {
    throw new Error('缺少离线核心安装包，请先完成 build:runtime。')
  }
  const coreManifest = readJsonFile(coreManifestPath)
  if (coreManifest.version !== manifest.version) {
    throw new Error('离线核心版本与应用版本不一致。')
  }
}

function stageApplicationDirectory({ applicationRoot, manifest, desktopDependencies }) {
  const requireFromHere = createRequire(import.meta.url)
  const runtimeManifest = {
    name: manifest.name,
    productName: manifest.productName,
    version: manifest.version,
    description: manifest.description,
    repository: manifest.repository,
    private: true,
    type: 'module',
    main: 'lib/main/index.js',
    license: manifest.license,
    dependencies: desktopDependencies,
  }
  writeFileSync(
    join(applicationRoot, 'package.json'),
    `${JSON.stringify(runtimeManifest, null, 2)}\n`,
    { mode: 0o600 },
  )
  // 离线核心包含原生模块与工具链，需作为普通 extraResource 交付，不能封入 app.asar 或重复复制。
  cpSync(join(REPO_ROOT, 'lib'), join(applicationRoot, 'lib'), {
    recursive: true,
    filter: itemPath => itemPath !== CORE_BUNDLE_DIR && !itemPath.startsWith(`${CORE_BUNDLE_DIR}/`),
  })
  mkdirSync(join(applicationRoot, 'node_modules'), { recursive: true, mode: 0o700 })
  for (const depName of Object.keys(desktopDependencies)) {
    const depDir = dirname(requireFromHere.resolve(`${depName}/package.json`))
    cpSync(depDir, join(applicationRoot, 'node_modules', depName), {
      recursive: true,
      dereference: true,
    })
  }
  cpSync(join(REPO_ROOT, 'LICENSE'), join(applicationRoot, 'LICENSE'))
}

function buildOsxSignConfig(signingConfig) {
  if (signingConfig === undefined) return undefined
  // @electron/osx-sign v2 通过 optionsForFile 接收硬化运行时与权限配置；
  // 关闭 identityValidation 以允许 CI 临时钥匙串中未信任根的自签名证书通过身份查找。
  return {
    identity: signingConfig.identity,
    ...(signingConfig.keychain === undefined ? {} : { keychain: signingConfig.keychain }),
    identityValidation: false,
    continueOnError: false,
    optionsForFile: () => ({
      entitlements: ENTITLEMENTS_PATH,
      hardenedRuntime: true,
      ...(signingConfig.timestamp === undefined ? {} : { timestamp: signingConfig.timestamp }),
    }),
  }
}

function refreshPackagedCoreDigests(applicationPath) {
  const packagedCoreDir = join(applicationPath, 'Contents', 'Resources', 'mydsh-runtime')
  const manifestPath = join(packagedCoreDir, 'manifest.json')
  const packagedManifest = readJsonFile(manifestPath)
  const physicalRoot =
    packagedManifest.archive === undefined ? join(packagedCoreDir, 'payload') : packagedCoreDir
  for (const [relativePath, record] of Object.entries(packagedManifest.files)) {
    const absolutePath = join(physicalRoot, relativePath)
    const content = readFileSync(absolutePath)
    record.sha256 = createHash('sha256').update(content).digest('hex')
    record.size = statSync(absolutePath).size
  }
  writeFileSync(manifestPath, `${JSON.stringify(packagedManifest, null, 2)}\n`)
}

function finalizeApplicationSignature(applicationPath, signingConfig) {
  if (signingConfig === undefined) {
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', applicationPath], {
      stdio: 'inherit',
    })
  }
  // 深度签名可能改写离线核心内原生二进制；先按实际发行字节回写清单摘要，再重封外层代码签名。
  refreshPackagedCoreDigests(applicationPath)
  execFileSync(
    '/usr/bin/codesign',
    buildFinalCodesignArgs({
      applicationPath,
      entitlementsPath: ENTITLEMENTS_PATH,
      signingConfig,
    }),
    { stdio: 'inherit' },
  )
}

async function runMacPackaging() {
  const manifest = readJsonFile(join(REPO_ROOT, 'package.json'))
  const electronManifest = readJsonFile(join(REPO_ROOT, 'node_modules/electron/package.json'))
  const arch = process.env.MYDSH_ARCH ?? process.arch
  const previewNumber = String(manifest.version).match(/-preview\.(\d+)$/u)?.[1]
  const buildVersion = process.env.MYDSH_BUILD_VERSION ?? previewNumber ?? '1'
  const desktopDependencies = {
    ws: manifest.dependencies?.ws,
    yaml: manifest.dependencies?.yaml,
  }
  validatePackagingInputs({ manifest, arch, buildVersion, desktopDependencies })

  const signingConfig = resolveMacSigningConfig(process.env)
  const archiveName = `electron-v${electronManifest.version}-darwin-${arch}.zip`
  const cachedZipDir = locateCachedElectronZip(archiveName)
  const osxSign = buildOsxSignConfig(signingConfig)
  const tempRoot = mkdtempSync(join(tmpdir(), 'mydsh-package-'))
  const applicationRoot = join(tempRoot, 'app')
  mkdirSync(applicationRoot, { recursive: true, mode: 0o700 })

  try {
    stageApplicationDirectory({ applicationRoot, manifest, desktopDependencies })
    const zipOption =
      cachedZipDir === undefined
        ? {
            download: { cacheRoot: join(REPO_ROOT, 'node_modules', '.cache', 'electron-packager') },
          }
        : { electronZipDir: cachedZipDir }
    const generatedDirs = await packager({
      dir: applicationRoot,
      out: join(REPO_ROOT, 'out'),
      platform: 'darwin',
      arch,
      name: PRODUCT_NAME,
      executableName: PRODUCT_NAME,
      appBundleId: PRODUCT_BUNDLE_ID,
      appCategoryType: 'public.app-category.developer-tools',
      appVersion: manifest.version,
      buildVersion,
      electronVersion: electronManifest.version,
      ...zipOption,
      icon: join(REPO_ROOT, 'assets', 'app-icon.icns'),
      asar: { unpack: '**/lib/main/*.node' },
      extraResource: [CORE_BUNDLE_DIR],
      overwrite: true,
      prune: true,
      junk: true,
      ...(osxSign === undefined ? {} : { osxSign }),
      extendInfo: {
        NSAppTransportSecurity: {
          NSAllowsArbitraryLoads: false,
          NSAllowsLocalNetworking: true,
        },
        NSHumanReadableCopyright: 'Copyright © 2026 MyDSH contributors',
      },
    })
    if (generatedDirs.length !== 1 || generatedDirs[0] === undefined) {
      throw new Error(`预期生成一个 macOS 应用，实际为 ${String(generatedDirs.length)} 个。`)
    }
    const applicationPath = join(generatedDirs[0], `${PRODUCT_NAME}.app`)
    finalizeApplicationSignature(applicationPath, signingConfig)
    const signingSummary =
      signingConfig === undefined ? 'ad-hoc' : `${signingConfig.mode} (${signingConfig.name})`
    console.log(`package-macos: ${applicationPath} [${signingSummary}]`)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

await runMacPackaging()
