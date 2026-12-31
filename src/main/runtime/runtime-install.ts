/**
 * 离线核心就地准备与用户数据目录守卫。
 * 运行在 Electron 主进程；校验随应用交付的核心清单、平台架构与数据格式门禁，
 * 初始化 `~/.mydsh` 用户子目录，并在升级后清理历史遗留的 `~/.mydsh/runtime/<旧版本>` 副本。
 * 调用方须先取得单实例锁，并在本模块返回后启动 `utilityProcess`；不持有常驻句柄。
 */

import { createHash, randomUUID } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { renameWithRetry as rename } from '../../runtime/filesystem/file-operations.ts'
import type {
  RuntimeBundleFile,
  RuntimeBundleManifest,
  RuntimeInstallProgress,
} from '../../shared/runtime-install.ts'
import { isRecord } from '../../shared/validation.ts'

const requireModule = createRequire(import.meta.url)
// Electron 主进程的 node:fs 会将 .asar 透明映射为虚拟目录；核对物理归档文件需走 original-fs，纯 Node 测试回退 node:fs。
const physicalFs: typeof nodeFs = process.versions.electron
  ? (requireModule('original-fs') as typeof nodeFs)
  : nodeFs
const {
  createReadStream: createPhysicalReadStream,
  promises: { lstat: lstatPhysical, readFile: readPhysicalFile, readdir: readdirPhysical },
} = physicalFs

const INSTALL_RECEIPT = '.mydsh-install.json'
const MANIFEST_FILENAME = 'manifest.json'
const TRASH_PREFIX = '.trash-'
const STAGING_PREFIX = '.install-'
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const SHA256_PATTERN = /^[a-f0-9]{64}$/u
const WINDOWS_FORBIDDEN_CHARS = /[<>:"|?*]/u
const WINDOWS_TRAILING_CHAR = /[. ]$/u
const WINDOWS_RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu
const SMALL_FILE_HASH_THRESHOLD = 4 * 1024 * 1024
const HASH_CONCURRENCY = 16
const SUPPORTED_PLATFORMS = new Set(['darwin', 'win32', 'linux'])
const SUPPORTED_ARCHES = new Set(['arm64', 'x64'])
const USER_SUBDIRECTORIES = ['plugins', 'data', 'config', 'conversions', 'cache'] as const

/** 就地准备运行核心的调用参数。 */
export interface RuntimeInstallOptions {
  /** 包含 `manifest.json` 与 `runtime.asar`（或测试夹具 `payload/`）的应用资源目录。 */
  bundleDirectory: string
  mydshHome?: string
  /** 显式启用时逐文件核对物理文件 SHA-256；常规桌面启动默认仅做快速结构与字节大小校验。 */
  verifyIntegrity?: boolean
  signal?: AbortSignal
  onProgress?: (progress: RuntimeInstallProgress) => void
}

/** 已通过校验、可直接由 `utilityProcess.fork` 就地加载的核心描述。 */
export interface InstalledRuntime {
  mydshHome: string
  runtimeDirectory: string
  entryPath: string
  manifest: RuntimeBundleManifest
  /** 就地运行模式下不再向用户目录复制核心文件，恒为 `false`。 */
  installed: boolean
}

function isValidBundlePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (
    value.includes('\\') ||
    value.includes('\0') ||
    isAbsolute(value) ||
    value === INSTALL_RECEIPT
  ) {
    return false
  }
  return value
    .split('/')
    .every(
      segment =>
        segment !== '' &&
        segment !== '.' &&
        segment !== '..' &&
        !WINDOWS_FORBIDDEN_CHARS.test(segment) &&
        !WINDOWS_TRAILING_CHAR.test(segment) &&
        !WINDOWS_RESERVED_DEVICE.test(segment),
    )
}

