/**
 * GitHub Release 更新检查器：通过公开的 `releases.atom` 与受控 `HEAD` 探测匹配当前平台安装包，
 * 避免共享代理出口触发 GitHub REST API 限流；请求可通过 AbortSignal 取消。
 */

import { PRODUCT_UPDATE_REPOSITORY } from '../../shared/product.ts'
import { fetchTrustedGitHubResource, readBoundedText } from './github-fetch.ts'

const MAX_ATOM_RESPONSE_BYTES = 1024 * 1024
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024
const MAX_CHECKSUM_BYTES = 64 * 1024
const MAX_ATOM_ENTRIES = 20

interface Version {
  numbers: number[]
  prerelease: string[]
}

/** 从公开 Atom Feed 提取的单条 Release 基本信息。 */
export interface ParsedAtomReleaseEntry {
  readonly versionText: string
  readonly releaseNotes: string
}

/** 匹配当前平台和架构的可用更新包元数据。 */
export interface AvailableProjectUpdate {
  version: string
  releaseNotes: string
  downloadUrl: string
  assetName: string
  assetSize: number
  checksumUrl?: string
}

/** 发起项目更新检查时的输入选项；允许注入测试平台、架构与 fetch 实现。 */
export interface ProjectUpdateCheckOptions {
  currentVersion: string
  platform?: NodeJS.Platform
  arch?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

/**
 * 判断当前操作系统与 CPU 架构是否属于应用支持的在线更新交付目标。
 * Windows 仅支持 x64，macOS 支持 arm64 与 x64。
 */
export function isSupportedUpdateTarget(platform: NodeJS.Platform, arch: string): boolean {
  return (
    (platform === 'win32' && arch === 'x64') ||
    (platform === 'darwin' && ['arm64', 'x64'].includes(arch))
  )
}

function parseVersion(input: string): Version | undefined {
  if (input.length > 100) return undefined
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?$/iu.exec(input)
  if (match === null) return undefined
  const numbers = [Number(match[1]), Number(match[2]), Number(match[3])]
  const prerelease = match[4]?.split('.') ?? []
  if (
    !numbers.every(Number.isSafeInteger) ||
    prerelease.some(
      part =>
        /^\d+$/u.test(part) &&
        (!Number.isSafeInteger(Number(part)) || (part.length > 1 && part.startsWith('0'))),
    )
  ) {
    return undefined
  }
  return { numbers, prerelease }
}

function compareVersions(left: Version, right: Version): number {
  for (const [index, value] of left.numbers.entries()) {
    const difference = value - (right.numbers[index] ?? 0)
    if (difference !== 0) return difference
  }
  if (left.prerelease.length === 0) return right.prerelease.length === 0 ? 0 : 1
  if (right.prerelease.length === 0) return -1
  for (const [index, value] of left.prerelease.entries()) {
    const other = right.prerelease[index]
    if (other === undefined) return 1
    if (value === other) continue
    const numeric = /^\d+$/u.test(value)
    const otherNumeric = /^\d+$/u.test(other)
    if (numeric && otherNumeric) return Number(value) - Number(other)
    if (numeric !== otherNumeric) return numeric ? -1 : 1
    return value < other ? -1 : 1
  }
  return left.prerelease.length - right.prerelease.length
}

function decodeHtmlEntities(input: string): string {
  const named: Record<string, string> = {
    lt: '<',
    gt: '>',
    amp: '&',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  }
  return input.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/giu, (full, entity: string) => {
    const lower = entity.toLowerCase()
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16)
      return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10)
      return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    return named[lower] ?? full
  })
}

function formatAtomReleaseNotes(rawContent: string): string {
  const html = decodeHtmlEntities(rawContent)
  const withBreaks = html
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|pre|blockquote)>/giu, '\n')
    .replace(/<\/td>/giu, '  ')
  const plainText = decodeHtmlEntities(withBreaks.replace(/<[^>]+>/gu, ''))
  return (
    plainText
      // oxlint-disable-next-line no-control-regex -- Release 文本去除控制字符，保留换行与制表符。
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
      .replace(/\r\n/gu, '\n')
      .replace(/[ \t]+\n/gu, '\n')
      .replace(/\n{3,}/gu, '\n\n')
      .trim()
      .slice(0, 4000)
  )
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * 解析固定仓库的 GitHub `releases.atom` XML，提取最多 20 条匹配仓库前缀的有效标签及版本说明。
 */
export function parseReleaseAtomFeed(xml: string): ParsedAtomReleaseEntry[] {
  const repoPattern = escapeRegExp(PRODUCT_UPDATE_REPOSITORY)
  const tagLinkPattern = new RegExp(
    `<link\\b[^>]*\\bhref\\s*=\\s*(['"])https://github\\.com/${repoPattern}/releases/tag/(v[^'"#?\\s]+)\\1`,
    'iu',
  )
  const entryPattern = /<entry\b[^>]*>([\s\S]*?)<\/entry>/giu
  const contentPattern = /<content\b[^>]*>([\s\S]*?)<\/content>/iu
  const entries: ParsedAtomReleaseEntry[] = []

  for (const match of xml.matchAll(entryPattern)) {
    if (entries.length >= MAX_ATOM_ENTRIES) break
    const body = match[1]
    if (body === undefined) continue
    const linkMatch = tagLinkPattern.exec(body)
    const rawTag = linkMatch?.[2]
    if (rawTag === undefined || !rawTag.startsWith('v')) continue
    const contentMatch = contentPattern.exec(body)
    const releaseNotes =
      contentMatch?.[1] === undefined ? '' : formatAtomReleaseNotes(contentMatch[1])
    entries.push({
      versionText: rawTag.slice(1),
      releaseNotes,
    })
  }
  return entries
}

