/**
 * macOS 打包产物验收脚本：校验 `MyDSH.app`（及启用 `--made` 时的 `.dmg` 镜像）的 Info.plist 身份、
 * ATS 安全约束、离线核心逐文件完整性、ASAR 依赖白名单、原生二进制架构与代码签名；
 * 当环境提供 `MYDSH_SIGN_IDENTITY` 时进一步核验非 ad-hoc 指定代码要求（DR）。
 * 运行在 macOS 验收 Node 进程；DMG 验收期间的只读挂载点在 `finally` 中自动卸载并清理。
 */
import { extractFile, listPackage } from '@electron/asar'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseRuntimeBundleManifest } from '../lib/main/runtime/runtime-install.js'
import { PRODUCT_BUNDLE_ID, PRODUCT_NAME, PRODUCT_SLUG } from '../lib/shared/product.js'
import { formatHdiutilErrorDetail, runHdiutilWithRetry } from './macos-hdiutil.mjs'
import { inspectAppSignatureRequirement } from './macos-signing.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const ALLOWED_ASAR_MODULES = ['yaml', 'ws']
const REQUIRED_CORE_MODULES = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-agent-loop',
  'typescript',
  'esbuild',
  'npm',
  '@mydsh/sdk',
  '@mydsh/desktop-services',
  '@mydsh/browser-automation',
  '@mydsh/computer-use',
  '@vscode/ripgrep',
]
const REQUIRED_CORE_LICENSES = ['LICENSE', 'manifest.json', 'README.zh.md']

function readPlistKey(plistPath, key) {
  return execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plistPath], {
    encoding: 'utf8',
  }).trim()
}

function readLipoArchitectures(binaryPath) {
  return execFileSync('/usr/bin/lipo', ['-archs', binaryPath], { encoding: 'utf8' })
    .trim()
    .split(/\s+/u)
}

function verifyApplicationSignature({ targetAppPath, label, expectCertificate, failures }) {
  try {
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', targetAppPath], {
      stdio: 'pipe',
    })
  } catch {
    failures.push(`${label}代码签名校验失败`)
    return
  }
  if (!expectCertificate) return
  const inspected = spawnSync(
    '/usr/bin/codesign',
    ['-dv', '--verbose=4', '-r', '-', targetAppPath],
    { encoding: 'utf8' },
  )
  if (inspected.status !== 0) {
    failures.push(`${label}无法读取代码签名详情`)
    return
  }
  const combinedOutput = `${inspected.stdout ?? ''}\n${inspected.stderr ?? ''}`
  const requirement = inspectAppSignatureRequirement(combinedOutput, PRODUCT_BUNDLE_ID)
  if (!requirement.ok) {
    failures.push(`${label}固定证书签名校验失败：${requirement.reason}`)
  }
}

function verifyCorePhysicalTree(physicalRoot, manifest, isArchived) {
  const pendingDirs = [physicalRoot]
  const remaining = new Set(Object.keys(manifest.files))
  while (pendingDirs.length > 0) {
    const currentDir = pendingDirs.pop()
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = join(currentDir, entry.name)
      if (entry.isSymbolicLink()) {
        throw new Error('核心安装包不得包含符号链接')
      }
      if (entry.isDirectory()) {
        pendingDirs.push(fullPath)
        continue
      }
      const key = relative(physicalRoot, fullPath).split(/[\\/]/u).join('/')
      if (isArchived && key === 'manifest.json') continue
      const expected = manifest.files[key]
      if (!entry.isFile() || expected === undefined) {
        throw new Error(`核心存在清单外内容：${key}`)
      }
      const bytes = readFileSync(fullPath)
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (bytes.length !== expected.size || digest !== expected.sha256) {
        throw new Error(`核心文件校验失败：${key}`)
      }
      if (expected.executable && (statSync(fullPath).mode & 0o111) === 0) {
        throw new Error(`核心工具缺少执行权限：${key}`)
      }
      remaining.delete(key)
    }
  }
  if (remaining.size > 0) {
    throw new Error(`核心缺少文件：${remaining.values().next().value}`)
  }
}

