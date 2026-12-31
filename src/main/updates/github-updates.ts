/**
 * GitHub Release 更新检查器：运行在 Electron 主进程，通过公开的 `releases.atom` 订阅源与受控 `HEAD`
 * 探测查找当前平台及架构的最高可用安装包，规避共享出口访问 GitHub REST API 的限流问题。
 * 本模块不持久持有网络连接或文件句柄，所有在途请求均绑定 `AbortSignal` 超时与调用方取消信号。
 */

import { PRODUCT_UPDATE_REPOSITORY } from '../../shared/product.ts'
import { fetchTrustedGitHubResource, readBoundedText } from './github-fetch.ts'

const MAX_ATOM_BYTES = 1024 * 1024
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024
const MAX_CHECKSUM_BYTES = 64 * 1024
const MAX_ATOM_ENTRIES = 20
const MAX_VERSION_TEXT_LENGTH = 100
const MAX_RELEASE_NOTES_LENGTH = 4_000
const CHECK_TIMEOUT_MS = 30_000

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?$/iu
const DIGITS_ONLY = /^\d+$/u
const ATOM_ENTRY_PATTERN = /<entry\b[^>]*>([\s\S]*?)<\/entry>/giu
const ATOM_CONTENT_PATTERN = /<content\b[^>]*>([\s\S]*?)<\/content>/iu
const HTML_ENTITY_PATTERN = /&(#x[\da-f]+|#\d+|[a-z]+);/giu
const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

interface ParsedSemVer {
  readonly core: readonly [number, number, number]
  readonly prerelease: readonly string[]
}

/** 从公开 Atom Feed 提取的单条 Release 版本号与纯文本更新说明。 */
export interface ParsedAtomReleaseEntry {
  readonly versionText: string
  readonly releaseNotes: string
}

/** 匹配当前操作系统与 CPU 架构且通过完整性资产探测的可用更新包元数据。 */
export interface AvailableProjectUpdate {
  version: string
  releaseNotes: string
  downloadUrl: string
  assetName: string
  assetSize: number
  checksumUrl: string
}

/** 发起更新检查时的输入参数；允许测试环境注入平台、架构、fetch 实现与取消信号。 */
export interface ProjectUpdateCheckOptions {
  currentVersion: string
  platform?: NodeJS.Platform
  arch?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

/**
 * 判断指定操作系统与 CPU 架构是否属于在线更新交付目标：
 * Windows 仅支持 x64，macOS 支持 arm64 与 x64。
 */
export function isSupportedUpdateTarget(platform: NodeJS.Platform, arch: string): boolean {
  if (platform === 'win32') return arch === 'x64'
  if (platform === 'darwin') return arch === 'arm64' || arch === 'x64'
  return false
}

function isInvalidNumericIdentifier(token: string): boolean {
  if (!DIGITS_ONLY.test(token)) return false
  if (token.length > 1 && token.startsWith('0')) return true
  return !Number.isSafeInteger(Number(token))
}

function parseSemVer(raw: string): ParsedSemVer | undefined {
  if (raw.length > MAX_VERSION_TEXT_LENGTH) return undefined
  const match = SEMVER_PATTERN.exec(raw)
  if (match === null) return undefined
  const core: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])]
  if (!core.every(Number.isSafeInteger)) return undefined
  const prerelease = match[4] === undefined ? [] : match[4].split('.')
  if (prerelease.some(isInvalidNumericIdentifier)) return undefined
  return { core, prerelease }
}

function comparePrereleaseIdentifiers(left: string, right: string): number {
  if (left === right) return 0
  const leftNumeric = DIGITS_ONLY.test(left)
  const rightNumeric = DIGITS_ONLY.test(right)
  if (leftNumeric && rightNumeric) return Number(left) - Number(right)
  if (leftNumeric) return -1
  if (rightNumeric) return 1
  return left < right ? -1 : 1
}

function compareSemVer(left: ParsedSemVer, right: ParsedSemVer): number {
  for (let index = 0; index < 3; index += 1) {
    const delta = left.core[index]! - right.core[index]!
    if (delta !== 0) return delta
  }
  const leftIsStable = left.prerelease.length === 0
  const rightIsStable = right.prerelease.length === 0
  if (leftIsStable && rightIsStable) return 0
  if (leftIsStable) return 1
  if (rightIsStable) return -1

  const sharedLength = Math.min(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < sharedLength; index += 1) {
    const diff = comparePrereleaseIdentifiers(left.prerelease[index]!, right.prerelease[index]!)
    if (diff !== 0) return diff
  }
  return left.prerelease.length - right.prerelease.length
}

