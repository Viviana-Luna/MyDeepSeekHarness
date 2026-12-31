/**
 * 应用图标构建脚本：在 macOS 构建环境中基于 `assets/app-icon-source.png` 生成
 * 1024px 主图（`assets/app-icon.png`）与多尺寸 ICNS 容器（`assets/app-icon.icns`）。
 * 运行在构建 Node 进程；拥有系统临时目录中的中间缩放 PNG，并在退出前通过 `finally` 统一删除。
 *
 * 注：当前 macOS 版本的 `iconutil` 无法稳定重封装自身解出的 iconset，因此使用系统
 * `/usr/bin/sips` 输出各尺寸 PNG，再按公开 ICNS 二进制块格式直接拼接。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const ASSET_DIR = join(REPO_ROOT, 'assets')
const SIPS_PATH = '/usr/bin/sips'
const ICNS_MAGIC = 'icns'
const HEADER_BYTES = 8
const MASTER_CANVAS_SIZE = 1024
// 源图自带 48px 透明留白；先缩放到 910px 使可见主体约占 824px，再居中补齐至 1024px 标准画布。
const SCALED_ARTWORK_SIZE = 910
const RENDER_SIZES = [16, 32, 64, 128, 256, 512, 1024]
const ICNS_CHUNK_LAYOUT = [
  { type: 'icp4', size: 16 },
  { type: 'icp5', size: 32 },
  { type: 'ic11', size: 32 },
  { type: 'icp6', size: 64 },
  { type: 'ic12', size: 64 },
  { type: 'ic07', size: 128 },
  { type: 'ic08', size: 256 },
  { type: 'ic13', size: 256 },
  { type: 'ic09', size: 512 },
  { type: 'ic14', size: 512 },
  { type: 'ic10', size: 1024 },
]

function invokeSips(args) {
  const result = spawnSync(SIPS_PATH, args, { encoding: 'utf8' })
  if (result.error !== undefined) {
    throw new Error(`应用图标导出失败：${result.error.message}`)
  }
  if (result.status === 0) return
  const detail = result.stderr.trim() || result.stdout.trim() || `退出码 ${String(result.status)}`
  throw new Error(`应用图标导出失败：${detail}`)
}

function encodeChunk(fourCharCode, payload) {
  const header = Buffer.alloc(HEADER_BYTES)
  header.write(fourCharCode, 0, 4, 'ascii')
  header.writeUInt32BE(HEADER_BYTES + payload.length, 4)
  return Buffer.concat([header, payload])
}

function renderIconVariants({ sourcePath, masterPath, tempDir }) {
  const scaledPath = join(tempDir, 'app-icon-scaled.png')
  invokeSips([
    '-z',
    String(SCALED_ARTWORK_SIZE),
    String(SCALED_ARTWORK_SIZE),
    sourcePath,
    '--out',
    scaledPath,
  ])
  invokeSips([
    '-p',
    String(MASTER_CANVAS_SIZE),
    String(MASTER_CANVAS_SIZE),
    scaledPath,
    '--out',
    masterPath,
  ])

  const pngBySize = new Map()
  for (const size of RENDER_SIZES) {
    if (size === MASTER_CANVAS_SIZE) {
      pngBySize.set(size, readFileSync(masterPath))
      continue
    }
    const targetPath = join(tempDir, `app-icon-${String(size)}.png`)
    invokeSips(['-z', String(size), String(size), masterPath, '--out', targetPath])
    pngBySize.set(size, readFileSync(targetPath))
  }
  return pngBySize
}

function assembleIcnsBuffer(pngBySize) {
  const chunks = ICNS_CHUNK_LAYOUT.map(({ type, size }) => {
    const png = pngBySize.get(size)
    if (png === undefined) {
      throw new Error(`缺少 ${String(size)}px 应用图标。`)
    }
    return encodeChunk(type, png)
  })
  return encodeChunk(ICNS_MAGIC, Buffer.concat(chunks))
}

function buildAppIcons() {
  if (process.platform !== 'darwin') {
    throw new Error('应用图标导出只支持 macOS，因为它依赖系统 sips。')
  }
  mkdirSync(ASSET_DIR, { recursive: true })
  const tempDir = mkdtempSync(join(tmpdir(), 'mydsh-app-icon-'))
  try {
    const sourcePath = join(ASSET_DIR, 'app-icon-source.png')
    const masterPath = join(ASSET_DIR, 'app-icon.png')
    const icnsPath = join(ASSET_DIR, 'app-icon.icns')
    const pngBySize = renderIconVariants({ sourcePath, masterPath, tempDir })
    writeFileSync(icnsPath, assembleIcnsBuffer(pngBySize), { mode: 0o644 })
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
  console.log('build-app-icon: 已生成 assets/app-icon.png 与 assets/app-icon.icns。')
}

buildAppIcons()
