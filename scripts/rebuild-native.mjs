/**
 * 依赖安装后的原生模块准备脚本（`postinstall`）：针对 `node-pty` 区分平台处理。
 * 在非 Windows 平台调用 `electron-rebuild` 按当前 Electron ABI 重建；
 * 在 Windows 平台校验 pnpm 虚拟存储中每份副本都已附带当前架构的 Node-API 预编译包，
 * 验证通过后跳过重建以避免要求 MSVC 与 Spectre 缓解库，缺失时立即失败。
 * 运行在安装阶段 Node 进程，不持有长期资源。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const TARGET_MODULE = 'node-pty'

function findPnpmModuleCopies(moduleName) {
  const pnpmStore = join(REPO_ROOT, 'node_modules', '.pnpm')
  if (!existsSync(pnpmStore)) return []
  return readdirSync(pnpmStore)
    .filter(entry => entry === moduleName || entry.startsWith(`${moduleName}@`))
    .map(entry => join(pnpmStore, entry, 'node_modules', moduleName))
    .filter(moduleDir => existsSync(join(moduleDir, 'package.json')))
}

function hasPlatformPrebuild(moduleDir) {
  const prebuildDir = join(moduleDir, 'prebuilds', `${process.platform}-${process.arch}`)
  if (!existsSync(prebuildDir)) return false
  return readdirSync(prebuildDir).some(name => name.endsWith('.node'))
}

function verifyWindowsPrebuilds() {
  const copies = findPnpmModuleCopies(TARGET_MODULE)
  const missing = copies.filter(directory => !hasPlatformPrebuild(directory))
  if (copies.length === 0 || missing.length > 0) {
    const detail = missing.length > 0 ? missing.join('、') : '未找到已安装副本'
    throw new Error(
      `缺少 ${TARGET_MODULE} 的 ${process.platform}-${process.arch} 预编译包，不能跳过重建：${detail}`,
    )
  }
  console.log(
    `跳过 ${TARGET_MODULE} 的 Electron ABI 重建：${String(copies.length)} 份副本均带有 ${process.platform}-${process.arch} 的 Node-API 预编译包。`,
  )
}

function main() {
  if (process.platform === 'win32') {
    verifyWindowsPrebuilds()
    return
  }
  execFileSync('electron-rebuild', ['-f', '-w', TARGET_MODULE], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  })
}

main()