function parseFileEntries(
  rawFiles: Record<string, unknown>,
  platform: unknown,
): Record<string, RuntimeBundleFile> {
  const files: Record<string, RuntimeBundleFile> = Object.create(null) as Record<
    string,
    RuntimeBundleFile
  >
  const seenLowerCase = new Set<string>()
  for (const [relativePath, descriptor] of Object.entries(rawFiles)) {
    const folded = relativePath.toLowerCase()
    if (platform === 'win32' && seenLowerCase.has(folded)) {
      throw new Error(`Windows 核心路径存在大小写冲突：${relativePath}`)
    }
    seenLowerCase.add(folded)
    if (
      !isValidBundlePath(relativePath) ||
      !isRecord(descriptor) ||
      typeof descriptor.sha256 !== 'string' ||
      !SHA256_PATTERN.test(descriptor.sha256) ||
      !Number.isSafeInteger(descriptor.size) ||
      Number(descriptor.size) < 0 ||
      (descriptor.executable !== undefined && typeof descriptor.executable !== 'boolean')
    ) {
      throw new Error(`核心安装清单包含无效文件：${relativePath}`)
    }
    files[relativePath] = {
      sha256: descriptor.sha256,
      size: Number(descriptor.size),
      ...(descriptor.executable === undefined ? {} : { executable: descriptor.executable }),
    }
  }
  return files
}

function hasValidManifestEnvelope(value: Record<string, unknown>): boolean {
  const hasPlatform = value.platform !== undefined
  const hasArch = value.arch !== undefined
  if (hasPlatform !== hasArch) return false
  if (hasPlatform && !SUPPORTED_PLATFORMS.has(String(value.platform))) return false
  if (hasArch && !SUPPORTED_ARCHES.has(String(value.arch))) return false
  return (
    value.schemaVersion === 1 &&
    value.apiVersion === 1 &&
    typeof value.version === 'string' &&
    VERSION_PATTERN.test(value.version) &&
    isValidBundlePath(value.entry) &&
    (value.archive === undefined || isValidBundlePath(value.archive)) &&
    Number.isSafeInteger(value.dataSchemaVersion) &&
    Number(value.dataSchemaVersion) >= 1 &&
    isRecord(value.files)
  )
}

/**
 * 解析并严格校验核心资源清单，拒绝路径穿越、Windows 设备名及大小写冲突。
 * @throws 清单版本、平台字段、入口或文件记录不合法时抛出中文错误。
 */
export function parseRuntimeBundleManifest(value: unknown): RuntimeBundleManifest {
  if (!isRecord(value) || !hasValidManifestEnvelope(value)) {
    throw new Error('核心安装清单格式不正确或版本不受支持。')
  }
  const files = parseFileEntries(value.files as Record<string, unknown>, value.platform)
  const archive = value.archive as string | undefined
  const entry = value.entry as string
  if (archive !== undefined) {
    if (files[archive] === undefined) throw new Error('核心安装清单缺少归档文件记录。')
  } else if (files[entry] === undefined) {
    throw new Error('核心安装清单缺少启动入口。')
  }
  return {
    schemaVersion: 1,
    ...(value.platform === undefined
      ? {}
      : { platform: value.platform as string, arch: value.arch as string }),
    version: value.version as string,
    apiVersion: 1,
    ...(archive === undefined ? {} : { archive }),
    entry,
    dataSchemaVersion: Number(value.dataSchemaVersion),
    files,
  }
}

/**
 * 解析 MyDSH 用户数据根目录，要求显式覆盖或环境变量必须是绝对路径。
 * @throws 当提供相对路径时抛出中文错误。
 */
export function resolveMydshHome(override?: string): string {
  const candidate = override ?? process.env.MYDSH_HOME ?? join(homedir(), '.mydsh')
  if (!isAbsolute(candidate)) throw new Error('MYDSH_HOME 必须是绝对路径。')
  return resolve(candidate)
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('核心安装已取消。', { cause: signal.reason })
}

