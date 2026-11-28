/**
 * GitHub Release 更新检查器：在主进程中查询固定仓库的公开版本并匹配当前平台安装包。
 * 运行在 Electron 主进程（或单元测试中）；不直接写入文件系统，请求可通过 AbortSignal 取消。
 */

import { PRODUCT_UPDATE_REPOSITORY } from '../../shared/product.ts'
import { isRecord } from '../../shared/validation.ts'

const MAX_RELEASE_RESPONSE_BYTES = 1024 * 1024
const MAX_CHECKSUM_ASSET_BYTES = 64 * 1024

interface Version {
  numbers: number[]
  prerelease: string[]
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

async function readReleaseList(response: Response): Promise<unknown[]> {
  const contentLength = response.headers.get('content-length')
  if (
    contentLength !== null &&
    (!Number.isSafeInteger(Number(contentLength)) ||
      Number(contentLength) < 0 ||
      Number(contentLength) > MAX_RELEASE_RESPONSE_BYTES)
  ) {
    await response.body?.cancel()
    throw new Error('更新服务返回了超出限制的内容。')
  }
  if (response.body === null) throw new Error('更新服务返回了空内容。')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    /* oxlint-disable no-await-in-loop -- 分块读取并及时取消超出大小限制的响应。 */
    while (true) {
      const result = await reader.read()
      if (result.done) break
      length += result.value.byteLength
      if (length > MAX_RELEASE_RESPONSE_BYTES) {
        await reader.cancel()
        throw new Error('更新服务返回了超出限制的内容。')
      }
      chunks.push(result.value)
    }
    /* oxlint-enable no-await-in-loop */
  } finally {
    reader.releaseLock()
  }
  let input: unknown
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('更新服务返回了无效 JSON。')
  }
  if (!Array.isArray(input) || input.length > 20) {
    throw new Error('更新服务返回了无效的 Release 列表。')
  }
  return input as unknown[]
}

function sanitizeReleaseNotes(body: unknown): string {
  if (typeof body !== 'string') return ''
  return (
    body
      // oxlint-disable-next-line no-control-regex -- Release 文本去除控制字符，保留换行与制表符。
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
      .slice(0, 4000)
      .trim()
  )
}

function resolveChecksumUrl(
  assets: readonly unknown[],
  tagName: string,
  versionText: string,
): string | undefined {
  const checksumAsset = assets.find(item => isRecord(item) && item.name === 'SHA256SUMS.txt')
  if (checksumAsset === undefined) return undefined
  const expectedUrl = `https://github.com/${PRODUCT_UPDATE_REPOSITORY}/releases/download/${tagName}/SHA256SUMS.txt`
  if (
    !isRecord(checksumAsset) ||
    checksumAsset.browser_download_url !== expectedUrl ||
    !Number.isSafeInteger(checksumAsset.size) ||
    Number(checksumAsset.size) <= 0 ||
    Number(checksumAsset.size) > MAX_CHECKSUM_ASSET_BYTES
  ) {
    throw new Error(`版本 ${versionText} 的校验文件信息无效。`)
  }
  return expectedUrl
}

function parseReleaseUpdateCandidate(options: {
  release: unknown
  current: Version
  latestVersion: Version
  platform: NodeJS.Platform
  arch: string
}): { version: Version; update: AvailableProjectUpdate } | undefined {
  const { release, current, latestVersion, platform, arch } = options
  if (
    !isRecord(release) ||
    typeof release.tag_name !== 'string' ||
    typeof release.draft !== 'boolean' ||
    typeof release.prerelease !== 'boolean' ||
    !Array.isArray(release.assets) ||
    release.assets.length > 30
  ) {
    throw new Error('更新服务返回了结构异常的 Release。')
  }
  if (release.draft || !release.tag_name.startsWith('v')) return undefined
  const versionText = release.tag_name.slice(1)
  const version = parseVersion(versionText)
  if (version === undefined) return undefined
  // 正式版只更新到更新的正式版，避免自动推入预览版通道。
  if (current.prerelease.length === 0 && (release.prerelease || version.prerelease.length > 0)) {
    return undefined
  }
  if (compareVersions(version, latestVersion) <= 0) return undefined
  const assetName =
    platform === 'win32'
      ? `mydsh-Windows-x64-${versionText}.exe`
      : `mydsh-macOS-${arch}-${versionText}.dmg`
  const assets: unknown[] = release.assets
  const asset = assets.find(item => isRecord(item) && item.name === assetName)
  if (!isRecord(asset)) return undefined
  const downloadUrl = `https://github.com/${PRODUCT_UPDATE_REPOSITORY}/releases/download/${release.tag_name}/${assetName}`
  if (
    asset.browser_download_url !== downloadUrl ||
    !Number.isSafeInteger(asset.size) ||
    Number(asset.size) <= 0
  ) {
    throw new Error(`版本 ${versionText} 的安装包信息无效。`)
  }
  const checksumUrl = resolveChecksumUrl(assets, release.tag_name, versionText)
  return {
    version,
    update: {
      version: versionText,
      releaseNotes: sanitizeReleaseNotes(release.body),
      downloadUrl,
      assetName,
      assetSize: Number(asset.size),
      ...(checksumUrl === undefined ? {} : { checksumUrl }),
    },
  }
}

/**
 * 查询固定 GitHub 仓库的最近 20 条公开 Release，返回匹配当前平台与架构的最高可用新版本；
 * 若当前已是最新版本或平台不支持则返回 `undefined`。
 * @throws 当前版本无效、请求失败或 Release 资产元数据未通过安全校验时抛出中文错误。
 */
export async function checkForProjectUpdate(
  options: ProjectUpdateCheckOptions,
): Promise<AvailableProjectUpdate | undefined> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  if (!isSupportedUpdateTarget(platform, arch)) return undefined
  const current = parseVersion(options.currentVersion)
  if (current === undefined) throw new Error('当前应用版本无效。')
  const timeout = AbortSignal.timeout(30_000)
  const response = await (options.fetchImpl ?? fetch)(
    `https://api.github.com/repos/${PRODUCT_UPDATE_REPOSITORY}/releases?per_page=20`,
    {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'MyDSH',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      redirect: 'error',
      signal: options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]),
    },
  )
  if (response.status === 404) throw new Error('更新仓库尚未公开，暂时无法检查新版本。')
  if (!response.ok) throw new Error(`更新检查失败（HTTP ${String(response.status)}），请稍后重试。`)
  const releases = await readReleaseList(response)
  let latestVersion = current
  let update: AvailableProjectUpdate | undefined
  for (const release of releases) {
    const candidate = parseReleaseUpdateCandidate({
      release,
      current,
      latestVersion,
      platform,
      arch,
    })
    if (candidate === undefined) continue
    latestVersion = candidate.version
    update = candidate.update
  }
  return update
}
