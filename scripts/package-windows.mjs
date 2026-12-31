/**
 * Windows x64 应用目录打包脚本：复用已构建的 `assets/app-icon.icns` PNG 分块生成 ICO 图标，
 * 装配 Electron 运行时、最小桌面依赖与离线核心 `lib/mydsh-runtime` 输出至 `out/MyDSH-win32-x64`，
 * 并同步导出 `out/MyDSH.ico` 供后续 NSIS 安装包复用。
 * 运行在 Windows 构建 Node 进程；拥有临时暂存目录，并在退出前通过 `finally` 自动清理。
 */
import { packager } from '@electron/packager'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PRODUCT_BUNDLE_ID, PRODUCT_NAME, PRODUCT_SLUG } from '../lib/shared/product.js'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const CORE_BUNDLE_DIR = join(REPO_ROOT, 'lib', 'mydsh-runtime')
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/iu
const POSITIVE_INT_PATTERN = /^\d+$/u

// ICO 容器仅接受边长不超过 256px 的图像条目，直接从已校验的 ICNS 中提取对应 PNG 分块。
const ICO_SOURCE_CHUNKS = [
  { type: 'icp4', size: 16 },
  { type: 'icp5', size: 32 },
  { type: 'icp6', size: 64 },
  { type: 'ic07', size: 128 },
  { type: 'ic08', size: 256 },
]

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function verifyOfflineElectronArchive({ electronZipDir, electronVersion, arch }) {
  if (!electronZipDir) return
  const requireFromHere = createRequire(import.meta.url)
  const archiveName = `electron-v${electronVersion}-win32-${arch}.zip`
  const checksumsPath = join(
    dirname(requireFromHere.resolve('electron/package.json')),
    'checksums.json',
  )
  const officialChecksums = readJsonFile(checksumsPath)
  const actualDigest = createHash('sha256')
    .update(readFileSync(join(electronZipDir, archiveName)))
    .digest('hex')
  if (actualDigest !== officialChecksums[archiveName]) {
    throw new Error('离线 Electron ZIP 与官方摘要不一致')
  }
}