function runSequential<T>(items: readonly T[], visitor: (item: T) => Promise<void>): Promise<void> {
  return items.reduce<Promise<void>>(
    (chain, item) => chain.then(() => visitor(item)),
    Promise.resolve(),
  )
}

async function isRealDirectory(targetPath: string): Promise<boolean> {
  try {
    const info = await lstat(targetPath)
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`核心路径必须是实际目录：${targetPath}`)
    }
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function ensurePrivateDirectory(targetPath: string): Promise<void> {
  await mkdir(targetPath, { recursive: true, mode: 0o700 })
  await isRealDirectory(targetPath)
}

async function computeFileSha256(
  filePath: string,
  byteSize: number,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash('sha256')
  if (byteSize <= SMALL_FILE_HASH_THRESHOLD) {
    const bytes = await readPhysicalFile(filePath, signal ? { signal } : {})
    throwIfCancelled(signal)
    return hash.update(bytes).digest('hex')
  }
  const stream = createPhysicalReadStream(filePath, signal ? { signal } : {})
  try {
    for await (const chunk of stream) {
      throwIfCancelled(signal)
      hash.update(chunk)
    }
  } finally {
    stream.destroy()
  }
  return hash.digest('hex')
}

async function runBoundedPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0
  let hasFailed = false
  let firstError: unknown

  const nextTask = async (): Promise<void> => {
    if (hasFailed || cursor >= items.length) return
    const item = items[cursor]!
    cursor += 1
    try {
      await worker(item)
    } catch (error) {
      hasFailed = true
      firstError ??= error
      return
    }
    return nextTask()
  }

  const workerCount = Math.min(concurrency, items.length)
  await Promise.all(Array.from({ length: workerCount }, () => nextTask()))
  if (hasFailed) throw firstError
}

async function collectVerifiedTreePaths(options: {
  readonly rootDirectory: string
  readonly manifest: RuntimeBundleManifest
  readonly ignoreRootManifest: boolean
  readonly signal?: AbortSignal
}): Promise<readonly string[]> {
  const { rootDirectory, manifest, ignoreRootManifest, signal } = options
  const remaining = new Set(Object.keys(manifest.files))
  const discovered: string[] = []

  const walk = async (relativeDirectory: string): Promise<void> => {
    throwIfCancelled(signal)
    const entries = await readdirPhysical(join(rootDirectory, relativeDirectory), {
      withFileTypes: true,
    })
    await runSequential(entries, async entry => {
      const entryPath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) throw new Error(`核心文件不能使用符号链接：${entryPath}`)
      if (entry.isDirectory()) {
        await walk(entryPath)
        return
      }
      if (!entry.isFile()) {
        throw new Error(`核心目录包含不支持的文件类型：${entryPath}`)
      }
      if (ignoreRootManifest && entryPath === MANIFEST_FILENAME) return
      if (manifest.files[entryPath] === undefined) {
        throw new Error(`核心目录存在清单外的文件：${entryPath}`)
      }
      discovered.push(entryPath)
      remaining.delete(entryPath)
    })
  }

  await walk('')
  if (remaining.size > 0) {
    throw new Error(`核心目录缺少文件：${String(remaining.values().next().value)}`)
  }
  return discovered
}

async function verifyFullPhysicalTree(options: {
  readonly rootDirectory: string
  readonly manifest: RuntimeBundleManifest
  readonly ignoreRootManifest: boolean
  readonly signal?: AbortSignal
  readonly onVerified?: (completed: number) => void
}): Promise<void> {
  const { rootDirectory, manifest, signal, onVerified } = options
  const filePaths = await collectVerifiedTreePaths(options)
  let verifiedCount = 0

  await runBoundedPool(filePaths, HASH_CONCURRENCY, async relativePath => {
    throwIfCancelled(signal)
    const absolutePath = join(rootDirectory, relativePath)
    const expected = manifest.files[relativePath]!
    const info = await lstatPhysical(absolutePath)
    const needsExecutable = process.platform !== 'win32' && expected.executable === true
    const hasExecutableBit = (info.mode & 0o111) !== 0
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size !== expected.size ||
      (needsExecutable && !hasExecutableBit) ||
      (await computeFileSha256(absolutePath, info.size, signal)) !== expected.sha256
    ) {
      throw new Error(`核心文件完整性校验失败：${relativePath}`)
    }
    verifiedCount += 1
    onVerified?.(verifiedCount)
  })
}

