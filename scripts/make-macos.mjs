/**
 * macOS DMG 发行镜像构建脚本：读取已打包完成的 Apple Silicon（arm64）`MyDSH.app`，
 * 委托 `createMacosDmg` 封装为 UDZO 压缩磁盘镜像输出至 `out/make/`。
 * 运行在 macOS 打包 Node 进程；临时暂存卷目录与半成品镜像由 `createMacosDmg` 统一回收。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PRODUCT_NAME } from '../lib/shared/product.js'
import { createMacosDmg } from './macos-hdiutil.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')

async function buildMacosDmg() {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const arch = process.env.MYDSH_ARCH ?? process.arch
  if (arch !== 'arm64') {
    throw new Error('当前安装包只支持 Apple Silicon arm64。')
  }
  const applicationPath = join(
    REPO_ROOT,
    'out',
    `${PRODUCT_NAME}-darwin-${arch}`,
    `${PRODUCT_NAME}.app`,
  )
  if (!existsSync(applicationPath)) {
    throw new Error('找不到已打包的 MyDSH.app，请先运行 package:mac。')
  }
  const dmgPath = join(REPO_ROOT, 'out', 'make', `mydsh-macOS-${arch}-${manifest.version}.dmg`)
  await createMacosDmg({
    applicationPath,
    dmgPath,
    volumeName: PRODUCT_NAME,
  })
  console.log(`make-macos: ${dmgPath}`)
}

await buildMacosDmg()
