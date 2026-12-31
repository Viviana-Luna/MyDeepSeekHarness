/**
 * 更新包流式下载与 SHA-256 校验单元测试：验证受控重定向、进度上报、校验失败清理、
 * 取消中止清理、缓存复用及旧安装包清理逻辑。
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AvailableProjectUpdate } from '../src/main/updates/github-updates.ts'
import { downloadProjectUpdate, parseSha256Sums } from '../src/main/updates/update-downloader.ts'
import { PRODUCT_UPDATE_REPOSITORY } from '../src/shared/product.ts'

const tempDirectories: string[] = []

function makeTempDirectory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mydsh-update-dl-'))
  tempDirectories.push(dir)
  return dir
}

function sha256Hex(buffer: Uint8Array): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function makeUpdate(payload: Uint8Array, checksumUrl?: string): AvailableProjectUpdate {
  const version = '0.2.0'
  const assetName = `mydsh-Windows-x64-${version}.exe`
  const baseUrl = `https://github.com/${PRODUCT_UPDATE_REPOSITORY}/releases/download/v${version}`
  return {
    version,
    releaseNotes: '修复问题并优化体验。',
    downloadUrl: `${baseUrl}/${assetName}`,
    assetName,
    assetSize: payload.byteLength,
    checksumUrl: checksumUrl ?? `${baseUrl}/SHA256SUMS.txt`,
  }
}

afterEach(() => {
  while (tempDirectories.length > 0) {
    const dir = tempDirectories.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('安装包流式下载与 SHA-256 校验', () => {
  it('正确解析 SHA256SUMS.txt 中的目标安装包摘要', () => {
    const digest = 'a'.repeat(64)
    const content = [
      `${'b'.repeat(64)}  mydsh-macOS-arm64-0.2.0.dmg`,
      `${digest} *mydsh-Windows-x64-0.2.0.exe`,
    ].join('\n')
    expect(parseSha256Sums(content, 'mydsh-Windows-x64-0.2.0.exe')).toBe(digest)
    expect(parseSha256Sums(content, 'missing.exe')).toBeUndefined()
  })

  it('跟踪受信任 GitHub 重定向、流式写入并校验 SHA-256，同时清理旧安装包', async () => {
    const dir = makeTempDirectory()
    writeFileSync(join(dir, 'mydsh-Windows-x64-0.1.0.exe'), 'old-installer')
    writeFileSync(join(dir, 'stale.part'), 'stale')
    const payload = new TextEncoder().encode('mydsh-installer-binary-payload')
    const update = makeUpdate(payload)
    const cdnUrl = 'https://objects.githubusercontent.com/github-production-release-asset/12345'
    const phases: string[] = []
    const progresses: Array<{ receivedBytes: number; totalBytes: number }> = []

    const fetchImpl = vi.fn<typeof fetch>(async url => {
      if (url === update.downloadUrl) {
        return new Response(null, { status: 302, headers: { location: cdnUrl } })
      }
      if (url === cdnUrl) {
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) },
        })
      }
      if (url === update.checksumUrl) {
        return new Response(`${sha256Hex(payload)}  ${update.assetName}\n`, { status: 200 })
      }
      throw new Error(`未预期的请求：${String(url)}`)
    })

    const result = await downloadProjectUpdate({
      update,
      destinationDirectory: dir,
      fetchImpl,
      onPhase: phase => phases.push(phase),
      onProgress: progress => progresses.push(progress),
    })

    expect(result).toEqual({
      filePath: join(dir, update.assetName),
      fileName: update.assetName,
      totalBytes: payload.byteLength,
      reusedCache: false,
      sha256: sha256Hex(payload),
    })
    expect(phases).toEqual(['downloading', 'verifying'])
    expect(progresses.at(-1)).toEqual({
      receivedBytes: payload.byteLength,
      totalBytes: payload.byteLength,
    })
    expect(readdirSync(dir)).toEqual([update.assetName])
  })

  it('拒绝跳转到非 GitHub 域名或 HTTP 降级地址', async () => {
    const dir = makeTempDirectory()
    const payload = new TextEncoder().encode('installer')
    const update = makeUpdate(payload)

    const fetchUntrusted = vi.fn<typeof fetch>(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/payload.exe' },
        }),
    )
    await expect(
      downloadProjectUpdate({ update, destinationDirectory: dir, fetchImpl: fetchUntrusted }),
    ).rejects.toThrow('不受信任的更新源')

    const fetchDowngrade = vi.fn<typeof fetch>(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://objects.githubusercontent.com/payload.exe' },
        }),
    )
    await expect(
      downloadProjectUpdate({ update, destinationDirectory: dir, fetchImpl: fetchDowngrade }),
    ).rejects.toThrow('不受信任的更新源')
  })

  it('SHA-256 校验失败时抛出错误并删除临时文件', async () => {
    const dir = makeTempDirectory()
    const payload = new TextEncoder().encode('corrupted-installer')
    const update = makeUpdate(payload)
    const fetchImpl = vi.fn<typeof fetch>(async url => {
      if (url === update.downloadUrl) {
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) },
        })
      }
      return new Response(`${'0'.repeat(64)}  ${update.assetName}\n`, { status: 200 })
    })

    await expect(
      downloadProjectUpdate({ update, destinationDirectory: dir, fetchImpl }),
    ).rejects.toThrow('SHA-256 校验未通过')
    expect(readdirSync(dir)).toEqual([])
  })

  it('取消下载后自动清理未完成的 .part 文件', async () => {
    const dir = makeTempDirectory()
    const payload = new TextEncoder().encode('stream-chunk')
    const update = makeUpdate(payload)
    const abortController = new AbortController()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('part-1'))
      },
    })
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      setTimeout(() => abortController.abort(), 15)
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(payload.byteLength) },
      })
    })

    await expect(
      downloadProjectUpdate({
        update,
        destinationDirectory: dir,
        fetchImpl,
        signal: abortController.signal,
      }),
    ).rejects.toThrow()
    expect(readdirSync(dir)).toEqual([])
  })

  it('命中已存在且通过 SHA-256 校验的本地缓存时直接复用', async () => {
    const dir = makeTempDirectory()
    const payload = new TextEncoder().encode('cached-binary')
    const update = makeUpdate(payload)
    writeFileSync(join(dir, update.assetName), payload)
    const fetchImpl = vi.fn<typeof fetch>(async url => {
      if (url === update.checksumUrl) {
        return new Response(`${sha256Hex(payload)}  ${update.assetName}\n`, { status: 200 })
      }
      throw new Error(`不应重复下载安装包：${String(url)}`)
    })

    const result = await downloadProjectUpdate({ update, destinationDirectory: dir, fetchImpl })
    expect(result.reusedCache).toBe(true)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('缺少 SHA256SUMS.txt 地址时直接拒绝下载安装', async () => {
    const dir = makeTempDirectory()
    const payload = new TextEncoder().encode('unsigned-binary')
    const update = makeUpdate(payload, '')
    const fetchImpl = vi.fn<typeof fetch>()

    await expect(
      downloadProjectUpdate({ update, destinationDirectory: dir, fetchImpl }),
    ).rejects.toThrow('缺少 SHA-256 校验文件')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