function verifyCoreBundle(bundlePath, applicationVersion, failures) {
  try {
    const manifest = parseRuntimeBundleManifest(
      JSON.parse(readFileSync(join(bundlePath, 'manifest.json'), 'utf8')),
    )
    if (manifest.version !== applicationVersion) {
      throw new Error('核心版本与应用版本不匹配')
    }
    const isArchived = typeof manifest.archive === 'string' && manifest.archive.length > 0
    const physicalRoot = isArchived ? bundlePath : join(bundlePath, 'payload')
    verifyCorePhysicalTree(physicalRoot, manifest, isArchived)

    const asarEntries = isArchived
      ? new Set(
          listPackage(join(bundlePath, manifest.archive)).map(entry => entry.replaceAll('\\', '/')),
        )
      : null
    for (const moduleName of REQUIRED_CORE_MODULES) {
      const hasModule = asarEntries
        ? asarEntries.has(`/node_modules/${moduleName}/package.json`)
        : Boolean(manifest.files[`node_modules/${moduleName}/package.json`])
      if (!hasModule) {
        throw new Error(`核心缺少必要模块 ${moduleName}`)
      }
    }
    for (const licenseFile of REQUIRED_CORE_LICENSES) {
      if (!manifest.files[`licenses/deepseek-harness/${licenseFile}`]) {
        throw new Error(`核心缺少 DSH 来源或许可材料 ${licenseFile}`)
      }
    }
  } catch (error) {
    failures.push(`离线核心安装包无效：${error.message}`)
  }
}

function findUnsafeSymlinks(rootPath) {
  const pendingDirs = [rootPath]
  const unsafeLinks = []
  while (pendingDirs.length > 0) {
    const currentDir = pendingDirs.pop()
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const entryPath = join(currentDir, entry.name)
      if (entry.isSymbolicLink()) {
        const linkTarget = readlinkSync(entryPath)
        const resolvedTarget = resolve(dirname(entryPath), linkTarget)
        const relToRoot = relative(rootPath, resolvedTarget)
        const escapesRoot =
          relToRoot === '..' || relToRoot.startsWith(`..${sep}`) || isAbsolute(relToRoot)
        if (isAbsolute(linkTarget) || escapesRoot) {
          unsafeLinks.push(`${relative(rootPath, entryPath)} -> ${linkTarget}`)
        }
      } else if (entry.isDirectory()) {
        pendingDirs.push(entryPath)
      }
    }
  }
  return unsafeLinks
}

async function verifyDmgApplication(dmgPath, expectCertificate, failures) {
  const mountPath = mkdtempSync(join(tmpdir(), 'mydsh-dmg-verify-'))
  let isMounted = false
  try {
    try {
      await runHdiutilWithRetry([
        'attach',
        '-readonly',
        '-nobrowse',
        '-mountpoint',
        mountPath,
        dmgPath,
      ])
    } catch (error) {
      failures.push(`无法以只读方式挂载 DMG 进行应用验收：${formatHdiutilErrorDetail(error)}`)
      return
    }
    isMounted = true

    const mountedAppPath = join(mountPath, `${PRODUCT_NAME}.app`)
    if (!existsSync(mountedAppPath)) {
      failures.push(`DMG 内缺少 ${PRODUCT_NAME}.app`)
      return
    }
    try {
      const unsafeLinks = findUnsafeSymlinks(mountedAppPath)
      if (unsafeLinks.length > 0) {
        failures.push(`DMG 内应用包含越界或绝对符号链接：${unsafeLinks.slice(0, 5).join('；')}`)
      }
    } catch {
      failures.push('无法读取 DMG 内应用的符号链接结构')
      return
    }
    verifyApplicationSignature({
      targetAppPath: mountedAppPath,
      label: 'DMG 内应用',
      expectCertificate,
      failures,
    })
  } finally {
    if (isMounted) {
      try {
        await runHdiutilWithRetry(['detach', mountPath])
        isMounted = false
      } catch (error) {
        failures.push(`DMG 验收挂载点清理失败：${formatHdiutilErrorDetail(error)}`)
      }
    }
    if (!isMounted) {
      rmSync(mountPath, { recursive: true, force: true })
    }
  }
}

