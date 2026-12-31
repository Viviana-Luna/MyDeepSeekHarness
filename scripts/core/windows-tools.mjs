/**
 * Windows 随包工具链准备模块：在 Windows 核心构建阶段按 `packages/runtime/windows-tools.json`
 * 锁定清单下载、校验 SHA-256 并安全解压 PowerShell 与 MinGit 到离线核心目录，
 * 拒绝越界路径、盘符绝对路径与符号链接条目；运行时完全离线读取已解压文件。
 * 运行在构建 Node 进程；下载缓存暂存文件在 `finally` 中自动清理。
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const LOCK_MANIFEST_URL = new URL('../../packages/runtime/windows-tools.json', import.meta.url)
const DOWNLOAD_TIMEOUT_MS = 300_000
const EXTRACT_TIMEOUT_MS = 120_000

const SAFE_EXTRACT_PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($env:MYDSH_TOOL_ARCHIVE)
try {
  $root = [IO.Path]::GetFullPath($env:MYDSH_TOOL_DESTINATION).TrimEnd('\') + '\'
  foreach ($entry in $archive.Entries) {
    $name = $entry.FullName.Replace('/', '\')
    $target = [IO.Path]::GetFullPath([IO.Path]::Combine($root, $name))
    if ([IO.Path]::IsPathRooted($name) -or $name.Contains(':') -or !$target.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or (($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000) {
      throw '工具压缩包包含越界路径或链接'
    }
  }
} finally { $archive.Dispose() }
[IO.Compression.ZipFile]::ExtractToDirectory($env:MYDSH_TOOL_ARCHIVE, $env:MYDSH_TOOL_DESTINATION)
`

function computeSha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function ensureCachedToolArchive(cacheDir, tool) {
  const archivePath = join(cacheDir, `${tool.sha256}.zip`)
  const cachedBytes = await readFile(archivePath).catch(() => undefined)
  if (cachedBytes !== undefined && computeSha256(cachedBytes) === tool.sha256) {
    return archivePath
  }

  console.log(`正在下载随包工具：${tool.id} ${tool.version}`)
  const response = await fetch(tool.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  if (!response.ok) {
    throw new Error(`工具下载失败：${tool.id}（${String(response.status)}）`)
  }
  const downloaded = Buffer.from(await response.arrayBuffer())
  if (computeSha256(downloaded) !== tool.sha256) {
    throw new Error(`工具下载摘要不匹配：${tool.id}`)
  }

  const pendingPath = `${archivePath}.${String(process.pid)}.tmp`
  try {
    await writeFile(pendingPath, downloaded, { flag: 'wx' })
    await rename(pendingPath, archivePath)
  } finally {
    await rm(pendingPath, { force: true })
  }
  return archivePath
}

async function extractToolArchiveSafely(archivePath, destinationDir) {
  await mkdir(dirname(destinationDir), { recursive: true })
  const powershellExe = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  )
  const encodedCommand = Buffer.from(SAFE_EXTRACT_PS_SCRIPT, 'utf16le').toString('base64')
  await execFileAsync(
    powershellExe,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand],
    {
      windowsHide: true,
      timeout: EXTRACT_TIMEOUT_MS,
      env: {
        ...process.env,
        MYDSH_TOOL_ARCHIVE: archivePath,
        MYDSH_TOOL_DESTINATION: destinationDir,
      },
    },
  )
}

async function verifyToolFiles(destinationDir, tool) {
  const checks = await Promise.all(
    [tool.executable, tool.license].map(entry => stat(join(destinationDir, entry))),
  )
  if (checks.some(info => !info.isFile())) {
    throw new Error(`随包工具缺少入口或许可证：${tool.id}`)
  }
}

async function installToolSequential(cacheDir, payloadDir, tools, index) {
  if (index >= tools.length) return
  const tool = tools[index]
  // 按顺序下载与解压各工具包，限制并发下载和解压时的内存与文件句柄峰值。
  const archivePath = await ensureCachedToolArchive(cacheDir, tool)
  const destinationDir = join(payloadDir, 'tools', tool.id)
  await extractToolArchiveSafely(archivePath, destinationDir)
  await verifyToolFiles(destinationDir, tool)
  await installToolSequential(cacheDir, payloadDir, tools, index + 1)
}

/**
 * 在 Windows 构建阶段准备离线核心所需的固定随包工具链（PowerShell 与 MinGit），
 * 解压至目标载荷的 `tools/` 目录并写入锁定清单 `tools/manifest.json`；非 Windows 平台直接跳过。
 * 会访问网络拉取未命中的缓存压缩包并在系统临时目录写入共享校验缓存。
 * @param {string} payload 离线核心目标根目录的绝对路径。
 * @returns {Promise<void>}
 * @throws 平台架构与锁定清单不符、下载失败、SHA-256 摘要不匹配、压缩包越界或缺少入口/许可证时抛出错误。
 */
export async function prepareWindowsTools(payload) {
  if (process.platform !== 'win32') return
  const lock = JSON.parse(await readFile(LOCK_MANIFEST_URL, 'utf8'))
  if (process.arch !== lock.arch) {
    throw new Error('Windows 首版仅支持 x64 构建')
  }
  const cacheDir = join(tmpdir(), 'mydsh-toolchain-cache')
  await mkdir(cacheDir, { recursive: true })
  await installToolSequential(cacheDir, payload, lock.tools, 0)
  await writeFile(join(payload, 'tools/manifest.json'), `${JSON.stringify(lock, null, 2)}\n`)
}
