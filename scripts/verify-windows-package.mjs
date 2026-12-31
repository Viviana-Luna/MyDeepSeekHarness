/**
 * Windows x64 制品与按用户安装包验收脚本：校验主程序与原生模块的 x64 PE 头、`app.asar` 身份与解包模块、
 * 随包工具链与 `runtime.asar` 条目，并驱动 `verify-standalone.mjs` 与 `verify-packaged-runtime.mjs`；
 * 传入 `--made` 时额外校验 NSIS 安装包的按用户执行清单（`asInvoker`）并通过自带 Nsis7z 解包后完成全量验收。
 * 运行在 Windows 验收 Node 进程；解包临时目录由 `withExtractedWindowsInstaller` 统一清理。
 */
import { extractFile, listPackage } from '@electron/asar'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { withExtractedWindowsInstaller } from './windows-installer-verification.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const PE_HEADER_OFFSET_FIELD = 0x3c
const PE_MACHINE_X64 = 0x8664
const REQUIRED_RUNTIME_FILES = [
  'runtime.asar',
  'tools/powershell/pwsh.exe',
  'tools/git/cmd/git.exe',
  'tools/powershell/LICENSE.txt',
  'tools/git/LICENSE.txt',
  'runtime.asar.unpacked/node_modules/@vscode/ripgrep-win32-x64/bin/rg.exe',
]
const REQUIRED_RUNTIME_ASAR_ENTRIES = ['/entry.js', '/node_modules/koffi/src/koffi/index.cjs']

function assertX64PeFile(filePath, errorMessage) {
  const bytes = readFileSync(filePath)
  const peOffset = bytes.readUInt32LE(PE_HEADER_OFFSET_FIELD)
  const isPeSignature = bytes.toString('ascii', peOffset, peOffset + 4) === 'PE\0\0'
  const isX64Machine = bytes.readUInt16LE(peOffset + 4) === PE_MACHINE_X64
  if (!isPeSignature || !isX64Machine) {
    throw new Error(errorMessage)
  }
}

function verifyAppAsarContent(directory, sourceManifest) {
  const asarPath = join(directory, 'resources/app.asar')
  const entries = listPackage(asarPath).map(entry => entry.replaceAll('\\', '/'))
  if (entries.some(entry => entry.includes('/mydsh-runtime/'))) {
    throw new Error('原生核心不能封入 ASAR')
  }

  const runtimeManifest = JSON.parse(extractFile(asarPath, 'package.json').toString('utf8'))
  if (
    runtimeManifest.name !== 'mydsh' ||
    runtimeManifest.version !== sourceManifest.version ||
    runtimeManifest.dependencies?.ws !== sourceManifest.dependencies?.ws ||
    runtimeManifest.dependencies?.yaml !== sourceManifest.dependencies?.yaml
  ) {
    throw new Error('Windows 制品身份或 ASAR 运行时依赖版本不正确')
  }

  const unpackedBackground = join(
    directory,
    'resources/app.asar.unpacked/lib/main/window-background.node',
  )
  if (!entries.includes('/lib/main/window-background.node') || !existsSync(unpackedBackground)) {
    throw new Error('Windows 制品缺少自定义背景裁剪的原生模块')
  }

  const unpackedComputerUse = join(
    directory,
    'resources/app.asar.unpacked/lib/main/computer-use.node',
  )
  if (!entries.includes('/lib/main/computer-use.node') || !existsSync(unpackedComputerUse)) {
    throw new Error('Windows 制品缺少桌面 Computer Use 原生模块')
  }
  assertX64PeFile(unpackedComputerUse, 'Windows 桌面 Computer Use 原生模块不是 x64 PE')

  if (!entries.includes('/node_modules/ws/package.json')) {
    throw new Error('Windows 制品缺少外置浏览器 CDP 所需的 ws 依赖')
  }
}

function verifyPackagedDirectoryContent(directory, sourceManifest) {
  assertX64PeFile(join(directory, 'MyDSH.exe'), 'Windows 主程序不是 x64 PE')
  verifyAppAsarContent(directory, sourceManifest)

  const runtimeDir = join(directory, 'resources/mydsh-runtime')
  for (const relativeFile of REQUIRED_RUNTIME_FILES) {
    if (!existsSync(join(runtimeDir, relativeFile))) {
      throw new Error(`Windows 制品缺少必要文件：${relativeFile}`)
    }
  }
  const runtimeEntries = new Set(
    listPackage(join(runtimeDir, 'runtime.asar')).map(entry => entry.replaceAll('\\', '/')),
  )
  for (const requiredEntry of REQUIRED_RUNTIME_ASAR_ENTRIES) {
    if (!runtimeEntries.has(requiredEntry)) {
      throw new Error(`Windows 核心归档缺少必要文件：${requiredEntry}`)
    }
  }

  execFileSync(process.execPath, ['scripts/verify-standalone.mjs', '--bundle', runtimeDir], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  })
}

function verifyPackagedDirectoryRuntime(directory, foreground) {
  const args = ['scripts/verify-packaged-runtime.mjs', '--executable', join(directory, 'MyDSH.exe')]
  if (foreground) args.push('--foreground')
  execFileSync(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
  })
}

function assertPerUserInstallerManifest(installerPath) {
  const installerBytes = readFileSync(installerPath)
  const hasAsInvoker = installerBytes.includes(Buffer.from('level="asInvoker"'))
  const requiresAdmin = installerBytes.includes(Buffer.from('level="requireAdministrator"'))
  if (!hasAsInvoker || requiresAdmin) {
    throw new Error('Windows 安装包清单必须声明按当前用户执行（asInvoker），不得要求管理员提权')
  }
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('Windows 制品验收需要 Windows x64')
  }
  const sourceManifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const packagedDir = join(REPO_ROOT, 'out/MyDSH-win32-x64')
  const foreground = process.argv.includes('--foreground')

  verifyPackagedDirectoryContent(packagedDir, sourceManifest)

  if (process.argv.includes('--made')) {
    const installerPath = join(REPO_ROOT, 'out', `mydsh-Windows-x64-${sourceManifest.version}.exe`)
    if (!existsSync(installerPath)) {
      throw new Error('缺少按用户安装包')
    }
    assertPerUserInstallerManifest(installerPath)
    await withExtractedWindowsInstaller(installerPath, async extractedDir => {
      verifyPackagedDirectoryContent(extractedDir, sourceManifest)
      verifyPackagedDirectoryRuntime(extractedDir, foreground)
    })
  } else {
    verifyPackagedDirectoryRuntime(packagedDir, foreground)
  }

  console.log('Windows x64 制品完整性与真实运行验收通过。')
}

await main()
