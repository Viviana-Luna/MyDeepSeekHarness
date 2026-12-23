/**
 * 背景源图解码器单元测试：覆盖 PNG / JPEG 单次读盘快路径、WebP 容器头尺寸预检（VP8 / VP8L / VP8X）、
 * WebP 转码通道，以及空文件、超限、格式不符、伪造超大分辨率和解码失败等异常路径。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { createFromPathMock, createFromBufferMock } = vi.hoisted(() => ({
  createFromPathMock: vi.fn(),
  createFromBufferMock: vi.fn(),
}))

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  nativeImage: {
    createFromPath: createFromPathMock,
    createFromBuffer: createFromBufferMock,
  },
}))

import {
  decodeBackgroundImageFile,
  MAX_BACKGROUND_EDGE,
} from '../src/main/settings/background-image-decoder.ts'
import { DesktopSettingsValidationError } from '../src/main/settings/desktop-settings.ts'

const temporaryDirectories: string[] = []

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mydsh-bg-decoder-test-'))
  temporaryDirectories.push(dir)
  return dir
}

function fakeNativeImage(size: { width: number; height: number } | null) {
  return {
    isEmpty: () => size === null,
    getSize: () => size ?? { width: 0, height: 0 },
  }
}

function makeVp8lWebp(width: number, height: number): Buffer {
  const buf = Buffer.alloc(25)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(17, 4)
  buf.write('WEBPVP8L', 8, 'ascii')
  buf.writeUInt32LE(5, 16)
  buf[20] = 0x2f
  const bits = (((height - 1) & 0x3fff) << 14) | ((width - 1) & 0x3fff)
  buf.writeUInt32LE(bits >>> 0, 21)
  return buf
}

function makeVp8xWebp(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(22, 4)
  buf.write('WEBPVP8X', 8, 'ascii')
  buf.writeUInt32LE(10, 16)
  const w = width - 1
  const h = height - 1
  buf[24] = w & 0xff
  buf[25] = (w >>> 8) & 0xff
  buf[26] = (w >>> 16) & 0xff
  buf[27] = h & 0xff
  buf[28] = (h >>> 8) & 0xff
  buf[29] = (h >>> 16) & 0xff
  return buf
}

function makeVp8Webp(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(22, 4)
  buf.write('WEBPVP8 ', 8, 'ascii')
  buf.writeUInt32LE(10, 16)
  buf[20] = 0x10
  buf[23] = 0x9d
  buf[24] = 0x01
  buf[25] = 0x2a
  buf.writeUInt16LE(width & 0x3fff, 26)
  buf.writeUInt16LE(height & 0x3fff, 28)
  return buf
}

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])

afterEach(() => {
  vi.clearAllMocks()
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('背景源图解码器', () => {
  it('PNG 与 JPEG 直接按已校验字节解码，避免二次读盘与扩展名歧义', async () => {
    const dir = createTempDir()
    const pngPath = join(dir, 'wallpaper@2x.png')
    const renamedPngPath = join(dir, 'misnamed.jpg')
    writeFileSync(pngPath, PNG_HEADER)
    writeFileSync(renamedPngPath, PNG_HEADER)

    const validImage = fakeNativeImage({ width: 1_920, height: 1_080 })
    createFromBufferMock.mockReturnValueOnce(validImage)
    expect(await decodeBackgroundImageFile(pngPath)).toBe(validImage)
    expect(createFromPathMock).not.toHaveBeenCalled()
    expect(createFromBufferMock).toHaveBeenCalledWith(PNG_HEADER)

    createFromBufferMock.mockReturnValueOnce(validImage)
    expect(await decodeBackgroundImageFile(renamedPngPath)).toBe(validImage)
    expect(createFromBufferMock).toHaveBeenCalledWith(PNG_HEADER)
  })

  it('合法 WebP（VP8L / VP8X / VP8 ）通过头尺寸预检后转码为 PNG 字节', async () => {
    const dir = createTempDir()
    const samples = [
      { name: 'lossless.webp', bytes: makeVp8lWebp(2_560, 1_600) },
      { name: 'extended.webp', bytes: makeVp8xWebp(3_840, 2_160) },
      { name: 'lossy.webp', bytes: makeVp8Webp(1_920, 1_080) },
    ]
    const decodedImage = fakeNativeImage({ width: 2_560, height: 1_600 })

    for (const sample of samples) {
      const filePath = join(dir, sample.name)
      writeFileSync(filePath, sample.bytes)
      const decodeWebp = vi.fn(async () => PNG_HEADER)
      createFromBufferMock.mockReturnValueOnce(decodedImage)

      const image = await decodeBackgroundImageFile(filePath, { decodeWebp })
      expect(image).toBe(decodedImage)
      expect(decodeWebp).toHaveBeenCalledWith(sample.bytes)
    }
    expect(createFromPathMock).not.toHaveBeenCalled()
  })

  it('在启动位图解码前拦截超大分辨率 WebP 与截断 WebP 头，防止解压炸弹', async () => {
    const dir = createTempDir()
    const bombs = [
      { name: 'bomb-vp8x.webp', bytes: makeVp8xWebp(16_383, 16_383) },
      { name: 'bomb-vp8l.webp', bytes: makeVp8lWebp(MAX_BACKGROUND_EDGE + 1, 100) },
      { name: 'bomb-vp8.webp', bytes: makeVp8Webp(100, MAX_BACKGROUND_EDGE + 1) },
    ]
    for (const bomb of bombs) {
      const filePath = join(dir, bomb.name)
      writeFileSync(filePath, bomb.bytes)
      const decodeWebp = vi.fn(async () => PNG_HEADER)
      await expect(decodeBackgroundImageFile(filePath, { decodeWebp })).rejects.toThrow(
        '1 到 8192 像素之间',
      )
      expect(decodeWebp).not.toHaveBeenCalled()
    }

    const truncatedPath = join(dir, 'truncated.webp')
    writeFileSync(truncatedPath, Buffer.from('RIFF\x12\x00\x00\x00WEBPVP8L', 'ascii'))
    const decodeWebp = vi.fn(async () => PNG_HEADER)
    await expect(decodeBackgroundImageFile(truncatedPath, { decodeWebp })).rejects.toThrow(
      '无法解码所选背景图片',
    )
    expect(decodeWebp).not.toHaveBeenCalled()
  })

  it('拒绝缺失文件、空文件、伪造非图片、超边长与解码失败输入', async () => {
    const dir = createTempDir()
    await expect(decodeBackgroundImageFile(join(dir, 'missing.png'))).rejects.toThrow(
      '无法读取所选背景图片',
    )

    const emptyPath = join(dir, 'empty.png')
    writeFileSync(emptyPath, Buffer.alloc(0))
    await expect(decodeBackgroundImageFile(emptyPath)).rejects.toThrow('32 MB 以内的非空图片')

    const textPath = join(dir, 'fake.png')
    writeFileSync(textPath, 'not an image')
    await expect(decodeBackgroundImageFile(textPath)).rejects.toThrow(
      '背景图片仅支持 PNG、JPG 或 WebP 格式',
    )

    const hugePath = join(dir, 'huge.jpg')
    writeFileSync(hugePath, JPEG_HEADER)
    createFromBufferMock.mockReturnValueOnce(
      fakeNativeImage({ width: MAX_BACKGROUND_EDGE + 1, height: 1_000 }),
    )
    await expect(decodeBackgroundImageFile(hugePath)).rejects.toThrow('1 到 8192 像素之间')

    const brokenWebp = join(dir, 'broken.webp')
    writeFileSync(brokenWebp, makeVp8lWebp(1_280, 720))
    await expect(
      decodeBackgroundImageFile(brokenWebp, {
        decodeWebp: async () => {
          throw new DesktopSettingsValidationError('无法解码所选背景图片')
        },
      }),
    ).rejects.toThrow('无法解码所选背景图片')
  })
})
