/**
 * 连接凭据本地主密钥管理（运行在 Electron 主进程）：
 * 在私有目录中以受限权限（macOS/POSIX 为 0700/0600，Windows 为当前用户与 SYSTEM 独占 DACL）
 * 原子生成并读取 32 字节主密钥，同时提供与 `credential-envelope` 兼容的 AES-256-GCM 密钥包装器。
 * 临时密钥文件在发布或异常时通过 `finally` 清理；调用方须负责在使用完毕后将返回的主密钥 Buffer 抹零。
 */
import { execFile } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, link, lstat, mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { SystemSecretStorage } from './credential-envelope.ts'

const runProcess = promisify(execFile)

const KEY_FILENAME = 'secret.key'
const MASTER_KEY_BYTES = 32
const MAX_KEY_FILE_BYTES = 256
const BASE64URL_32_BYTES_PATTERN = /^[A-Za-z0-9_-]{43}$/u

const WRAP_CIPHER = 'aes-256-gcm'
const WRAP_NONCE_BYTES = 12
const WRAP_TAG_BYTES = 16
const WRAP_MIN_BYTES = WRAP_NONCE_BYTES + WRAP_TAG_BYTES
const WRAP_AAD = Buffer.from('mydsh-local-master-key:v1', 'utf8')

const WIN_RENAME_MAX_ATTEMPTS = 8
const WIN_RETRYABLE_ERRNOS = new Set(['EACCES', 'EBUSY', 'EPERM'])
const WIN_ACL_TIMEOUT_MS = 45_000

const inflightKeyInits = new Map<string, Promise<void>>()