function verifyInfoPlist(plistPath, expectedVersion, failures) {
  const assertions = [
    ['CFBundleIdentifier', PRODUCT_BUNDLE_ID, 'Bundle ID 不正确'],
    ['CFBundleName', PRODUCT_NAME, 'CFBundleName 不正确'],
    ['CFBundleDisplayName', PRODUCT_NAME, 'CFBundleDisplayName 不正确'],
    ['CFBundleExecutable', PRODUCT_NAME, 'CFBundleExecutable 不正确'],
    ['CFBundleShortVersionString', expectedVersion, '应用版本不正确'],
    ['NSAppTransportSecurity:NSAllowsArbitraryLoads', 'false', 'ATS 不得允许任意网络加载'],
    ['NSAppTransportSecurity:NSAllowsLocalNetworking', 'true', 'ATS 本地网络配置不正确'],
  ]
  for (const [key, expected, message] of assertions) {
    if (readPlistKey(plistPath, key) !== expected) {
      failures.push(message)
    }
  }
}

function isDisallowedAsarEntry(entry) {
  if (entry.startsWith('/node_modules/')) {
    return !ALLOWED_ASAR_MODULES.some(
      mod => entry === `/node_modules/${mod}` || entry.startsWith(`/node_modules/${mod}/`),
    )
  }
  return ['/packages/', '/apps/', '/src/', '/tests/'].some(prefix => entry.startsWith(prefix))
}

function verifyAsarAndRuntimeManifest({ asarPath, resourcesPath, appManifest, failures }) {
  const entries = listPackage(asarPath)
  if (!entries.includes('/package.json') || !entries.includes('/lib/main/index.js')) {
    failures.push('ASAR 缺少运行时入口')
  }
  const ripgrepLicense = join(
    resourcesPath,
    'mydsh-runtime/runtime.asar.unpacked/node_modules/@vscode/ripgrep/LICENSE',
  )
  if (!existsSync(ripgrepLicense)) {
    failures.push('离线核心缺少 Ripgrep 许可证')
  }
  if (!entries.includes('/node_modules/yaml/package.json')) {
    failures.push('ASAR 缺少数据导入所需的 YAML 解析依赖')
  }
  if (!entries.includes('/node_modules/ws/package.json')) {
    failures.push('ASAR 缺少外置浏览器 CDP 所需的 WebSocket（ws）依赖')
  }
  const unpackedComputerUse = join(resourcesPath, 'app.asar.unpacked/lib/main/computer-use.node')
  if (!entries.includes('/lib/main/computer-use.node') || !existsSync(unpackedComputerUse)) {
    failures.push('ASAR 未携带或未解包桌面 Computer Use 原生模块 lib/main/computer-use.node')
  }
  if (entries.some(entry => entry.startsWith('/lib/mydsh-runtime/'))) {
    failures.push('核心安装包不应重复封入 ASAR')
  }
  if (entries.some(isDisallowedAsarEntry)) {
    failures.push('ASAR 携带了未批准依赖、DSH 源码或测试源码')
  }

  const runtimeManifest = JSON.parse(extractFile(asarPath, 'package.json').toString('utf8'))
  const hasExtraDeps = Object.keys(runtimeManifest.dependencies ?? {}).some(
    name => !ALLOWED_ASAR_MODULES.includes(name),
  )
  if (
    runtimeManifest.name !== PRODUCT_SLUG ||
    runtimeManifest.productName !== PRODUCT_NAME ||
    runtimeManifest.version !== appManifest.version ||
    runtimeManifest.main !== 'lib/main/index.js' ||
    runtimeManifest.dependencies?.yaml !== appManifest.dependencies?.yaml ||
    runtimeManifest.dependencies?.ws !== appManifest.dependencies?.ws ||
    hasExtraDeps
  ) {
    failures.push('ASAR 运行时 manifest 身份不正确')
  }
}

