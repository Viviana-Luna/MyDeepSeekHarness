/**
 * 应用图标资产校验脚本：核验 `assets/app-icon-source.png`、`assets/app-icon.png` 的 PNG 签名、
 * 方形分辨率、Alpha 通道与 sRGB Gamma 设定，并校验 `assets/app-icon.icns` 的容器长度及全部必需 PNG 分块。
 * 运行在构建/CI 校验 Node 进程，不持有长期资源；任一资产不合规时抛出错误。
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const PNG_MAGIC_HEX = '89504e470d0a1a0a'
const SRGB_GAMMA_INT = 45455
const REQUIRED_ICNS_CHUNKS = new Map([
  ['icp4', 16],
  ['ic11', 32],
  ['ic12', 64],
  ['ic07', 128],
  ['ic08', 256],
  ['ic09', 512],
  ['ic10', 1024],
])

function assertSrgbGammaChunks(buffer, relativePath) {
  // 图标必须符合 sRGB；若 PNG 写入 2.2 显示 Gamma，Electron 解码后会导致色彩发白。
  let offset = 8
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const chunkType = buffer.toString('ascii', offset + 4, offset + 8)
    if (offset + 12 + length > buffer.length) {
      throw new Error(`${relativePath} 的 PNG 数据块长度无效。`)
    }
    if (
      chunkType === 'gAMA' &&
      (length !== 4 || buffer.readUInt32BE(offset + 8) !== SRGB_GAMMA_INT)
    ) {
      throw new Error(`${relativePath} 的 Gamma 必须符合 sRGB（45455），否则启动后图标可能泛白。`)
    }
    offset += length + 12
  }
}

function readValidatedPng(relativePath, expectedSize) {
  const buffer = readFileSync(join(REPO_ROOT, relativePath))
  if (buffer.length < 26 || buffer.subarray(0, 8).toString('hex') !== PNG_MAGIC_HEX) {
    throw new Error(`${relativePath} 不是有效 PNG。`)
  }
  assertSrgbGammaChunks(buffer, relativePath)
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  const colorType = buffer.readUInt8(25)
  if (width !== height) {
    throw new Error(`${relativePath} 必须是方形图像。`)
  }
  if (expectedSize !== undefined && width !== expectedSize) {
    throw new Error(`${relativePath} 必须是 ${String(expectedSize)}×${String(expectedSize)}。`)
  }
  if (colorType !== 4 && colorType !== 6) {
    throw new Error(`${relativePath} 必须保留 Alpha 通道。`)
  }
  return { width, height, colorType }
}

function verifyIcnsContainer(relativePath) {
  const icns = readFileSync(join(REPO_ROOT, relativePath))
  if (icns.length < 8 || icns.subarray(0, 4).toString('ascii') !== 'icns') {
    throw new Error(`${relativePath} 缺少 ICNS 文件头。`)
  }
  if (icns.readUInt32BE(4) !== icns.length) {
    throw new Error(`${relativePath} 声明的长度与文件不一致。`)
  }

  const seenTypes = new Set()
  let offset = 8
  while (offset < icns.length) {
    if (offset + 8 > icns.length) {
      throw new Error(`${relativePath} 存在截断的数据块头。`)
    }
    const type = icns.subarray(offset, offset + 4).toString('ascii')
    const length = icns.readUInt32BE(offset + 4)
    if (length < 8 || offset + length > icns.length) {
      throw new Error(`${relativePath} 的 ${type} 数据块长度无效。`)
    }
    const expectedSize = REQUIRED_ICNS_CHUNKS.get(type)
    if (expectedSize !== undefined) {
      const payload = icns.subarray(offset + 8, offset + length)
      if (payload.length < 24 || payload.subarray(0, 8).toString('hex') !== PNG_MAGIC_HEX) {
        throw new Error(`${relativePath} 的 ${type} 数据块不是 PNG。`)
      }
      const width = payload.readUInt32BE(16)
      const height = payload.readUInt32BE(20)
      if (width !== expectedSize || height !== expectedSize) {
        throw new Error(`${relativePath} 的 ${type} 数据块尺寸错误。`)
      }
      seenTypes.add(type)
    }
    offset += length
  }

  for (const type of REQUIRED_ICNS_CHUNKS.keys()) {
    if (!seenTypes.has(type)) {
      throw new Error(`${relativePath} 缺少 ${type} 数据块。`)
    }
  }
}

function main() {
  const sourcePng = readValidatedPng('assets/app-icon-source.png')
  if (sourcePng.width < 1024) {
    throw new Error('应用图标源图边长不能小于 1024px。')
  }
  readValidatedPng('assets/app-icon.png', 1024)
  verifyIcnsContainer('assets/app-icon.icns')
  console.log('verify-assets: 应用图标源图、1024px 主图与 ICNS 内容有效。')
}

main()
