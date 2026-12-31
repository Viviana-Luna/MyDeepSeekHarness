/**
 * 私有配置目录权限收敛模块：在后台 Runtime 启动阶段锁定 `~/.mydsh/config` 目录权限。
 * macOS / Linux 施加 `0700` 目录权限；Windows 优先通过 Koffi 直接调用 Win32 安全 API
 * 施加受保护 DACL（仅当前用户与 SYSTEM）与 Medium No-Read-Up 强制完整性标签，缺失 Koffi 时回退至 PowerShell。
 * 缓存模块级 FFI 函数表，不持有打开的系统句柄；单次调用分配的原生内存均在 `finally` 中释放。
 */
import { execFile } from 'node:child_process'
import { lstat, mkdir, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const localRequire = createRequire(import.meta.url)

const SE_FILE_OBJECT = 1
const TOKEN_QUERY = 0x0008
const TOKEN_USER_INFO_CLASS = 1
const SDDL_REVISION_1 = 1
const DACL_SECURITY_INFORMATION = 0x00000004
const LABEL_SECURITY_INFORMATION = 0x00000010
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000
const COMBINED_SECURITY_INFO =
  (DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION) >>>
  0
const WIN32_LONG_PATH_THRESHOLD = 240
const POWERSHELL_TIMEOUT_MS = 45_000

let cachedWin32Api

const POWERSHELL_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class MydshPrivateAcl {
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
function Protect-MydshEntry([string] $path) {
  $entry = Get-Item -LiteralPath $path -Force
  if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw '私有配置目录不能包含重解析点' }
  $sddl = if ($entry.PSIsContainer) {
    "D:P(A;OICI;FA;;;$sid)(A;OICI;FA;;;SY)S:(ML;OICI;NRNW;;;ME)"
  } else {
    "D:P(A;;FA;;;$sid)(A;;FA;;;SY)S:(ML;;NRNW;;;ME)"
  }
  $status = [MydshPrivateAcl]::Apply((Format-LongPath $path), $sddl)
  if ($status -ne 0) { throw "设置私有目录安全描述符失败（Win32 $status）" }
  if ($entry.PSIsContainer) {
    foreach ($child in Get-ChildItem -LiteralPath $path -Force) { Protect-MydshEntry $child.FullName }
  }
}
Protect-MydshEntry $env:MYDSH_PRIVATE_DIRECTORY
`

function toWindowsLongPath(targetPath) {
  const absolute = resolve(targetPath)
  if (absolute.startsWith('\\\\?\\')) return absolute
  if (absolute.length >= WIN32_LONG_PATH_THRESHOLD && /^[A-Za-z]:\\/u.test(absolute)) {
    return `\\\\?\\${absolute}`
  }
  return absolute
}

function buildEntrySddl(sid, isDirectory) {
  if (isDirectory) {
    return `D:P(A;OICI;FA;;;${sid})(A;OICI;FA;;;SY)S:(ML;OICI;NRNW;;;ME)`
  }
  return `D:P(A;;FA;;;${sid})(A;;FA;;;SY)S:(ML;;NRNW;;;ME)`
}

function tryLoadKoffi() {
  const candidates = [
    () => localRequire('koffi'),
    () => createRequire(new URL('../cli/cli-bridge/package.json', import.meta.url))('koffi'),
  ]
  for (const load of candidates) {
    try {
      return load()
    } catch {
      /* 未随包携带 koffi 时允许退回到内置 PowerShell 路径。 */
    }
  }
  return null
}

function resolveWin32SecurityApi() {
  if (cachedWin32Api !== undefined) return cachedWin32Api
  const koffi = tryLoadKoffi()
  if (!koffi) {
    cachedWin32Api = null
    return null
  }
  const kernel32 = koffi.load('kernel32.dll')
  const advapi32 = koffi.load('advapi32.dll')
  cachedWin32Api = {
    koffi,
    GetCurrentProcess: kernel32.func('void * GetCurrentProcess()'),
    CloseHandle: kernel32.func('bool CloseHandle(void *handle)'),
    LocalFree: kernel32.func('void * LocalFree(void *mem)'),
    OpenProcessToken: advapi32.func(
      'bool OpenProcessToken(void *proc, uint32 access, void **outToken)',
    ),
    GetTokenInformation: advapi32.func(
      'bool GetTokenInformation(void *token, uint32 infoClass, void *buf, uint32 len, uint32 *outLen)',
    ),
    ConvertSidToStringSidW: advapi32.func('bool ConvertSidToStringSidW(void *sid, void **outStr)'),
    ConvertStringSecurityDescriptorToSecurityDescriptorW: advapi32.func(
      'bool ConvertStringSecurityDescriptorToSecurityDescriptorW(str16 sddl, uint32 rev, void **outSd, void *outSize)',
    ),
    GetSecurityDescriptorDacl: advapi32.func(
      'bool GetSecurityDescriptorDacl(void *sd, int *outPresent, void **outDacl, int *outDefaulted)',
    ),
    GetSecurityDescriptorSacl: advapi32.func(
      'bool GetSecurityDescriptorSacl(void *sd, int *outPresent, void **outSacl, int *outDefaulted)',
    ),
    SetNamedSecurityInfoW: advapi32.func(
      'uint32 SetNamedSecurityInfoW(str16 name, int objType, uint32 secInfo, void *owner, void *group, void *dacl, void *sacl)',
    ),
  }
  return cachedWin32Api
}

function readCurrentUserSid(api) {
  const { koffi } = api
  const tokenSlot = koffi.alloc('void *', 1)
  const sizeSlot = koffi.alloc('uint32', 1)
  const sidStrSlot = koffi.alloc('void *', 1)
  let tokenHandle = null
  let tokenBuffer = null
  let sidStrPointer = null

  try {
    if (!api.OpenProcessToken(api.GetCurrentProcess(), TOKEN_QUERY, tokenSlot)) {
      throw new Error('OpenProcessToken 失败')
    }
    tokenHandle = koffi.decode(tokenSlot, 'void *')
    api.GetTokenInformation(tokenHandle, TOKEN_USER_INFO_CLASS, null, 0, sizeSlot)
    const bufferBytes = koffi.decode(sizeSlot, 'uint32')
    if (!bufferBytes) throw new Error('GetTokenInformation 未返回缓冲区长度')

    tokenBuffer = koffi.alloc('uint8', bufferBytes)
    const ok = api.GetTokenInformation(
      tokenHandle,
      TOKEN_USER_INFO_CLASS,
      tokenBuffer,
      bufferBytes,
      sizeSlot,
    )
    if (!ok) throw new Error('GetTokenInformation 读取当前用户 SID 失败')

    const sidPointer = koffi.decode(tokenBuffer, 'void *')
    if (!api.ConvertSidToStringSidW(sidPointer, sidStrSlot)) {
      throw new Error('ConvertSidToStringSidW 失败')
    }
    sidStrPointer = koffi.decode(sidStrSlot, 'void *')
    const sid = koffi.decode(sidStrSlot, 'str16')
    if (!/^S-1-[0-9-]+$/u.test(sid)) throw new Error('解析当前用户 SID 格式异常')
    return sid
  } finally {
    if (sidStrPointer) api.LocalFree(sidStrPointer)
    if (tokenHandle) api.CloseHandle(tokenHandle)
    if (tokenBuffer) koffi.free(tokenBuffer)
    koffi.free(sidStrSlot)
    koffi.free(sizeSlot)
    koffi.free(tokenSlot)
  }
}

function applySecurityDescriptor(api, targetPath, sddl) {
  const { koffi } = api
  const sdSlot = koffi.alloc('void *', 1)
  const daclPresent = koffi.alloc('int', 1)
  const daclDefaulted = koffi.alloc('int', 1)
  const daclSlot = koffi.alloc('void *', 1)
  const saclPresent = koffi.alloc('int', 1)
  const saclDefaulted = koffi.alloc('int', 1)
  const saclSlot = koffi.alloc('void *', 1)
  let sdPointer = null

  try {
    const converted = api.ConvertStringSecurityDescriptorToSecurityDescriptorW(
      sddl,
      SDDL_REVISION_1,
      sdSlot,
      null,
    )
    if (!converted) throw new Error('解析私有目录 SDDL 失败')
    sdPointer = koffi.decode(sdSlot, 'void *')
    if (!api.GetSecurityDescriptorDacl(sdPointer, daclPresent, daclSlot, daclDefaulted)) {
      throw new Error('读取 DACL 失败')
    }
    if (!api.GetSecurityDescriptorSacl(sdPointer, saclPresent, saclSlot, saclDefaulted)) {
      throw new Error('读取 SACL 失败')
    }
    const status = api.SetNamedSecurityInfoW(
      toWindowsLongPath(targetPath),
      SE_FILE_OBJECT,
      COMBINED_SECURITY_INFO,
      null,
      null,
      koffi.decode(daclSlot, 'void *'),
      koffi.decode(saclSlot, 'void *'),
    )
    if (status !== 0) {
      throw new Error(`设置私有目录安全描述符失败（Win32 ${status}）`)
    }
  } finally {
    if (sdPointer) api.LocalFree(sdPointer)
    koffi.free(saclSlot)
    koffi.free(saclDefaulted)
    koffi.free(saclPresent)
    koffi.free(daclSlot)
    koffi.free(daclDefaulted)
    koffi.free(daclPresent)
    koffi.free(sdSlot)
  }
}

async function applyTreeAclViaKoffi(api, sid, entryPath) {
  const info = await lstat(entryPath)
  if (info.isSymbolicLink()) {
    throw new Error('私有配置目录不能包含重解析点')
  }
  const isDirectory = info.isDirectory()
  applySecurityDescriptor(api, entryPath, buildEntrySddl(sid, isDirectory))
  if (!isDirectory) return

  const children = await readdir(entryPath)
  await Promise.all(children.map(name => applyTreeAclViaKoffi(api, sid, join(entryPath, name))))
}

async function applyTreeAclViaPowerShell(directory) {
  const executable = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  )
  await execFileAsync(
    executable,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(POWERSHELL_ACL_SCRIPT, 'utf16le').toString('base64'),
    ],
    {
      windowsHide: true,
      timeout: POWERSHELL_TIMEOUT_MS,
      env: { ...process.env, MYDSH_PRIVATE_DIRECTORY: directory },
    },
  )
}

/**
 * 创建并锁定 MyDSH 私有配置目录。
 * 拒绝符号链接或重解析点；在 Windows 上递归为目录与既有文件施加受保护 DACL 与 Medium NRNW 完整性标签。
 * @param {string} directory 需要创建并加固的私有配置目录路径。
 * @returns {Promise<void>} 权限加固完成后解析。
 * @throws 路径不是普通目录、包含重解析点或系统安全描述符设置失败时抛出中文错误。
 */
export async function protectPrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const info = await lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('私有配置路径必须是普通目录')
  }
  if (process.platform !== 'win32') return

  try {
    const api = resolveWin32SecurityApi()
    if (api) {
      const sid = readCurrentUserSid(api)
      await applyTreeAclViaKoffi(api, sid, directory)
      return
    }
    await applyTreeAclViaPowerShell(directory)
  } catch (cause) {
    throw new Error('无法设置 MyDSH 私有配置目录权限，核心启动已停止', { cause })
  }
}
