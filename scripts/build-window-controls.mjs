/**
 * 窗口原生外壳模块构建入口：在 Windows 端委派构建窗口背景裁剪与缩放模块，
 * 在 macOS 端使用 Electron 原生头文件与 `xcrun clang` 编译 `native/window-controls.m`
 * 为 `lib/main/window-controls.node`。运行在构建 Node 进程，不持有常驻资源。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function resolveElectronIncludeDir() {
  const electronPkg = JSON.parse(
    readFileSync(join(REPO_ROOT, 'node_modules/electron/package.json'), 'utf8'),
  )
  const includeDir = join(homedir(), '.electron-gyp', electronPkg.version, 'include', 'node')
  if (!existsSync(join(includeDir, 'node_api.h'))) {
    throw new Error('缺少 Electron 原生模块头文件，请先完成 pnpm install 的原生依赖重建。')
  }
  return includeDir
}

function compileMacWindowControls() {
  const includeDir = resolveElectronIncludeDir()
  const outputPath = join(REPO_ROOT, 'lib', 'main', 'window-controls.node')
  const clangArch = process.arch === 'x64' ? 'x86_64' : process.arch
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
      '-arch',
      clangArch,
      '-mmacosx-version-min=12.0',
      '-undefined',
      'dynamic_lookup',
      '-framework',
      'AppKit',
      '-framework',
      'QuartzCore',
      '-I',
      includeDir,
      join(REPO_ROOT, 'native', 'window-controls.m'),
      '-o',
      outputPath,
    ],
    { stdio: 'inherit' },
  )
}

async function main() {
  if (process.platform === 'win32') {
    await import('./build-window-background.mjs')
    return
  }
  if (process.platform === 'darwin') {
    compileMacWindowControls()
  }
}

await main()