async function verifyFastEntryPresence(
  bundleDirectory: string,
  manifest: RuntimeBundleManifest,
): Promise<void> {
  await isRealDirectory(bundleDirectory)
  const targetKey = manifest.archive ?? manifest.entry
  const baseDirectory =
    manifest.archive === undefined ? join(bundleDirectory, 'payload') : bundleDirectory
  if (manifest.archive === undefined) await isRealDirectory(baseDirectory)

  const expected = manifest.files[targetKey]!
  const info = await lstatPhysical(join(baseDirectory, targetKey))
  if (!info.isFile() || info.isSymbolicLink() || info.size !== expected.size) {
    throw new Error(`核心文件完整性校验失败：${targetKey}`)
  }
}

async function verifyDataFormatVersion(mydshHome: string, expectedVersion: number): Promise<void> {
  let rawText: string
  try {
    rawText = await readFile(join(mydshHome, 'data', 'format.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const parsed: unknown = JSON.parse(rawText)
  if (!isRecord(parsed) || !Number.isSafeInteger(parsed.schemaVersion)) {
    throw new Error('MyDSH 数据格式标记无效。')
  }
  if (parsed.schemaVersion !== expectedVersion) {
    throw new Error(
      `MyDSH 数据格式为 ${String(parsed.schemaVersion)}，此核心仅支持 ${String(expectedVersion)}。请使用匹配的应用版本。`,
    )
  }
}

async function initializeUserHome(mydshHome: string, schemaVersion: number): Promise<void> {
  await ensurePrivateDirectory(mydshHome)
  await Promise.all(USER_SUBDIRECTORIES.map(name => ensurePrivateDirectory(join(mydshHome, name))))
  const markerPath = join(mydshHome, 'data', 'format.json')
  const markerExists = await lstat(markerPath).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false
      throw error
    },
  )
  if (!markerExists) {
    const tempPath = join(mydshHome, 'data', `.format-${randomUUID()}`)
    try {
      await writeFile(tempPath, `${JSON.stringify({ schemaVersion })}\n`, {
        flag: 'wx',
        mode: 0o600,
      })
      await rename(tempPath, markerPath)
    } finally {
      await rm(tempPath, { force: true })
    }
  }
  await verifyDataFormatVersion(mydshHome, schemaVersion)
}

async function pruneSingleRuntimeEntry(options: {
  readonly runtimeRoot: string
  readonly entryName: string
  readonly keepVersion: string
  readonly pruned: string[]
  readonly signal?: AbortSignal
}): Promise<void> {
  const { runtimeRoot, entryName, keepVersion, pruned, signal } = options
  throwIfCancelled(signal)
  if (entryName === keepVersion) return
  const targetPath = join(runtimeRoot, entryName)
  if (entryName.startsWith(TRASH_PREFIX) || entryName.startsWith(STAGING_PREFIX)) {
    await rm(targetPath, { recursive: true, force: true }).catch(() => undefined)
    return
  }
  if (entryName.startsWith('.')) return
  const hasReceipt = await lstat(join(targetPath, INSTALL_RECEIPT)).then(
    info => info.isFile() && !info.isSymbolicLink(),
    () => false,
  )
  if (!hasReceipt) return
  const trashedPath = join(runtimeRoot, `${TRASH_PREFIX}${entryName}`)
  try {
    // 先原子改名为待删目录再递归移除，防止中途失败留下半损坏的旧版副本。
    await rename(targetPath, trashedPath)
    await rm(trashedPath, { recursive: true, force: true })
    pruned.push(entryName)
  } catch {
    console.warn(`旧版本核心残留暂无法清理，下次启动继续收尾：${entryName}`)
  }
}

/**
 * 清理旧版本安装器在 `~/.mydsh/runtime` 下遗留的带回执核心副本与待删暂存目录。
 * 无 `.mydsh-install.json` 回执的用户自建目录原样保留；若目录最终腾空则移除空壳 `runtime/`。
 * @throws 清理期间收到取消信号时抛出中文错误。
 */
export async function pruneStaleRuntimes(
  runtimeRoot: string,
  keepVersion = '',
  signal?: AbortSignal,
): Promise<readonly string[]> {
  if (!(await isRealDirectory(runtimeRoot))) return []
  const entries = await readdir(runtimeRoot, { withFileTypes: true })
  const directories = entries.filter(entry => entry.isDirectory())
  const pruned: string[] = []
  await runSequential(directories, entry =>
    pruneSingleRuntimeEntry({
      runtimeRoot,
      entryName: entry.name,
      keepVersion,
      pruned,
      ...(signal === undefined ? {} : { signal }),
    }),
  )
  const remaining = await readdir(runtimeRoot).catch(() => ['keep'])
  if (remaining.length === 0) {
    await rm(runtimeRoot, { recursive: true, force: true }).catch(() => undefined)
  }
  return pruned
}

/**
 * 校验随包核心与本机架构匹配、核对用户数据格式门禁并准备 `~/.mydsh` 用户目录，返回就地只读运行入口。
 * 调用方必须先取得单实例锁；失败时保留现有用户数据不动。
 * @throws 平台/架构不匹配、数据格式版本不兼容、核心损坏或收到取消信号时抛出中文错误。
 */
export async function ensureRuntimeInstalled(
  options: RuntimeInstallOptions,
): Promise<InstalledRuntime> {
  const { bundleDirectory, signal, onProgress } = options
  throwIfCancelled(signal)

  const manifestText = await readFile(join(bundleDirectory, MANIFEST_FILENAME), 'utf8')
  const manifest = parseRuntimeBundleManifest(JSON.parse(manifestText))
  if (manifest.platform !== process.platform || manifest.arch !== process.arch) {
    throw new Error('核心安装包的平台或架构与此应用不匹配，请重新安装对应版本。')
  }

  const mydshHome = resolveMydshHome(options.mydshHome)
  const totalFiles = Object.keys(manifest.files).length
  onProgress?.({
    phase: 'checking',
    completed: 0,
    total: totalFiles,
    message: '正在检查 MyDSH 核心…',
  })

  await verifyDataFormatVersion(mydshHome, manifest.dataSchemaVersion)
  if (options.verifyIntegrity === true) {
    const rootDirectory =
      manifest.archive === undefined ? join(bundleDirectory, 'payload') : bundleDirectory
    await verifyFullPhysicalTree({
      rootDirectory,
      manifest,
      ignoreRootManifest: manifest.archive !== undefined,
      ...(signal === undefined ? {} : { signal }),
      onVerified: completed => {
        onProgress?.({
          phase: 'verifying',
          completed,
          total: totalFiles,
          message: '正在校验 MyDSH 核心…',
        })
      },
    })
  } else {
    await verifyFastEntryPresence(bundleDirectory, manifest)
  }

  throwIfCancelled(signal)
  await initializeUserHome(mydshHome, manifest.dataSchemaVersion)
  await pruneStaleRuntimes(join(mydshHome, 'runtime'), '', signal)

  const runtimeDirectory = join(bundleDirectory, manifest.archive ?? 'payload')
  onProgress?.({
    phase: 'ready',
    completed: totalFiles,
    total: totalFiles,
    message: 'MyDSH 核心已就绪。',
  })
  return {
    mydshHome,
    runtimeDirectory,
    entryPath: join(runtimeDirectory, manifest.entry),
    manifest,
    installed: false,
  }
}
