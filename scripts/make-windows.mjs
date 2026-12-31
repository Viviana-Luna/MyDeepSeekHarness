/**
 * Windows x64 按用户 NSIS 安装包构建脚本：从预打包目录 `out/MyDSH-win32-x64` 生成支持自定义
 * 安装路径、非管理员权限且卸载保留用户数据的离线安装程序，不执行代码签名或自动发布。
 * 运行在 Windows 打包 Node 进程，不持有长期资源。
 */
import { Arch, Platform, build } from 'electron-builder'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createWindowsInstallerConfig } from './windows-installer-config.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')

async function readJsonAsync(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'))
}

async function verifyPrepackagedDirectory(packagedDir, expectedVersion) {
  const coreManifest = await readJsonAsync(
    join(packagedDir, 'resources/mydsh-runtime/manifest.json'),
  )
  if (
    coreManifest.platform !== 'win32' ||
    coreManifest.arch !== 'x64' ||
    coreManifest.version !== expectedVersion
  ) {
    throw new Error('应用目录中的核心版本或平台不匹配')
  }
}

async function buildWindowsInstaller() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('Windows 安装包只能在 Windows x64 上生成')
  }
  const appManifest = await readJsonAsync(join(REPO_ROOT, 'package.json'))
  const packagedDir = join(REPO_ROOT, 'out/MyDSH-win32-x64')
  await verifyPrepackagedDirectory(packagedDir, appManifest.version)

  const electronManifest = await readJsonAsync(
    join(REPO_ROOT, 'node_modules/electron/package.json'),
  )
  const config = createWindowsInstallerConfig({
    root: REPO_ROOT,
    version: appManifest.version,
    electronVersion: electronManifest.version,
  })
  if (!existsSync(config.nsis.include)) {
    throw new Error(`缺少 Windows 安装向导脚本：${config.nsis.include}`)
  }

  // 新版 7-Zip 默认选用的 ARM64 / BCJ2 过滤器与随包 Nsis7z 不兼容，会导致解压静默漏文件；
  // 强制固定为 BCJ 以覆盖外部环境变量（上游跟踪：electron-builder#9983）。
  process.env.ELECTRON_BUILDER_7Z_FILTER = 'BCJ'
  await build({
    prepackaged: packagedDir,
    targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
    publish: 'never',
    config,
  })
  console.log('Windows 按用户安装包已生成，支持自定义安装路径，用户数据由卸载程序保留。')
}

await buildWindowsInstaller()
