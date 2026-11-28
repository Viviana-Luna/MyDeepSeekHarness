/**
 * 应用安装包流式下载与 SHA-256 校验器：在主进程中受控跟踪 GitHub Releases 重定向、
 * 写入本地临时缓存并核对完整度与校验和，取消或失败时清理未完成的临时文件。
 */

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { PRODUCT_UPDATE_REPOSITORY } from '../../shared/product.ts'
import type { DesktopUpdateDownloadProgress } from '../../shared/updates.ts'
import type { AvailableProjectUpdate } from './github-updates.ts'

const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024
const MAX_CHECKSUM_BYTES = 64 * 1024
const MAX_REDIRECT_COUNT = 5
const PROGRESS_EMIT_INTERVAL_MS = 120
const SAFE_ASSET_NAME_PATTERN =
  /^mydsh-(?:Windows-x64|macOS-(?:arm64|x64))-[\da-z.-]+\.(?:exe|dmg)$/iu
const INSTALLER_CACHE_FILE_PATTERN = /^mydsh-.*\.(?:exe|dmg)$/iu

const TRUSTED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
])

/** 安装包下载与校验过程的输入选项。 */
export interface ProjectUpdateDownloadOptions {
  readonly update: AvailableProjectUpdate
  readonly destinationDirectory: string
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly onPhase?: (phase: 'downloading' | 'verifying') => void
  readonly onProgress?: (progress: DesktopUpdateDownloadProgress) => void
}

/** 已验证并落盘的本地安装包结果。 */
export interface DownloadedProjectUpdate {
  readonly filePath: string
  readonly fileName: string
  readonly totalBytes: number
  readonly reusedCache: boolean
}

function assertSafeUpdateDescriptor(update: AvailableProjectUpdate): void {
  if (!SAFE_ASSET_NAME_PATTERN.test(update.assetName)) {
    throw new Error('安装包文件名不符合安全规范。')
  }
  const expectedPrefix = `https://github.com/${PRODUCT_UPDATE_REPOSITORY}/releases/download/`
  if (!update.downloadUrl.startsWith(expectedPrefix)) {
    throw new Error('安装包下载地址不受信任。')
  }
  if (update.checksumUrl !== undefined && !update.checksumUrl.startsWith(expectedPrefix)) {
    throw new Error('校验文件下载地址不受信任。')
  }
  if (!Number.isSafeInteger(update.assetSize) || update.assetSize <= 0) {
    throw new Error('安装包大小元数据无效。')
  }
  if (update.assetSize > MAX_INSTALLER_BYTES) {
    throw new Error('安装包大小超出安全限制。')
  }
}

function assertTrustedResourceUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('更新下载链接格式无效。')
  }
  if (parsed.protocol !== 'https:' || !TRUSTED_DOWNLOAD_HOSTS.has(parsed.hostname)) {
    throw new Error(`拒绝访问不受信任的更新下载源：${parsed.hostname || rawUrl}`)
  }
  return parsed
}

async function fetchTrustedGitHubResource(
  initialUrl: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Response> {
  let currentUrl = assertTrustedResourceUrl(initialUrl).href
  /* oxlint-disable no-await-in-loop -- 重定向跳转必须逐跳串行跟随并校验目标域名。 */
  for (let hop = 0; hop <= MAX_REDIRECT_COUNT; hop += 1) {
    const response = await fetchImpl(currentUrl, {
      headers: { 'User-Agent': 'MyDSH' },
      redirect: 'manual',
      ...(signal === undefined ? {} : { signal }),
    })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (location === null || location.trim() === '') {
        throw new Error('更新下载重定向缺少目标地址。')
      }
      if (hop === MAX_REDIRECT_COUNT) {
        throw new Error('更新下载重定向次数过多。')
      }
      currentUrl = assertTrustedResourceUrl(new URL(location, currentUrl).href).href
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`下载更新失败（HTTP ${String(response.status)}），请稍后重试。`)
    }
    return response
  }
  /* oxlint-enable no-await-in-loop */
  throw new Error('更新下载重定向次数过多。')
}

/**
 * 解析 `SHA256SUMS.txt` 文本并提取指定安装包文件对应的 64 位小写十六进制 SHA-256 摘要。
 * 缺失目标文件条目时返回 `undefined`。
 */
export function parseSha256Sums(content: string, assetName: string): string | undefined {
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (trimmed === '') continue
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/iu.exec(trimmed)
    if (match === null) continue
    const hash = match[1]?.toLowerCase()
    const fileName = match[2]?.trim()
    if (hash !== undefined && fileName === assetName) return hash
  }
  return undefined
}