function decodeHtmlEntity(fullMatch: string, rawToken: string): string {
  const token = rawToken.toLowerCase()
  if (token.startsWith('#x')) {
    const codePoint = Number.parseInt(token.slice(2), 16)
    return Number.isSafeInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : fullMatch
  }
  if (token.startsWith('#')) {
    const codePoint = Number.parseInt(token.slice(1), 10)
    return Number.isSafeInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : fullMatch
  }
  return NAMED_HTML_ENTITIES[token] ?? fullMatch
}

function decodeEntitiesOnce(text: string): string {
  return text.replace(HTML_ENTITY_PATTERN, decodeHtmlEntity)
}

function sanitizeReleaseNotesHtml(encodedHtml: string): string {
  // Atom `<content type="html">` 对内嵌 HTML 做了 XML 转义，需先还原标签，去标签后再解码正文实体。
  const unescapedMarkup = decodeEntitiesOnce(encodedHtml)
  const structuredText = unescapedMarkup
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|pre|blockquote)>/giu, '\n')
    .replace(/<\/td>/giu, '  ')
    .replace(/<[^>]+>/gu, '')
  return (
    decodeEntitiesOnce(structuredText)
      // oxlint-disable-next-line no-control-regex -- 清理更新说明中的不可见控制字符，保留换行与制表符。
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
      .replace(/\r\n/gu, '\n')
      .replace(/[ \t]+\n/gu, '\n')
      .replace(/\n{3,}/gu, '\n\n')
      .trim()
      .slice(0, MAX_RELEASE_NOTES_LENGTH)
  )
}

function buildTagLinkPattern(repository: string): RegExp {
  const escapedRepo = repository.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(
    `<link\\b[^>]*\\bhref\\s*=\\s*(['"])https://github\\.com/${escapedRepo}/releases/tag/(v[^'"#?\\s]+)\\1`,
    'iu',
  )
}

/**
 * 解析固定仓库的 GitHub `releases.atom` XML，提取最多 20 条归属本仓库的有效 Release 条目及纯文本说明。
 */
export function parseReleaseAtomFeed(xml: string): ParsedAtomReleaseEntry[] {
  const tagLinkPattern = buildTagLinkPattern(PRODUCT_UPDATE_REPOSITORY)
  const parsedEntries: ParsedAtomReleaseEntry[] = []

  for (const match of xml.matchAll(ATOM_ENTRY_PATTERN)) {
    if (parsedEntries.length >= MAX_ATOM_ENTRIES) break
    const body = match[1]
    if (body === undefined) continue
    const rawTag = tagLinkPattern.exec(body)?.[2]
    if (rawTag === undefined || !rawTag.startsWith('v')) continue
    const contentHtml = ATOM_CONTENT_PATTERN.exec(body)?.[1]
    parsedEntries.push({
      versionText: rawTag.slice(1),
      releaseNotes: contentHtml === undefined ? '' : sanitizeReleaseNotesHtml(contentHtml),
    })
  }
  return parsedEntries
}

function selectUpgradableReleases(
  entries: readonly ParsedAtomReleaseEntry[],
  currentVersion: ParsedSemVer,
): Array<{ readonly version: ParsedSemVer; readonly entry: ParsedAtomReleaseEntry }> {
  const uniqueByVersion = new Map<
    string,
    { readonly version: ParsedSemVer; readonly entry: ParsedAtomReleaseEntry }
  >()
  for (const entry of entries) {
    const candidate = parseSemVer(entry.versionText)
    if (candidate === undefined) continue
    // 正式版通道不自动跨越到预发布版本，避免把稳定版用户推向预览构建。
    if (currentVersion.prerelease.length === 0 && candidate.prerelease.length > 0) continue
    if (compareSemVer(candidate, currentVersion) <= 0) continue
    if (!uniqueByVersion.has(entry.versionText)) {
      uniqueByVersion.set(entry.versionText, { version: candidate, entry })
    }
  }
  return [...uniqueByVersion.values()].toSorted((left, right) =>
    compareSemVer(right.version, left.version),
  )
}