function collectCandidateReleases(
  entries: readonly ParsedAtomReleaseEntry[],
  current: Version,
): Array<{ version: Version; entry: ParsedAtomReleaseEntry }> {
  const byVersion = new Map<string, { version: Version; entry: ParsedAtomReleaseEntry }>()
  for (const entry of entries) {
    const version = parseVersion(entry.versionText)
    if (version === undefined) continue
    // 正式版只更新到更新的正式版，避免自动推入预览版通道。
    if (current.prerelease.length === 0 && version.prerelease.length > 0) continue
    if (compareVersions(version, current) <= 0) continue
    if (!byVersion.has(entry.versionText)) {
      byVersion.set(entry.versionText, { version, entry })
    }
  }
  return [...byVersion.values()].toSorted((left, right) =>
    compareVersions(right.version, left.version),
  )
}

async function parseHeadContentLength(
  response: Response,
  maxBytes: number,
  errorMessage: string,
): Promise<number> {
  const rawLength = response.headers.get('content-length')
  await response.body?.cancel()
  const length = rawLength === null ? Number.NaN : Number(rawLength)
  if (!Number.isSafeInteger(length) || length <= 0 || length > maxBytes) {
    throw new Error(errorMessage)
  }
  return length
}

async function probeCandidateAssets(options: {
  entry: ParsedAtomReleaseEntry
  platform: NodeJS.Platform
  arch: string
  fetchImpl: typeof fetch
  signal: AbortSignal
}): Promise<AvailableProjectUpdate | undefined> {
  const { entry, platform, arch, fetchImpl, signal } = options
  const versionText = entry.versionText
  const tagName = `v${versionText}`
  const assetName =
    platform === 'win32'
      ? `mydsh-Windows-x64-${versionText}.exe`
      : `mydsh-macOS-${arch}-${versionText}.dmg`
  const baseUrl = `https://github.com/${PRODUCT_UPDATE_REPOSITORY}/releases/download/${tagName}`
  const downloadUrl = `${baseUrl}/${assetName}`

  const installerHead = await fetchTrustedGitHubResource({
    url: downloadUrl,
    method: 'HEAD',
    fetchImpl,
    signal,
    allowNotFound: true,
    actionLabel: '检查安装包信息',
  })
  if (installerHead === undefined) return undefined
  const assetSize = await parseHeadContentLength(
    installerHead,
    MAX_INSTALLER_BYTES,
    `版本 ${versionText} 的安装包信息无效。`,
  )

  const checksumCandidateUrl = `${baseUrl}/SHA256SUMS.txt`
  const checksumHead = await fetchTrustedGitHubResource({
    url: checksumCandidateUrl,
    method: 'HEAD',
    fetchImpl,
    signal,
    allowNotFound: true,
    actionLabel: '检查校验文件信息',
  })
  let checksumUrl: string | undefined
  if (checksumHead !== undefined) {
    await parseHeadContentLength(
      checksumHead,
      MAX_CHECKSUM_BYTES,
      `版本 ${versionText} 的校验文件信息无效。`,
    )
    checksumUrl = checksumCandidateUrl
  }

  return {
    version: versionText,
    releaseNotes: entry.releaseNotes,
    downloadUrl,
    assetName,
    assetSize,
    ...(checksumUrl === undefined ? {} : { checksumUrl }),
  }
}

/**
 * 查询固定 GitHub 仓库的 `releases.atom` 并通过受控 `HEAD` 探测匹配当前平台与架构的最高可用新版本；
 * 若当前已是最新版本或平台不支持则返回 `undefined`。
 * @throws 当前版本无效、限流、网络失败或安装包元信息无效时抛出中文错误。
 */
export async function checkForProjectUpdate(
  options: ProjectUpdateCheckOptions,
): Promise<AvailableProjectUpdate | undefined> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  if (!isSupportedUpdateTarget(platform, arch)) return undefined
  const current = parseVersion(options.currentVersion)
  if (current === undefined) throw new Error('当前应用版本无效。')

  const fetchImpl = options.fetchImpl ?? fetch
  const timeout = AbortSignal.timeout(30_000)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])

  const atomResponse = await fetchTrustedGitHubResource({
    url: `https://github.com/${PRODUCT_UPDATE_REPOSITORY}/releases.atom`,
    method: 'GET',
    fetchImpl,
    signal,
    actionLabel: '更新检查',
  })
  if (atomResponse === undefined) {
    throw new Error('更新仓库尚未公开，暂时无法检查新版本。')
  }
  const atomXml = await readBoundedText(atomResponse, MAX_ATOM_RESPONSE_BYTES, '更新列表')
  const candidates = collectCandidateReleases(parseReleaseAtomFeed(atomXml), current)
  if (candidates.length === 0) return undefined

  /* oxlint-disable no-await-in-loop -- 按版本降序依次探测，命中最高可用安装包后立即返回。 */
  for (const { entry } of candidates) {
    const matched = await probeCandidateAssets({
      entry,
      platform,
      arch,
      fetchImpl,
      signal,
    })
    if (matched !== undefined) return matched
  }
  /* oxlint-enable no-await-in-loop */
  return undefined
}