async function fetchExpectedSha256(
  checksumUrl: string,
  assetName: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const timeout = AbortSignal.timeout(30_000)
  const combinedSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  const response = await fetchTrustedGitHubResource(checksumUrl, fetchImpl, combinedSignal)
  const contentLength = response.headers.get('content-length')
  if (
    contentLength !== null &&
    (!Number.isSafeInteger(Number(contentLength)) ||
      Number(contentLength) < 0 ||
      Number(contentLength) > MAX_CHECKSUM_BYTES)
  ) {
    await response.body?.cancel()
    throw new Error('校验文件大小超出限制。')
  }
  if (response.body === null) throw new Error('校验文件内容为空。')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    /* oxlint-disable no-await-in-loop -- 分块读取校验文件并防止超大响应。 */
    while (true) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > MAX_CHECKSUM_BYTES) {
        await reader.cancel()
        throw new Error('校验文件大小超出限制。')
      }
      chunks.push(next.value)
    }
    /* oxlint-enable no-await-in-loop */
  } finally {
    reader.releaseLock()
  }
  const text = Buffer.concat(chunks).toString('utf8')
  const expected = parseSha256Sums(text, assetName)
  if (expected === undefined) {
    throw new Error(`校验文件中未找到 ${assetName} 的摘要记录。`)
  }
  return expected
}

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  const stream = createReadStream(filePath)
  for await (const chunk of stream) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

async function tryReuseCachedInstaller(options: {
  finalPath: string
  update: AvailableProjectUpdate
  fetchImpl: typeof fetch
  signal?: AbortSignal | undefined
  onPhase?: ((phase: 'downloading' | 'verifying') => void) | undefined
}): Promise<DownloadedProjectUpdate | undefined> {
  const { finalPath, update, fetchImpl, signal, onPhase } = options
  let existingSize = -1
  try {
    const info = await stat(finalPath)
    if (!info.isFile()) return undefined
    existingSize = info.size
  } catch {
    return undefined
  }
  if (existingSize !== update.assetSize) {
    await rm(finalPath, { force: true }).catch(() => {})
    return undefined
  }
  if (update.checksumUrl !== undefined) {
    onPhase?.('verifying')
    const [expected, actual] = await Promise.all([
      fetchExpectedSha256(update.checksumUrl, update.assetName, fetchImpl, signal),
      computeFileSha256(finalPath),
    ])
    if (actual !== expected) {
      await rm(finalPath, { force: true }).catch(() => {})
      return undefined
    }
  }
  return {
    filePath: finalPath,
    fileName: update.assetName,
    totalBytes: update.assetSize,
    reusedCache: true,
  }
}

async function writeChunkToStream(
  stream: ReturnType<typeof createWriteStream>,
  chunk: Uint8Array,
): Promise<void> {
  if (stream.write(chunk)) return
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      stream.off('error', onError)
      resolve()
    }
    const onError = (error: Error) => {
      stream.off('drain', onDrain)
      reject(error)
    }
    stream.once('drain', onDrain)
    stream.once('error', onError)
  })
}

async function closeWriteStream(stream: ReturnType<typeof createWriteStream>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.once('error', reject)
    stream.end(() => {
      stream.off('error', reject)
      resolve()
    })
  })
}

function isSignalAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

async function streamToPartFile(options: {
  partPath: string
  update: AvailableProjectUpdate
  fetchImpl: typeof fetch
  signal?: AbortSignal | undefined
  onProgress?: ((progress: DesktopUpdateDownloadProgress) => void) | undefined
}): Promise<{ receivedBytes: number; sha256: string }> {
  const { partPath, update, fetchImpl, signal, onProgress } = options
  const response = await fetchTrustedGitHubResource(update.downloadUrl, fetchImpl, signal)
  if (response.body === null) throw new Error('安装包响应内容为空。')
  const headerLength = Number(response.headers.get('content-length'))
  const totalBytes =
    Number.isSafeInteger(headerLength) && headerLength > 0 ? headerLength : update.assetSize
  if (totalBytes > MAX_INSTALLER_BYTES) {
    await response.body.cancel()
    throw new Error('安装包大小超出安全限制。')
  }
  const hash = createHash('sha256')
  const reader = response.body.getReader()
  const stream = createWriteStream(partPath, { mode: 0o600 })
  let receivedBytes = 0
  let lastProgressAt = 0
  let streamFailed = false
  const onAbort = () => {
    reader.cancel(signal?.reason).catch(() => {})
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (isSignalAborted(signal)) {
      throw new DOMException('更新下载已取消', 'AbortError')
    }
    onProgress?.({ receivedBytes: 0, totalBytes })
    /* oxlint-disable no-await-in-loop -- 必须按序消费流分片并同步计算校验和。 */
    while (true) {
      const next = await reader.read()
      if (isSignalAborted(signal)) {
        throw new DOMException('更新下载已取消', 'AbortError')
      }
      if (next.done) break
      const chunk = next.value
      receivedBytes += chunk.byteLength
      if (receivedBytes > MAX_INSTALLER_BYTES) {
        await reader.cancel()
        throw new Error('安装包下载大小超出安全限制。')
      }
      hash.update(chunk)
      await writeChunkToStream(stream, chunk)
      const now = Date.now()
      if (now - lastProgressAt >= PROGRESS_EMIT_INTERVAL_MS) {
        lastProgressAt = now
        onProgress?.({ receivedBytes, totalBytes })
      }
    }
    /* oxlint-enable no-await-in-loop */
    onProgress?.({ receivedBytes, totalBytes })
    await closeWriteStream(stream)
  } catch (error) {
    streamFailed = true
    reader.cancel().catch(() => {})
    stream.destroy()
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
    if (streamFailed) await rm(partPath, { force: true }).catch(() => {})
  }
  return { receivedBytes, sha256: hash.digest('hex') }
}