async function readValidHeadByteLength(
  response: Response,
  maxBytes: number,
  invalidMessage: string,
): Promise<number> {
  const headerValue = response.headers.get('content-length')
  await response.body?.cancel()
  const parsed = headerValue === null ? Number.NaN : Number(headerValue)
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > maxBytes) {
    throw new Error(invalidMessage)
  }
  return parsed
}

function resolvePlatformAssetName(
  platform: NodeJS.Platform,
  arch: string,
  versionText: string,
): string {
  return platform === 'win32'
    ? `mydsh-Windows-x64-${versionText}.exe`
    : `mydsh-macOS-${arch}-${versionText}.dmg`
}

async function probeReleaseAssets(context: {
  readonly entry: ParsedAtomReleaseEntry
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly fetchImpl: typeof fetch
  readonly signal: AbortSignal
}): Promise<AvailableProjectUpdate | undefined> {
  const { entry, platform, arch, fetchImpl, signal } = context
  const { versionText, releaseNotes } = entry
  const assetName = resolvePlatformAssetName(platform, arch, versionText)
  const releaseBaseUrl = `https://github.com/${PRODUCT_UPDATE_REPOSITORY}/releases/download/v${versionText}`
  const downloadUrl = `${releaseBaseUrl}/${assetName}`

  const installerHead = await fetchTrustedGitHubResource({
    url: downloadUrl,
    method: 'HEAD',
    fetchImpl,
    signal,
    allowNotFound: true,
    actionLabel: '检查安装包信息',
  })
  if (installerHead === undefined) return undefined
  const assetSize = await readValidHeadByteLength(
    installerHead,
    MAX_INSTALLER_BYTES,
    `版本 ${versionText} 的安装包信息无效。`,
  )

  const checksumUrl = `${releaseBaseUrl}/SHA256SUMS.txt`
  const checksumHead = await fetchTrustedGitHubResource({
    url: checksumUrl,
    method: 'HEAD',
    fetchImpl,
    signal,
    allowNotFound: true,
    actionLabel: '检查校验文件信息',
  })
  // 必须确认同版本 SHA256SUMS.txt 同步可用，避免资产上传窗口期内跳过完整性校验。
  if (checksumHead === undefined) return undefined
  await readValidHeadByteLength(
    checksumHead,
    MAX_CHECKSUM_BYTES,
    `版本 ${versionText} 的校验文件信息无效。`,
  )

  return {
    version: versionText,
    releaseNotes,
    downloadUrl,
    assetName,
    assetSize,
    checksumUrl,
  }
}

/**
 * 查询固定仓库的 `releases.atom` 并按版本降序对候选安装包与 `SHA256SUMS.txt` 执行受控 `HEAD` 探测；
 * 若平台不受支持或当前已处于最新可用版本则返回 `undefined`。
 * @throws 当前版本号非法、仓库未公开、触发限流、网络失败或安装包元信息无效时抛出中文错误。
 */
export async function checkForProjectUpdate(
  options: ProjectUpdateCheckOptions,
): Promise<AvailableProjectUpdate | undefined> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  if (!isSupportedUpdateTarget(platform, arch)) return undefined

  const currentVersion = parseSemVer(options.currentVersion)
  if (currentVersion === undefined) throw new Error('当前应用版本无效。')

  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutSignal = AbortSignal.timeout(CHECK_TIMEOUT_MS)
  const signal =
    options.signal === undefined ? timeoutSignal : AbortSignal.any([options.signal, timeoutSignal])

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

  const feedXml = await readBoundedText(atomResponse, MAX_ATOM_BYTES, '更新列表')
  const candidates = selectUpgradableReleases(parseReleaseAtomFeed(feedXml), currentVersion)
  if (candidates.length === 0) return undefined

  /* oxlint-disable no-await-in-loop -- 按版本从高到低串行探测，命中首个完整可用的版本即返回。 */
  for (const { entry } of candidates) {
    const available = await probeReleaseAssets({ entry, platform, arch, fetchImpl, signal })
    if (available !== undefined) return available
  }
  /* oxlint-enable no-await-in-loop */
  return undefined
}