function verifyNativeBinaries({ ripgrepPath, runtimeNodePtyPath, resourcesPath, arch, failures }) {
  try {
    const versionOut = execFileSync(ripgrepPath, ['--version'], { encoding: 'utf8' })
    if (!versionOut.startsWith('ripgrep ')) {
      failures.push('固定 Ripgrep 二进制无法报告版本')
    }
    if (!readLipoArchitectures(ripgrepPath).includes(arch)) {
      failures.push(`Ripgrep 二进制不包含目标架构 ${arch}`)
    }
  } catch {
    failures.push('固定 Ripgrep 二进制无法执行或检查架构')
  }

  const nativeTargets = [
    join(runtimeNodePtyPath, 'pty.node'),
    join(runtimeNodePtyPath, 'spawn-helper'),
    join(resourcesPath, 'app.asar.unpacked/lib/main/computer-use.node'),
    join(resourcesPath, 'app.asar.unpacked/lib/main/window-controls.node'),
  ]
  try {
    for (const targetPath of nativeTargets) {
      if (!readLipoArchitectures(targetPath).includes(arch)) {
        failures.push(`原生模块文件不包含目标架构 ${arch}：${targetPath}`)
      }
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    failures.push(`无法检查原生模块架构：${detail}`)
  }
}

async function main() {
  const appManifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const arch = process.env.MYDSH_ARCH ?? process.arch
  const expectCertificate = (process.env.MYDSH_SIGN_IDENTITY ?? '').trim() !== ''
  const applicationPath = join(
    REPO_ROOT,
    'out',
    `${PRODUCT_NAME}-darwin-${arch}`,
    `${PRODUCT_NAME}.app`,
  )
  const resourcesPath = join(applicationPath, 'Contents', 'Resources')
  const plistPath = join(applicationPath, 'Contents', 'Info.plist')
  const asarPath = join(resourcesPath, 'app.asar')
  const executablePath = join(applicationPath, 'Contents', 'MacOS', PRODUCT_NAME)
  const coreBundlePath = join(resourcesPath, 'mydsh-runtime')
  const runtimeNodePtyPath = join(
    coreBundlePath,
    'runtime.asar.unpacked/node_modules/@mydsh/desktop-services/node_modules/node-pty/build/Release',
  )
  const ripgrepPath = join(
    coreBundlePath,
    'runtime.asar.unpacked/node_modules',
    `@vscode/ripgrep-darwin-${arch}`,
    'bin/rg',
  )

  const failures = []
  if (!existsSync(applicationPath)) failures.push('缺少 MyDSH.app')
  if (!existsSync(executablePath)) failures.push('缺少已重命名的 MyDSH 主可执行文件')
  if (!existsSync(asarPath)) failures.push('缺少 app.asar')
  if (!existsSync(ripgrepPath)) failures.push('离线核心缺少项目文件索引所需的固定 Ripgrep 二进制')
  if (existsSync(join(resourcesPath, 'rg'))) {
    failures.push('桌面资源不应重复携带已迁入运行核心的 Ripgrep')
  }
  verifyCoreBundle(coreBundlePath, appManifest.version, failures)
  if (
    !existsSync(join(runtimeNodePtyPath, 'pty.node')) ||
    !existsSync(join(runtimeNodePtyPath, 'spawn-helper'))
  ) {
    failures.push('离线核心缺少用户终端所需的 node-pty 原生模块或启动助手')
  }

  if (failures.length === 0) {
    verifyInfoPlist(plistPath, appManifest.version, failures)
    verifyApplicationSignature({
      targetAppPath: applicationPath,
      label: '应用',
      expectCertificate,
      failures,
    })
    verifyAsarAndRuntimeManifest({ asarPath, resourcesPath, appManifest, failures })
    verifyNativeBinaries({ ripgrepPath, runtimeNodePtyPath, resourcesPath, arch, failures })
  }

  if (process.argv.includes('--made')) {
    const dmgFileName = `mydsh-macOS-${arch}-${appManifest.version}.dmg`
    const dmgPath = join(REPO_ROOT, 'out', 'make', dmgFileName)
    if (!existsSync(dmgPath)) {
      failures.push(`缺少发行产物：${dmgFileName}`)
    } else {
      try {
        await runHdiutilWithRetry(['verify', dmgPath])
      } catch (error) {
        failures.push(`DMG 镜像完整性校验失败：${formatHdiutilErrorDetail(error)}`)
      }
      await verifyDmgApplication(dmgPath, expectCertificate, failures)
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`verify-package: ${failure}`)
    }
    process.exitCode = 1
    return
  }
  console.log(
    `verify-package: ${PRODUCT_NAME} ${appManifest.version} (${arch}) 身份、签名和内容有效。`,
  )
}

await main()