function validateWindowsInputs({ manifest, arch, buildVersion, desktopDependencies }) {
  if (process.platform !== 'win32') {
    throw new Error('MyDSH 的 Windows 应用只能在 Windows 上构建。')
  }
  if (arch !== process.arch) {
    throw new Error(`当前核心原生依赖未构建为 win32-${arch}，请在对应架构构建。`)
  }
  if (arch !== 'x64') {
    throw new Error(`不支持的 Windows 架构：${arch}`)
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
  if (coreManifest.platform !== 'win32' || coreManifest.arch !== arch) {
    throw new Error('离线核心平台或架构不匹配。')
  }
  if (coreManifest.version !== manifest.version) {
    throw new Error('离线核心版本与应用版本不一致。')
  }
}

function extractIcnsChunk(icnsBuffer, targetType) {
  let cursor = 8
  while (cursor + 8 <= icnsBuffer.length) {
    const chunkType = icnsBuffer.toString('ascii', cursor, cursor + 4)
    const chunkSize = icnsBuffer.readUInt32BE(cursor + 4)
    if (chunkSize < 8 || cursor + chunkSize > icnsBuffer.length) {
      throw new Error('应用图标 ICNS 结构无效。')
    }
    if (chunkType === targetType) {
      return icnsBuffer.subarray(cursor + 8, cursor + chunkSize)
    }
    cursor += chunkSize
  }
  return undefined
}

function generateWindowsIco(destinationPath) {
  const icnsBuffer = readFileSync(join(REPO_ROOT, 'assets', 'app-icon.icns'))
  const frames = ICO_SOURCE_CHUNKS.map(({ type, size }) => {
    const png = extractIcnsChunk(icnsBuffer, type)
    if (png === undefined) {
      throw new Error(`应用图标 ICNS 缺少 ${String(size)}px 分块。`)
    }
    return { size, png }
  })
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(frames.length, 4)

  let dataOffset = header.length + frames.length * 16
  const directoryEntries = frames.map(({ size, png }) => {
    const entry = Buffer.alloc(16)
    const dimByte = size >= 256 ? 0 : size
    entry.writeUInt8(dimByte, 0)
    entry.writeUInt8(dimByte, 1)
    entry.writeUInt8(0, 2)
    entry.writeUInt8(0, 3)
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(png.length, 8)
    entry.writeUInt32LE(dataOffset, 12)
    dataOffset += png.length
    return entry
  })
  const payload = Buffer.concat([header, ...directoryEntries, ...frames.map(frame => frame.png)])
  writeFileSync(destinationPath, payload, { mode: 0o644 })
}

function stageWindowsApplication({ applicationRoot, manifest, desktopDependencies }) {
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
  // 离线核心包含原生模块与随包工具链，必须保留为外部资源目录，不能打入 app.asar。
  cpSync(join(REPO_ROOT, 'lib'), join(applicationRoot, 'lib'), {
    recursive: true,
    filter: itemPath =>
      itemPath !== CORE_BUNDLE_DIR &&
      !itemPath.startsWith(`${CORE_BUNDLE_DIR}\\`) &&
      !itemPath.startsWith(`${CORE_BUNDLE_DIR}/`),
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

async function runWindowsPackaging() {
  const manifest = readJsonFile(join(REPO_ROOT, 'package.json'))
  const electronManifest = readJsonFile(join(REPO_ROOT, 'node_modules/electron/package.json'))
  const arch = process.env.MYDSH_ARCH ?? process.arch
  const previewNumber = String(manifest.version).match(/-preview\.(\d+)$/u)?.[1]
  const buildVersion = process.env.MYDSH_BUILD_VERSION ?? previewNumber ?? '1'
  const desktopDependencies = {
    ws: manifest.dependencies?.ws,
    yaml: manifest.dependencies?.yaml,
  }
  const electronZipDir = process.env.MYDSH_ELECTRON_ZIP_DIR

  verifyOfflineElectronArchive({
    electronZipDir,
    electronVersion: electronManifest.version,
    arch,
  })
  validateWindowsInputs({ manifest, arch, buildVersion, desktopDependencies })

  const tempRoot = mkdtempSync(join(tmpdir(), 'mydsh-package-win-'))
  const applicationRoot = join(tempRoot, 'app')
  const outputRoot = join(REPO_ROOT, 'out')
  mkdirSync(applicationRoot, { recursive: true, mode: 0o700 })

  try {
    const iconPath = join(tempRoot, 'app-icon.ico')
    generateWindowsIco(iconPath)
    stageWindowsApplication({ applicationRoot, manifest, desktopDependencies })

    const generatedDirs = await packager({
      dir: applicationRoot,
      out: outputRoot,
      platform: 'win32',
      arch,
      name: PRODUCT_NAME,
      executableName: PRODUCT_NAME,
      appBundleId: PRODUCT_BUNDLE_ID,
      appVersion: manifest.version,
      buildVersion,
      electronVersion: electronManifest.version,
      ...(electronZipDir ? { electronZipDir } : {}),
      icon: iconPath,
      asar: { unpack: '**/*.node' },
      extraResource: [CORE_BUNDLE_DIR],
      overwrite: true,
      prune: true,
      junk: true,
      win32metadata: {
        CompanyName: 'MyDSH contributors',
        FileDescription: PRODUCT_NAME,
        ProductName: PRODUCT_NAME,
        InternalName: PRODUCT_NAME,
        OriginalFilename: `${PRODUCT_NAME}.exe`,
      },
    })
    if (generatedDirs.length !== 1 || generatedDirs[0] === undefined) {
      throw new Error(`预期生成一个 Windows 应用，实际为 ${String(generatedDirs.length)} 个。`)
    }
    const packageDir = generatedDirs[0]
    const executablePath = join(packageDir, `${PRODUCT_NAME}.exe`)
    if (!existsSync(executablePath)) {
      throw new Error(`Windows 应用缺少可执行文件：${executablePath}`)
    }
    if (!existsSync(join(packageDir, 'resources', 'mydsh-runtime', 'runtime.asar'))) {
      throw new Error('Windows 应用没有携带离线核心归档。')
    }
    cpSync(iconPath, join(outputRoot, 'MyDSH.ico'))
    console.log(`package-windows: ${executablePath}`)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

await runWindowsPackaging()
