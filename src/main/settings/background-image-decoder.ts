/**
 * 桌面背景源图解码器：在 Electron 主进程校验并解码用户选择的背景图片文件。
 * 常规 PNG / JPEG 走 `nativeImage` 零开销快路径；对于 Electron `nativeImage` 原生不支持的 WebP，
 * 按需创建一次性离屏沙箱 `BrowserWindow` 借助 Chromium 内置解码器转码为 PNG 字节，
 * 并在 `finally` 中立即销毁临时窗口，避免任何窗口或句柄泄漏。
 */

import { readFileSync, statSync } from 'node:fs'
import { BrowserWindow, nativeImage, type NativeImage } from 'electron'
import { detectDesktopImageMediaType } from '../../shared/image-attachments.ts'
import { DesktopSettingsValidationError } from './desktop-settings.ts'

/** 背景图片源文件的最大允许体积（32 MB）。 */
export const MAX_BACKGROUND_SOURCE_BYTES = 32 * 1024 * 1024

/** 背景图片允许的最大单边像素数（8192 px）。 */
export const MAX_BACKGROUND_EDGE = 8_192

const WEBP_DECODE_TIMEOUT_MS = 15_000
const WEBP_HEADER_MIN_BYTES = 20
const WEBP_DECODER_PAGE_URL =
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(
    '<!doctype html><html><head><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src blob: data:;">' +
      '</head><body></body></html>',
  )

type WebpDecodeResult =
  | { readonly ok: true; readonly base64: string }
  | { readonly ok: false; readonly reason: 'decode-failed' | 'edge-out-of-range' }

function parseWebpHeaderDimensions(
  bytes: Buffer,
): { readonly width: number; readonly height: number } | null {
  if (bytes.byteLength < WEBP_HEADER_MIN_BYTES) return null
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') {
    return null
  }
  const chunk = bytes.toString('ascii', 12, 16)
  if (chunk === 'VP8X') {
    if (bytes.byteLength < 30 || bytes.readUInt32LE(16) < 10) return null
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
    return { width, height }
  }
  if (chunk === 'VP8L') {
    if (bytes.byteLength < 25 || bytes[20] !== 0x2f) return null
    const bits = bytes.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8 ') {
    if (
      bytes.byteLength < 30 ||
      (bytes[20]! & 1) !== 0 ||
      bytes[23] !== 0x9d ||
      bytes[24] !== 0x01 ||
      bytes[25] !== 0x2a
    ) {
      return null
    }
    return {
      width: bytes.readUInt16LE(26) & 0x3fff,
      height: bytes.readUInt16LE(28) & 0x3fff,
    }
  }
  return null
}

function assertWebpHeaderDimensions(bytes: Buffer): void {
  const dimensions = parseWebpHeaderDimensions(bytes)
  if (dimensions === null) throw new DesktopSettingsValidationError('无法解码所选背景图片')
  if (
    dimensions.width <= 0 ||
    dimensions.height <= 0 ||
    dimensions.width > MAX_BACKGROUND_EDGE ||
    dimensions.height > MAX_BACKGROUND_EDGE
  ) {
    throw new DesktopSettingsValidationError('背景图片边长必须在 1 到 8192 像素之间')
  }
}

function buildWebpDecodeScript(base64: string, maxEdge: number): string {
  return `(async (encoded, limit) => {
    const binary = atob(encoded)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    const blob = new Blob([bytes], { type: 'image/webp' })
    let bitmap
    try {
      bitmap = await createImageBitmap(blob)
    } catch {
      return { ok: false, reason: 'decode-failed' }
    }
    try {
      if (bitmap.width <= 0 || bitmap.height <= 0 || bitmap.width > limit || bitmap.height > limit) {
        return { ok: false, reason: 'edge-out-of-range' }
      }
      const canvas = document.createElement('canvas')
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      const ctx = canvas.getContext('2d')
      if (ctx === null) return { ok: false, reason: 'decode-failed' }
      ctx.drawImage(bitmap, 0, 0)
      const dataUrl = canvas.toDataURL('image/png')
      const prefix = 'data:image/png;base64,'
      if (!dataUrl.startsWith(prefix)) return { ok: false, reason: 'decode-failed' }
      return { ok: true, base64: dataUrl.slice(prefix.length) }
    } finally {
      bitmap.close()
    }
  })(${JSON.stringify(base64)}, ${String(maxEdge)})`
}