async function cleanupStaleInstallerFiles(
  destinationDirectory: string,
  keepFileName: string,
): Promise<void> {
  try {
    const entries = await readdir(destinationDirectory, { withFileTypes: true })
    await Promise.all(
      entries
        .filter(
          entry =>
            entry.isFile() &&
            entry.name !== keepFileName &&
            (INSTALLER_CACHE_FILE_PATTERN.test(entry.name) || entry.name.endsWith('.part')),
        )
        .map(entry => rm(join(destinationDirectory, entry.name), { force: true }).catch(() => {})),
    )
  } catch {
    // 清理旧缓存失败不影响本次更新就绪状态。
  }
}

async function renameWithRetry(sourcePath: string, targetPath: string): Promise<void> {
  const transientCodes = new Set(['EACCES', 'EBUSY', 'EPERM'])
  /* oxlint-disable no-await-in-loop -- Windows 杀软短时锁定新写入文件，需有界退避重试 rename。 */
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rename(sourcePath, targetPath)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (attempt === 3 || code === undefined || !transientCodes.has(code)) throw error
      await new Promise(resolve => {
        setTimeout(resolve, (attempt + 1) * 100)
      })
    }
  }
  /* oxlint-enable no-await-in-loop */
}

/**
 * 将匹配的 GitHub Release 安装包流式下载到 `destinationDirectory`，校验字节大小及 `SHA256SUMS.txt`（若提供）。
 * 若目标目录已有同版本且校验通过的缓存文件，将直接复用而不重复下载；取消或失败时自动清理 `.part` 临时文件。
 * @throws 下载源不受信任、网络错误、大小不符、校验失败或被 `signal` 中止时抛出异常。
 */
export async function downloadProjectUpdate(
  options: ProjectUpdateDownloadOptions,
): Promise<DownloadedProjectUpdate> {
  const { update, destinationDirectory, fetchImpl = fetch, signal, onPhase, onProgress } = options
  assertSafeUpdateDescriptor(update)
  await mkdir(destinationDirectory, { recursive: true })
  const finalPath = join(destinationDirectory, update.assetName)

  const cached = await tryReuseCachedInstaller({
    finalPath,
    update,
    fetchImpl,
    signal,
    onPhase,
  })
  if (cached !== undefined) {
    await cleanupStaleInstallerFiles(destinationDirectory, update.assetName)
    return cached
  }

  const partPath = join(destinationDirectory, `${update.assetName}.${randomUUID()}.part`)
  onPhase?.('downloading')
  try {
    const { receivedBytes, sha256 } = await streamToPartFile({
      partPath,
      update,
      fetchImpl,
      signal,
      onProgress,
    })
    if (receivedBytes !== update.assetSize) {
      throw new Error('下载的安装包大小与发行清单不一致，请重试。')
    }
    if (update.checksumUrl !== undefined) {
      onPhase?.('verifying')
      const expectedSha256 = await fetchExpectedSha256(
        update.checksumUrl,
        update.assetName,
        fetchImpl,
        signal,
      )
      if (sha256 !== expectedSha256) {
        throw new Error('安装包 SHA-256 校验未通过，文件可能已损坏。')
      }
    }
    await renameWithRetry(partPath, finalPath)
  } catch (error) {
    await rm(partPath, { force: true }).catch(() => {})
    throw error
  }
  await cleanupStaleInstallerFiles(destinationDirectory, update.assetName)
  return {
    filePath: finalPath,
    fileName: update.assetName,
    totalBytes: update.assetSize,
    reusedCache: false,
  }
}