// Windows 下借助 Win32 SetNamedSecurityInfoW 直接写入受保护 DACL 与中完整性标签，避免继承宽松权限。
const WINDOWS_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class MydshSecretAcl {
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint rev, out IntPtr sd, IntPtr size);
  [DllImport("advapi32.dll", SetLastError=true)]
  public static extern bool GetSecurityDescriptorDacl(IntPtr sd, out bool present, out IntPtr dacl, out bool defaulted);
  [DllImport("advapi32.dll", SetLastError=true)]
  public static extern bool GetSecurityDescriptorSacl(IntPtr sd, out bool present, out IntPtr sacl, out bool defaulted);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
  public static extern uint SetNamedSecurityInfoW(string name, int objType, uint secInfo, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
  [DllImport("kernel32.dll")]
  public static extern IntPtr LocalFree(IntPtr hMem);
  public static uint Apply(string path, string sddl) {
    IntPtr sd;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero)) {
      return (uint)Marshal.GetLastWin32Error();
    }
    try {
      bool dp, dd, sp, sd2;
      IntPtr dacl, sacl;
      if (!GetSecurityDescriptorDacl(sd, out dp, out dacl, out dd) ||
          !GetSecurityDescriptorSacl(sd, out sp, out sacl, out sd2)) {
        return (uint)Marshal.GetLastWin32Error();
      }
      return SetNamedSecurityInfoW(path, 1, 0x00000004u | 0x80000000u | 0x00000010u, IntPtr.Zero, IntPtr.Zero, dacl, sacl);
    } finally {
      LocalFree(sd);
    }
  }
}
"@
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function Format-LongPath([string] $path) {
  $full = [IO.Path]::GetFullPath($path)
  if ($full.StartsWith('\\?\')) { return $full }
  if ($full.Length -ge 240 -and $full -match '^[A-Za-z]:\\') { return '\\?\' + $full }
  return $full
}
function Protect-MydshSecretEntry([string] $path) {
  $entry = Get-Item -LiteralPath $path -Force
  if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw '本地密钥路径不能包含重解析点' }
  $sddl = if ($entry.PSIsContainer) {
    "D:P(A;OICI;FA;;;$sid)(A;OICI;FA;;;SY)S:(ML;OICI;NRNW;;;ME)"
  } else {
    "D:P(A;;FA;;;$sid)(A;;FA;;;SY)S:(ML;;NRNW;;;ME)"
  }
  $status = [MydshSecretAcl]::Apply((Format-LongPath $path), $sddl)
  if ($status -ne 0) { throw "设置本地主密钥安全描述符失败（Win32 $status）" }
  if ($entry.PSIsContainer) {
    foreach ($child in Get-ChildItem -LiteralPath $path -Force) { Protect-MydshSecretEntry $child.FullName }
  }
}
Protect-MydshSecretEntry $env:MYDSH_SECRET_PATH
`

function errnoCodeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? ''
}

function delayMs(ms: number): Promise<void> {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms))
}

async function renameWithBackoff(source: string, destination: string, attempt = 0): Promise<void> {
  try {
    await rename(source, destination)
  } catch (error) {
    const retryable =
      process.platform === 'win32' &&
      attempt < WIN_RENAME_MAX_ATTEMPTS &&
      WIN_RETRYABLE_ERRNOS.has(errnoCodeOf(error))
    if (!retryable) throw error
    // Windows 杀毒软件短暂占用临时文件时以指数退避重试重命名，避免误报失败。
    await delayMs(Math.min(20 * 2 ** attempt, 200))
    await renameWithBackoff(source, destination, attempt + 1)
  }
}

async function enforceWindowsAcl(targetPath: string): Promise<void> {
  if (process.platform !== 'win32') return
  const powershell = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  )
  const encodedScript = Buffer.from(WINDOWS_ACL_SCRIPT, 'utf16le').toString('base64')
  try {
    await runProcess(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedScript],
      {
        windowsHide: true,
        timeout: WIN_ACL_TIMEOUT_MS,
        env: { ...process.env, MYDSH_SECRET_PATH: targetPath },
      },
    )
  } catch (cause) {
    throw new Error('无法设置本地主密钥保护权限，凭据操作已中止', { cause })
  }
}

function decodeMasterKeyLine(rawText: string): Buffer {
  const trimmed = rawText.trim()
  if (!BASE64URL_32_BYTES_PATTERN.test(trimmed)) {
    throw new Error('本地主密钥文件格式损坏，已保留原文件；请检查后恢复')
  }
  const key = Buffer.from(trimmed, 'base64url')
  if (key.length !== MASTER_KEY_BYTES || key.toString('base64url') !== trimmed) {
    key.fill(0)
    throw new Error('本地主密钥文件格式损坏，已保留原文件；请检查后恢复')
  }
  return key
}

async function assertRegularKeyDirectory(directory: string, repairMode: boolean): Promise<void> {
  const dirInfo = await lstat(directory)
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error('本地主密钥目录必须是普通目录，不能使用符号链接')
  }
  if (repairMode && process.platform !== 'win32' && (dirInfo.mode & 0o077) !== 0) {
    await chmod(directory, 0o700)
  }
}

async function openKeyFileNoFollow(keyPath: string): Promise<FileHandle> {
  // Windows 不支持 O_NOFOLLOW，打开前必须先用 lstat 拦截符号链接或目录联接。
  const linkInfo = await lstat(keyPath)
  if (linkInfo.isSymbolicLink()) {
    throw new Error('本地主密钥文件不能使用符号链接')
  }
  if (!linkInfo.isFile()) {
    throw new Error('本地主密钥路径必须是普通文件')
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
  try {
    return await open(keyPath, flags)
  } catch (error) {
    const code = errnoCodeOf(error)
    if (code === 'ENOENT') throw error
    if (code === 'ELOOP') throw new Error('本地主密钥文件不能使用符号链接', { cause: error })
    throw new Error('本地主密钥文件无法读取，原文件已保留', { cause: error })
  }
}

async function loadExistingMasterKey(directory: string, keyPath: string): Promise<Buffer> {
  await assertRegularKeyDirectory(directory, true)
  const handle = await openKeyFileNoFollow(keyPath)
  try {
    const fileInfo = await handle.stat()
    if (!fileInfo.isFile()) {
      throw new Error('本地主密钥路径必须是普通文件')
    }
    if (fileInfo.size > MAX_KEY_FILE_BYTES) {
      throw new Error('本地主密钥文件格式损坏，已保留原文件；请检查后恢复')
    }
    if (process.platform !== 'win32' && (fileInfo.mode & 0o777) !== 0o600) {
      await handle.chmod(0o600)
    }
    const content = await handle.readFile({ encoding: 'utf8' })
    return decodeMasterKeyLine(content)
  } finally {
    await handle.close()
  }
}

async function publishTempKeyFile(tempPath: string, keyPath: string): Promise<boolean> {
  if (process.platform !== 'win32') {
    try {
      // POSIX 下以 hard link 原子发布并拒绝覆盖既有 secret.key，避免并发写穿。
      await link(tempPath, keyPath)
      return true
    } catch (error) {
      if (errnoCodeOf(error) === 'EEXIST') return false
      throw error
    }
  }
  try {
    await lstat(keyPath)
    return false
  } catch (error) {
    if (errnoCodeOf(error) !== 'ENOENT') throw error
    await renameWithBackoff(tempPath, keyPath)
    return true
  }
}

async function writeTempKeyFile(tempPath: string, encodedLine: string): Promise<void> {
  const createFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
  const handle = await open(tempPath, createFlags, 0o600)
  try {
    await handle.writeFile(encodedLine, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function initializeMasterKeyAtomically(directory: string, keyPath: string): Promise<void> {
  await protectLocalKeyDirectory(directory)
  const generated = randomBytes(MASTER_KEY_BYTES)
  const encodedLine = `${generated.toString('base64url')}\n`
  const tempPath = join(directory, `.secret.key.${randomBytes(8).toString('hex')}.tmp`)
  try {
    await writeTempKeyFile(tempPath, encodedLine)
    await enforceWindowsAcl(tempPath)
    const publishedByUs = await publishTempKeyFile(tempPath, keyPath)
    if (publishedByUs) {
      const verified = await loadExistingMasterKey(directory, keyPath)
      try {
        if (Buffer.compare(verified, generated) !== 0) {
          throw new Error('本地主密钥回读校验不一致，已停止凭据保存')
        }
      } finally {
        verified.fill(0)
      }
    }
  } finally {
    generated.fill(0)
    await unlink(tempPath).catch(() => {})
  }
}

function lockKeyForDirectory(directory: string): string {
  const normalized = resolve(directory)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

async function ensureSingleflightCreation(
  directory: string,
  keyPath: string,
  lockKey: string,
): Promise<void> {
  let pending = inflightKeyInits.get(lockKey)
  if (!pending) {
    pending = initializeMasterKeyAtomically(directory, keyPath).finally(() => {
      inflightKeyInits.delete(lockKey)
    })
    inflightKeyInits.set(lockKey, pending)
  }
  await pending
}

/**
 * 创建并锁定存放本地主密钥的私有目录（POSIX 0700，Windows 受保护 DACL）。
 * @throws 目标路径指向符号链接或非普通目录，或 Windows 权限设置失败时抛出。
 */
export async function protectLocalKeyDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await assertRegularKeyDirectory(directory, false)
  if (process.platform !== 'win32') await chmod(directory, 0o700)
  await enforceWindowsAcl(directory)
}

/**
 * 读取或按需原子初始化 32 字节本地连接主密钥；只读读取（`allowCreate=false`）绝不会新建密钥。
 * 并发调用时共享初始化过程，但每个调用方获得独立读取的新 `Buffer`，调用方使用后须主动 `fill(0)`。
 * @throws 密钥损坏、路径为符号链接、读取失败或不允许创建且文件缺失时抛出。
 */
export async function resolveLocalMasterKey(
  directory: string,
  allowCreate: boolean,
): Promise<Buffer> {
  const keyPath = join(directory, KEY_FILENAME)
  const lockKey = lockKeyForDirectory(directory)
  const existingInit = inflightKeyInits.get(lockKey)
  if (existingInit) await existingInit.catch(() => {})
  try {
    return await loadExistingMasterKey(directory, keyPath)
  } catch (error) {
    if (errnoCodeOf(error) !== 'ENOENT') throw error
    if (!allowCreate) {
      throw new Error('本地主密钥文件不存在，无法解密已保存凭据', { cause: error })
    }
  }
  await ensureSingleflightCreation(directory, keyPath, lockKey)
  return loadExistingMasterKey(directory, keyPath)
}

/**
 * 将 32 字节本地主密钥包装为兼容 `credential-envelope` 的 `SystemSecretStorage` 适配器。
 * 解密过程中产生的中间明文 Buffer 会在返回前主动抹零；调用方仍需负责擦除传入的 `masterKey`。
 * @throws `masterKey` 长度不为 32 字节时抛出。
 */
export function createLocalKeyStorage(masterKey: Buffer): SystemSecretStorage {
  if (masterKey.length !== MASTER_KEY_BYTES) {
    throw new Error('本地主密钥长度必须是 32 字节')
  }
  return {
    protection: 'local-key-file',
    isEncryptionAvailable: () => true,
    encryptString(value: string): Buffer {
      const nonce = randomBytes(WRAP_NONCE_BYTES)
      const cipher = createCipheriv(WRAP_CIPHER, masterKey, nonce, {
        authTagLength: WRAP_TAG_BYTES,
      })
      cipher.setAAD(WRAP_AAD)
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext])
    },
    decryptString(value: Buffer): string {
      if (!Buffer.isBuffer(value) || value.length < WRAP_MIN_BYTES) {
        throw new Error('本地主密钥密文损坏')
      }
      const nonce = value.subarray(0, WRAP_NONCE_BYTES)
      const tag = value.subarray(WRAP_NONCE_BYTES, WRAP_MIN_BYTES)
      const ciphertext = value.subarray(WRAP_MIN_BYTES)
      const decipher = createDecipheriv(WRAP_CIPHER, masterKey, nonce, {
        authTagLength: WRAP_TAG_BYTES,
      })
      decipher.setAAD(WRAP_AAD)
      decipher.setAuthTag(tag)
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(plaintext)
      } finally {
        plaintext.fill(0)
      }
    },
  }
}