async function withDecodeTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new DesktopSettingsValidationError('解码背景图片超时，请尝试更换较小图片'))
        }, WEBP_DECODE_TIMEOUT_MS)
        timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 借助一次性离屏沙箱窗口将 WebP 字节转码为 PNG 字节，跨 macOS 与 Windows 保持一致解码能力。
 * 在创建 `<canvas>` 前先校验源图尺寸边界，防止异常大图耗尽内存；结束或失败时必销毁窗口。
 * @throws WebP 损坏、超限或解码超时时抛出 `DesktopSettingsValidationError`。
 */
export async function decodeWebpBytesToPng(bytes: Buffer): Promise<Buffer> {
  // 在创建离屏窗口与位图解码前先解析 WebP 容器头尺寸，拦截高压缩超大分辨率炸弹。
  assertWebpHeaderDimensions(bytes)
  const decoderWindow = new BrowserWindow({
    show: false,
    width: 1,
    height: 1,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  })
  decoderWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  try {
    const result = await withDecodeTimeout(
      (async () => {
        await decoderWindow.loadURL(WEBP_DECODER_PAGE_URL)
        return (await decoderWindow.webContents.executeJavaScript(
          buildWebpDecodeScript(bytes.toString('base64'), MAX_BACKGROUND_EDGE),
        )) as WebpDecodeResult
      })(),
    )
    if (!result.ok) {
      throw new DesktopSettingsValidationError(
        result.reason === 'edge-out-of-range'
          ? '背景图片边长必须在 1 到 8192 像素之间'
          : '无法解码所选背景图片',
      )
    }
    const png = Buffer.from(result.base64, 'base64')
    if (png.byteLength === 0) throw new DesktopSettingsValidationError('无法解码所选背景图片')
    return png
  } catch (error) {
    if (error instanceof DesktopSettingsValidationError) throw error
    // 底层窗口异常可能包含内部路径或环境细节，统一收敛为安全中文提示。
    throw new DesktopSettingsValidationError('无法解码所选背景图片')
  } finally {
    if (!decoderWindow.isDestroyed()) decoderWindow.destroy()
  }
}

function readVerifiedSourceBytes(path: string): Buffer {
  let stats
  try {
    stats = statSync(path)
  } catch {
    throw new DesktopSettingsValidationError('无法读取所选背景图片')
  }
  if (!stats.isFile() || stats.size === 0 || stats.size > MAX_BACKGROUND_SOURCE_BYTES) {
    throw new DesktopSettingsValidationError('背景源文件必须是 32 MB 以内的非空图片')
  }
  let bytes: Buffer
  try {
    bytes = readFileSync(path)
  } catch {
    throw new DesktopSettingsValidationError('无法读取所选背景图片')
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_BACKGROUND_SOURCE_BYTES) {
    throw new DesktopSettingsValidationError('背景源文件必须是 32 MB 以内的非空图片')
  }
  return bytes
}

function assertValidImageDimensions(image: NativeImage): NativeImage {
  if (image.isEmpty()) throw new DesktopSettingsValidationError('无法解码所选背景图片')
  const { width, height } = image.getSize()
  if (width <= 0 || height <= 0 || width > MAX_BACKGROUND_EDGE || height > MAX_BACKGROUND_EDGE) {
    throw new DesktopSettingsValidationError('背景图片边长必须在 1 到 8192 像素之间')
  }
  return image
}

/**
 * 校验并解码用户选定的桌面背景图片文件，统一支持 PNG、JPEG 与 WebP。
 * @throws 文件不可读、超出 32 MB、格式不受支持、无法解码或单边超过 8192 像素时抛出校验错误。
 */
export async function decodeBackgroundImageFile(
  path: string,
  options: { readonly decodeWebp?: (bytes: Buffer) => Promise<Buffer> } = {},
): Promise<NativeImage> {
  const bytes = readVerifiedSourceBytes(path)
  const mediaType = detectDesktopImageMediaType(bytes)
  if (mediaType !== 'image/png' && mediaType !== 'image/jpeg' && mediaType !== 'image/webp') {
    throw new DesktopSettingsValidationError('背景图片仅支持 PNG、JPG 或 WebP 格式')
  }
  if (mediaType === 'image/webp') {
    assertWebpHeaderDimensions(bytes)
    const decodeWebp = options.decodeWebp ?? decodeWebpBytesToPng
    const pngBytes = await decodeWebp(bytes)
    return assertValidImageDimensions(nativeImage.createFromBuffer(pngBytes))
  }
  // 直接从已校验字节解码，避免二次读盘、TOCTOU 窗口与 @2x 文件名缩放系数歧义。
  return assertValidImageDimensions(nativeImage.createFromBuffer(bytes))
}
