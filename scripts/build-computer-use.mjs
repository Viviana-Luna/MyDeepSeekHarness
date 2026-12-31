/**
 * 双端 Computer Use 原生模块构建脚本：将 `native/computer-use-mac.m`（macOS）或
 * `native/computer-use-win.cc`（Windows）编译为稳定 Node-API 扩展 `lib/main/computer-use.node`，
 * 并以输入内容 SHA-256 指纹缓存跳过未变更的重复编译（支持 `--force` 强制重编）。
 * 运行在构建 Node 进程；Windows 编译期间创建的临时目标文件目录在 `finally` 中自动清理。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import headers from 'node-api-headers'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const OUTPUT_ADDON = join(REPO_ROOT, 'lib', 'main', 'computer-use.node')
const CACHE_PATH = join(REPO_ROOT, '.build', 'native-computer-use-cache.json')

const MAC_FRAMEWORKS = [
  'AppKit',
  'CoreGraphics',
  'ApplicationServices',
  'ImageIO',
  'UniformTypeIdentifiers',
]
const WINDOWS_LINK_LIBS = [
  'user32.lib',
  'gdi32.lib',
  'dwmapi.lib',
  'advapi32.lib',
  'ole32.lib',
  'windowscodecs.lib',
]

function computeBuildFingerprint() {
  const hash = createHash('sha256')
  hash.update(`${process.platform}:${process.arch}\0`)
  hash.update(readFileSync(join(headers.include_dir, 'node_api.h')))
  const sourceFile = process.platform === 'darwin' ? 'computer-use-mac.m' : 'computer-use-win.cc'
  const sourcePath = join(REPO_ROOT, 'native', sourceFile)
  if (existsSync(sourcePath)) {
    hash.update(readFileSync(sourcePath))
  }
  return hash.digest('hex')
}

function isUpToDate(fingerprint) {
  if (process.argv.includes('--force')) return false
  if (!existsSync(OUTPUT_ADDON) || !existsSync(CACHE_PATH)) return false
  try {
    const cached = JSON.parse(readFileSync(CACHE_PATH, 'utf8'))
    return cached.fingerprint === fingerprint
  } catch {
    return false
  }
}

function listVersionsDesc(directory) {
  return readdirSync(directory).toSorted((left, right) =>
    right.localeCompare(left, 'en', { numeric: true }),
  )
}

function resolveMacHeaderDir() {
  const electronPkg = JSON.parse(
    readFileSync(join(REPO_ROOT, 'node_modules/electron/package.json'), 'utf8'),
  )
  const electronInclude = join(homedir(), '.electron-gyp', electronPkg.version, 'include', 'node')
  const includeDir = existsSync(join(electronInclude, 'node_api.h'))
    ? electronInclude
    : headers.include_dir
  if (!existsSync(join(includeDir, 'node_api.h'))) {
    throw new Error('缺少 Node-API 头文件，请先完成 pnpm install 的原生依赖准备。')
  }
  return includeDir
}

function compileMacAddon() {
  const includeDir = resolveMacHeaderDir()
  const clangArch = process.arch === 'x64' ? 'x86_64' : process.arch
  const frameworkArgs = MAC_FRAMEWORKS.flatMap(name => ['-framework', name])
  mkdirSync(join(REPO_ROOT, 'lib', 'main'), { recursive: true })
  execFileSync(
    '/usr/bin/xcrun',
    [
      'clang',
      '-bundle',
      '-fobjc-arc',
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-DNAPI_VERSION=8',
      '-arch',
      clangArch,
      '-mmacosx-version-min=12.0',
      '-undefined',
      'dynamic_lookup',
      ...frameworkArgs,
      '-weak_framework',
      'ScreenCaptureKit',
      '-I',
      includeDir,
      join(REPO_ROOT, 'native', 'computer-use-mac.m'),
      '-o',
      OUTPUT_ADDON,
    ],
    { stdio: 'inherit' },
  )
}

function locateWindowsToolchain() {
  const programsX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
  const vswherePath = join(programsX86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  if (!existsSync(vswherePath)) {
    throw new Error(
      '编译 Windows Computer Use 模块需要 Visual Studio C++ Build Tools 与 Windows SDK',
    )
  }
  const installPath = execFileSync(
    vswherePath,
    [
      '-latest',
      '-products',
      '*',
      '-requires',
      'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      '-property',
      'installationPath',
    ],
    { encoding: 'utf8', windowsHide: true },
  ).trim()
  if (!installPath) {
    throw new Error('未找到已安装的 MSVC x64 编译工具')
  }
  const msvcRoot = join(installPath, 'VC', 'Tools', 'MSVC')
  const msvcVersion = listVersionsDesc(msvcRoot)[0]
  if (!msvcVersion) {
    throw new Error('MSVC 编译工具目录为空')
  }
  const sdkRoot = join(programsX86, 'Windows Kits', '10')
  const sdkVersion = listVersionsDesc(join(sdkRoot, 'Include')).find(
    version =>
      existsSync(join(sdkRoot, 'Include', version, 'um', 'windows.h')) &&
      existsSync(join(sdkRoot, 'Lib', version, 'um', 'x64', 'user32.lib')),
  )
  if (!sdkVersion) {
    throw new Error('Windows SDK 缺少 x64 头文件或系统库')
  }
  return { msvcDir: join(msvcRoot, msvcVersion), sdkRoot, sdkVersion }
}

function compileWindowsAddon() {
  if (process.arch !== 'x64') {
    throw new Error('Windows Computer Use 原生模块仅支持 x64')
  }
  const { msvcDir, sdkRoot, sdkVersion } = locateWindowsToolchain()
  const tempDir = mkdtempSync(join(tmpdir(), 'mydsh-computer-use-build-'))
  mkdirSync(join(REPO_ROOT, 'lib', 'main'), { recursive: true })
  const sdkIncludes = ['ucrt', 'shared', 'um'].map(
    subdir => `/I${join(sdkRoot, 'Include', sdkVersion, subdir)}`,
  )
  try {
    execFileSync(
      join(msvcDir, 'bin', 'Hostx64', 'x64', 'cl.exe'),
      [
        '/nologo',
        '/LD',
        '/O2',
        '/std:c++20',
        '/EHsc',
        '/MT',
        '/utf-8',
        '/W4',
        '/WX',
        '/DNAPI_VERSION=8',
        `/I${join(msvcDir, 'include')}`,
        `/I${headers.include_dir}`,
        ...sdkIncludes,
        join(REPO_ROOT, 'native', 'computer-use-win.cc'),
        `/Fo${join(tempDir, 'computer-use.obj')}`,
        `/Fe${OUTPUT_ADDON}`,
        '/link',
        `/IMPLIB:${join(tempDir, 'computer-use.lib')}`,
        `/LIBPATH:${join(msvcDir, 'lib', 'x64')}`,
        `/LIBPATH:${join(sdkRoot, 'Lib', sdkVersion, 'um', 'x64')}`,
        `/LIBPATH:${join(sdkRoot, 'Lib', sdkVersion, 'ucrt', 'x64')}`,
        ...WINDOWS_LINK_LIBS,
      ],
      { stdio: 'inherit', windowsHide: true },
    )
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

function main() {
  const fingerprint = computeBuildFingerprint()
  if (isUpToDate(fingerprint)) return
  if (process.platform === 'darwin') {
    compileMacAddon()
  } else if (process.platform === 'win32') {
    compileWindowsAddon()
  } else {
    return
  }
  mkdirSync(join(REPO_ROOT, '.build'), { recursive: true })
  writeFileSync(CACHE_PATH, `${JSON.stringify({ fingerprint }, null, 2)}\n`)
}

main()
