/**
 * GitHub Release 更新检查器单元测试：验证 Atom Feed 解析、版本比较、受控 HEAD 探测、
 * 平台筛选、SHA256SUMS 校验、重定向白名单与限流/未公开错误提示。
 */
import { describe, expect, it, vi } from 'vitest'
import { checkForProjectUpdate, parseReleaseAtomFeed } from '../src/main/updates/github-updates.ts'
import { PRODUCT_UPDATE_REPOSITORY } from '../src/shared/product.ts'

const REPO_BASE = `https://github.com/${PRODUCT_UPDATE_REPOSITORY}`
const ATOM_URL = `${REPO_BASE}/releases.atom`

function atomEntry(version: string, bodyHtml = '&lt;p&gt;改善桌面体验。&lt;/p&gt;') {
  return [
    '<entry>',
    `  <id>tag:github.com,2008:Repository/1/v${version}</id>`,
    `  <link rel="alternate" type="text/html" href="${REPO_BASE}/releases/tag/v${version}"/>`,
    `  <title>MyDSH v${version}</title>`,
    `  <content type="html">${bodyHtml}</content>`,
    '</entry>',
  ].join('\n')
}

function atomFeed(entries: readonly string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n${entries.join('\n')}\n</feed>`
}

function headOk(size: number): Response {
  return new Response(null, { status: 200, headers: { 'content-length': String(size) } })
}

function headNotFound(): Response {
  return new Response(null, { status: 404 })
}

describe('GitHub 安装包更新检查（releases.atom + 受控 HEAD）', () => {
  it('解析 Atom Feed 按版本降序命中最高版，解码 HTML 说明；已最新时不发 HEAD', async () => {
    const xml = atomFeed([
      atomEntry('0.1.0-preview.9'),
      atomEntry(
        '0.1.0-preview.10',
        '&lt;h2&gt;更新内容&lt;/h2&gt;\n&lt;p&gt;修复 &amp;amp; 优化&lt;br/&gt;第二行&lt;/p&gt;',
      ),
      atomEntry('0.1.0-preview.2'),
    ])
    const base10 = `${REPO_BASE}/releases/download/v0.1.0-preview.10`
    const dmgUrl = `${base10}/mydsh-macOS-arm64-0.1.0-preview.10.dmg`
    const checksumUrl = `${base10}/SHA256SUMS.txt`

    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (url === ATOM_URL && (init?.method ?? 'GET') === 'GET') {
        return new Response(xml, { status: 200 })
      }
      if (url === dmgUrl && init?.method === 'HEAD') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://release-assets.githubusercontent.com/pkg.dmg' },
        })
      }
      if (
        url === 'https://release-assets.githubusercontent.com/pkg.dmg' &&
        init?.method === 'HEAD'
      ) {
        return headOk(123456)
      }
      if (url === checksumUrl && init?.method === 'HEAD') {
        return headOk(256)
      }
      throw new Error(`未预期请求：${String(init?.method)} ${String(url)}`)
    })

    const found = await checkForProjectUpdate({
      platform: 'darwin',
      arch: 'arm64',
      currentVersion: '0.1.0-preview.9',
      fetchImpl,
    })
    expect(found).toEqual({
      version: '0.1.0-preview.10',
      releaseNotes: '更新内容\n\n修复 & 优化\n第二行',
      downloadUrl: dmgUrl,
      assetName: 'mydsh-macOS-arm64-0.1.0-preview.10.dmg',
      assetSize: 123456,
      checksumUrl,
    })

    fetchImpl.mockClear()
    const upToDate = await checkForProjectUpdate({
      platform: 'darwin',
      arch: 'arm64',
      currentVersion: '0.1.0-preview.10',
      fetchImpl,
    })
    expect(upToDate).toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(ATOM_URL)
  })

  it('正式版自动跳过预发布版本，仅提示更新的正式版', async () => {
    const xml = atomFeed([atomEntry('0.2.0-preview.1'), atomEntry('0.1.0')])
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(xml, { status: 200 }))
    const found = await checkForProjectUpdate({
      platform: 'win32',
      arch: 'x64',
      currentVersion: '0.1.0',
      fetchImpl,
    })
    expect(found).toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('忽略非固定仓库的 link，并拒绝重定向到非信任域名', () => {
    const xml = atomFeed([
      `<entry><link href="https://github.com/other/repo/releases/tag/v9.9.9"/><content>fake</content></entry>`,
      atomEntry('0.1.0-preview.8'),
    ])
    expect(parseReleaseAtomFeed(xml)).toEqual([
      { versionText: '0.1.0-preview.8', releaseNotes: '改善桌面体验。' },
    ])
  })

  it('拒绝 HEAD 重定向到非白名单域名', async () => {
    const xml = atomFeed([atomEntry('0.2.0')])
    const exeUrl = `${REPO_BASE}/releases/download/v0.2.0/mydsh-Windows-x64-0.2.0.exe`
    const fetchImpl = vi.fn<typeof fetch>(async url => {
      if (url === ATOM_URL) return new Response(xml, { status: 200 })
      if (url === exeUrl) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/payload.exe' },
        })
      }
      throw new Error(`未预期请求：${String(url)}`)
    })
    await expect(
      checkForProjectUpdate({
        platform: 'win32',
        arch: 'x64',
        currentVersion: '0.1.0',
        fetchImpl,
      }),
    ).rejects.toThrow('不受信任的更新源')
  })

  it('Windows 缺失安装包或 SHA256SUMS.txt 时跳过并回退到首个完整校验的次高版本', async () => {
    const xml = atomFeed([atomEntry('0.4.0'), atomEntry('0.3.0'), atomEntry('0.2.0')])
    const exe040 = `${REPO_BASE}/releases/download/v0.4.0/mydsh-Windows-x64-0.4.0.exe`
    const exe030 = `${REPO_BASE}/releases/download/v0.3.0/mydsh-Windows-x64-0.3.0.exe`
    const sum030 = `${REPO_BASE}/releases/download/v0.3.0/SHA256SUMS.txt`
    const exe020 = `${REPO_BASE}/releases/download/v0.2.0/mydsh-Windows-x64-0.2.0.exe`
    const sum020 = `${REPO_BASE}/releases/download/v0.2.0/SHA256SUMS.txt`

    const fetchImpl = vi.fn<typeof fetch>(async url => {
      if (url === ATOM_URL) return new Response(xml, { status: 200 })
      if (url === exe040) return headNotFound()
      if (url === exe030) return headOk(999999)
      if (url === sum030) return headNotFound()
      if (url === exe020) return headOk(987654)
      if (url === sum020) return headOk(256)
      throw new Error(`未预期请求：${String(url)}`)
    })

    const found = await checkForProjectUpdate({
      platform: 'win32',
      arch: 'x64',
      currentVersion: '0.1.0',
      fetchImpl,
    })
    expect(found).toEqual({
      version: '0.2.0',
      releaseNotes: '改善桌面体验。',
      downloadUrl: exe020,
      assetName: 'mydsh-Windows-x64-0.2.0.exe',
      assetSize: 987654,
      checksumUrl: sum020,
    })
    expect(
      await checkForProjectUpdate({
        platform: 'win32',
        arch: 'arm64',
        currentVersion: '0.1.0',
        fetchImpl,
      }),
    ).toBeUndefined()
  })

  it('校验 SHA256SUMS.txt 大小超限及仓库 404 / 限流报错文案', async () => {
    const xml = atomFeed([atomEntry('0.2.0')])
    const exe020 = `${REPO_BASE}/releases/download/v0.2.0/mydsh-Windows-x64-0.2.0.exe`
    const sum020 = `${REPO_BASE}/releases/download/v0.2.0/SHA256SUMS.txt`
    const fetchTooLarge = vi.fn<typeof fetch>(async url => {
      if (url === ATOM_URL) return new Response(xml, { status: 200 })
      if (url === exe020) return headOk(1024)
      if (url === sum020) return headOk(128 * 1024)
      throw new Error(`未预期请求：${String(url)}`)
    })
    await expect(
      checkForProjectUpdate({
        platform: 'win32',
        arch: 'x64',
        currentVersion: '0.1.0',
        fetchImpl: fetchTooLarge,
      }),
    ).rejects.toThrow('校验文件信息无效')

    const fetch404 = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }))
    await expect(
      checkForProjectUpdate({
        platform: 'win32',
        arch: 'x64',
        currentVersion: '0.1.0',
        fetchImpl: fetch404,
      }),
    ).rejects.toThrow('更新仓库尚未公开')

    const fetch429 = vi.fn<typeof fetch>(async () => new Response(null, { status: 429 }))
    await expect(
      checkForProjectUpdate({
        platform: 'win32',
        arch: 'x64',
        currentVersion: '0.1.0',
        fetchImpl: fetch429,
      }),
    ).rejects.toThrow('触发 GitHub 限流')

    const fetch403Rate = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
    )
    await expect(
      checkForProjectUpdate({
        platform: 'win32',
        arch: 'x64',
        currentVersion: '0.1.0',
        fetchImpl: fetch403Rate,
      }),
    ).rejects.toThrow('触发 GitHub 限流')
  })
})
