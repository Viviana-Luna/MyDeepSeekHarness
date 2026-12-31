/**
 * 主进程截图缩放与编码模块：运行在 Electron 主进程，使用原生 `nativeImage` 约束截图长边与字节体积。
 * 供浏览器 CDP 截图与桌面 Computer Use 截帧共用，避免超大原始高分屏图像占满 IPC 通道与模型上下文；不持有持久资源。
 */
import { nativeImage } from 'electron'
import type { ImageScaler, ScaledImageOutput } from './cdp-transport.ts'

const DEFAULT_LONG_EDGE = 1280
const MIN_LONG_EDGE = 320
const MAX_LONG_EDGE = 2048
const PNG_BYTE_BUDGET = 1_200_000
const JPEG_BYTE_BUDGET = 1_500_000
const JPEG_QUALITY_STANDARD = 82
const JPEG_QUALITY_COMPACT = 64
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

function hasPngHeader(data: Buffer): boolean {
  if (data.byteLength < 8) return false
  return PNG_MAGIC.every((byte, idx) => data[idx] === byte)
}

function normalizeLongEdgeCap(maxLongEdge: number): number {
  const safe = Number.isFinite(maxLongEdge) ? maxLongEdge : DEFAULT_LONG_EDGE
  return Math.max(MIN_LONG_EDGE, Math.min(MAX_LONG_EDGE, Math.round(safe)))
}

function fitToLongEdge(image: Electron.NativeImage, cap: number): Electron.NativeImage {
  const { width, height } = image.getSize()
  const longest = Math.max(width, height)
  if (longest <= cap || width <= 0 || height <= 0) return image
  const factor = cap / longest
  return image.resize({
    width: Math.max(1, Math.round(width * factor)),
    height: Math.max(1, Math.round(height * factor)),
    quality: 'good',
  })
}

function encodeWithinBudget(image: Electron.NativeImage): ScaledImageOutput {
  const { width, height } = image.getSize()
  const pngBuffer = image.toPNG()
  if (pngBuffer.byteLength <= PNG_BYTE_BUDGET) {
    return { buffer: pngBuffer, mediaType: 'image/png', width, height }
  }
  const standardJpeg = image.toJPEG(JPEG_QUALITY_STANDARD)
  if (standardJpeg.byteLength <= JPEG_BYTE_BUDGET) {
    return { buffer: standardJpeg, mediaType: 'image/jpeg', width, height }
  }
  return {
    buffer: image.toJPEG(JPEG_QUALITY_COMPACT),
    mediaType: 'image/jpeg',
    width,
    height,
  }
}

/**
 * 直接对内存中的 `NativeImage` 按最大长边等比缩放并自适应编码为 PNG 或 JPEG。
 * 跳过先转大尺寸 PNG 再重新解码的双重编解码开销。
 * @throws 传入空图像时抛出中文错误。
 */
export function scaleNativeImage(
  image: Electron.NativeImage,
  maxLongEdge: number,
): ReturnType<ImageScaler> {
  if (image.isEmpty()) {
    throw new Error('截图为空，目标窗口或显示器可能尚未完成渲染')
  }
  const resized = fitToLongEdge(image, normalizeLongEdgeCap(maxLongEdge))
  return encodeWithinBudget(resized)
}

/**
 * 将原始 PNG/JPEG 截图缓冲约束在指定最大长边与 1.5 MiB 体积预算内。
 * 若输入本身已是未超限且体积合规的 PNG（如原生工作线程已预缩放的结果），直接透传原缓冲以节省主线程 CPU。
 * @throws 图像缓冲无法解码为空图时抛出中文错误。
 */
export const scaleImageWithNativeImage: ImageScaler = (input, maxLongEdge) => {
  const decoded = nativeImage.createFromBuffer(input)
  if (decoded.isEmpty()) {
    throw new Error('截图解码失败，页面可能尚未渲染完成')
  }
  const cap = normalizeLongEdgeCap(maxLongEdge)
  const { width, height } = decoded.getSize()
  // 原生后台线程预缩放且在体积预算内的 PNG 直接复用，避免 Electron 主线程二次编码。
  if (
    Math.max(width, height) <= cap &&
    hasPngHeader(input) &&
    input.byteLength <= PNG_BYTE_BUDGET
  ) {
    return { buffer: input, mediaType: 'image/png', width, height }
  }
  return encodeWithinBudget(fitToLongEdge(decoded, cap))
}
