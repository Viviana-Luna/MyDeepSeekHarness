/**
 * Windows 命名管道安全描述符加固模块：为监听中的本机 Named Pipe 原子写入受保护 DACL 与 Low-Integrity 标签，
 * 仅允许 SYSTEM、当前登录用户及当前登录会话（使 WRITE_RESTRICTED 沙箱子进程通过 Pass 2 检查）访问。
 * 运行在后台 Runtime（仅 Windows 生效）；所有 Win32 句柄与 Koffi 内存缓冲区均在 `finally` 中确定性释放。
 */
import type koffi from 'koffi'
import { createLazyRequire } from '@deepseek-ai/dsh-lazy-require'
import {
  allocPtrSlot,
  allocUint32,
  decodePtr,
  decodeUint32,
  extendWin32ProcessBindings,
  isNullPtr,
  throwLastError,
  throwWin32,
  type NativePtr,
  type Win32ProcessBindings,
} from '@deepseek-ai/dsh-win32-process'

type KoffiModule = typeof koffi

const requireKoffi = createLazyRequire<KoffiModule>('koffi', import.meta.url)

const PROCESS_QUERY_INFORMATION = 0x0400
const TOKEN_QUERY = 0x0008
const TOKEN_USER_CLASS = 1
const TOKEN_GROUPS_CLASS = 2
const TOKEN_GROUPS_HEADER_BYTES = 8
const SID_AND_ATTRIBUTES_BYTES = 16
const SE_GROUP_LOGON_ID = 0xc0000000
const SDDL_REVISION_1 = 1
// 已打开的命名管道句柄在 SetSecurityInfo 中按内核对象（SE_KERNEL_OBJECT=6）处理，可一次原子写入 DACL 与完整性标签。
const SE_KERNEL_OBJECT = 6
const WRITE_DAC = 0x00040000
const WRITE_OWNER = 0x00080000
const OPEN_EXISTING = 3
const INVALID_HANDLE_VALUE_BITS = 0xffffffffffffffffn
const DACL_SECURITY_INFORMATION = 0x00000004
const LABEL_SECURITY_INFORMATION = 0x00000010
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000
const VALID_SID_RE = /^S-1-[0-9-]+$/u

interface PipeSecurityBindings extends Win32ProcessBindings {
  openProcess(desiredAccess: number, inheritHandle: number, pid: number): NativePtr
  openProcessToken(process: NativePtr, access: number, tokenOut: NativePtr): number
  getTokenInformation(
    token: NativePtr,
    cls: number,
    info: Buffer | null,
    len: number,
    neededOut: NativePtr,
  ): number
  convertSidToStringSidW(sid: NativePtr, strOut: NativePtr): number
  convertStringSd(sddl: string, rev: number, sdOut: NativePtr, sizeOut: null): number
  getSdDacl(
    sd: NativePtr,
    presentOut: NativePtr,
    daclOut: NativePtr,
    defaultedOut: NativePtr,
  ): number
  getSdSacl(
    sd: NativePtr,
    presentOut: NativePtr,
    saclOut: NativePtr,
    defaultedOut: NativePtr,
  ): number
  createFileW(
    fileName: string,
    desiredAccess: number,
    shareMode: number,
    securityAttributes: null,
    creationDisposition: number,
    flagsAndAttributes: number,
    templateFile: null,
  ): NativePtr
  setSecurityInfo(
    handle: NativePtr,
    objType: number,
    secInfo: number,
    owner: null,
    group: null,
    dacl: NativePtr | null,
    sacl: NativePtr | null,
  ): number
  localFree(ptr: NativePtr): NativePtr
}

let cachedPipeBindings: PipeSecurityBindings | undefined

function isInvalidWinHandle(handle: NativePtr | null | undefined): boolean {
  if (isNullPtr(handle)) return true
  return BigInt.asUintN(64, handle as unknown as bigint) === INVALID_HANDLE_VALUE_BITS
}

function loadPipeSecurityBindings(): PipeSecurityBindings {
  if (cachedPipeBindings) return cachedPipeBindings
  const koffiMod = requireKoffi()
  const PVOID = koffiMod.pointer('void')
  const PPVOID = koffiMod.pointer(PVOID)
  const PINT = koffiMod.pointer('int')
  const PUINT32 = koffiMod.pointer('uint32')

  cachedPipeBindings = extendWin32ProcessBindings(({ kernel32, advapi32, bind }) => ({
    openProcess: bind(kernel32, 'OpenProcess', PVOID, ['uint32', 'int', 'uint32']),
    openProcessToken: bind(advapi32, 'OpenProcessToken', 'int', [PVOID, 'uint32', PPVOID]),
    getTokenInformation: bind(advapi32, 'GetTokenInformation', 'int', [
      PVOID,
      'int',
      PVOID,
      'uint32',
      PUINT32,
    ]),
    convertSidToStringSidW: bind(advapi32, 'ConvertSidToStringSidW', 'int', [PVOID, PPVOID]),
    convertStringSd: bind(advapi32, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', 'int', [
      'str16',
      'uint32',
      PPVOID,
      PVOID,
    ]),
    getSdDacl: bind(advapi32, 'GetSecurityDescriptorDacl', 'int', [PVOID, PINT, PPVOID, PINT]),
    getSdSacl: bind(advapi32, 'GetSecurityDescriptorSacl', 'int', [PVOID, PINT, PPVOID, PINT]),
    createFileW: bind(kernel32, 'CreateFileW', PVOID, [
      'str16',
      'uint32',
      'uint32',
      PVOID,
      'uint32',
      'uint32',
      PVOID,
    ]),
    setSecurityInfo: bind(advapi32, 'SetSecurityInfo', 'uint32', [
      PVOID,
      'int',
      'uint32',
      PVOID,
      PVOID,
      PVOID,
      PVOID,
    ]),
    localFree: bind(kernel32, 'LocalFree', PVOID, [PVOID]),
  })) as unknown as PipeSecurityBindings
  return cachedPipeBindings
}

function formatSidPointer(api: PipeSecurityBindings, sidPtr: NativePtr): string {
  const koffiMod = requireKoffi()
  const outSlot = allocPtrSlot()
  try {
    if (api.convertSidToStringSidW(sidPtr, outSlot) === 0) {
      throwLastError(api, 'ConvertSidToStringSidW')
    }
    const rawStrPtr = decodePtr(outSlot)
    if (rawStrPtr === null) throw new Error('无法格式化当前进程 SID 字符串')
    try {
      // Koffi 的 'str16' 解码要求传入 LPWSTR* 指针槽位本身，而非已解引用的字符缓冲区地址。
      return String(koffiMod.decode(outSlot, 'str16'))
    } finally {
      api.localFree(rawStrPtr)
    }
  } finally {
    koffiMod.free(outSlot)
  }
}

function readTokenInfoBytes(api: PipeSecurityBindings, token: NativePtr, cls: number): Buffer {
  const koffiMod = requireKoffi()
  const lengthSlot = allocUint32()
  try {
    api.getTokenInformation(token, cls, null, 0, lengthSlot)
    const byteLength = decodeUint32(lengthSlot)
    if (byteLength === 0) throwLastError(api, 'GetTokenInformation', `class ${cls} size`)
    const payload = Buffer.alloc(byteLength)
    if (api.getTokenInformation(token, cls, payload, byteLength, lengthSlot) === 0) {
      throwLastError(api, 'GetTokenInformation', `class ${cls}`)
    }
    return payload
  } finally {
    koffiMod.free(lengthSlot)
  }
}

function extractLogonSidFromToken(api: PipeSecurityBindings, token: NativePtr): string | undefined {
  const koffiMod = requireKoffi()
  const PVOID = koffiMod.pointer('void')
  const groups = readTokenInfoBytes(api, token, TOKEN_GROUPS_CLASS)
  const count = groups.readUInt32LE(0)
  for (let index = 0; index < count; index += 1) {
    const offset = TOKEN_GROUPS_HEADER_BYTES + index * SID_AND_ATTRIBUTES_BYTES
    const attrs = groups.readUInt32LE(offset + 8)
    const isLogonGroup = (attrs & SE_GROUP_LOGON_ID) >>> 0 === SE_GROUP_LOGON_ID >>> 0
    if (!isLogonGroup) continue
    const sidPtr = koffiMod.decode(groups, offset, PVOID) as NativePtr | null
    if (!isNullPtr(sidPtr)) return formatSidPointer(api, sidPtr)
  }
  return undefined
}

function openCurrentProcessToken(api: PipeSecurityBindings): NativePtr {
  const koffiMod = requireKoffi()
  // Koffi 无法直接寻址 GetCurrentProcess() 返回的伪句柄，因此通过 OpenProcess 获取真实句柄。
  const processHandle = api.openProcess(PROCESS_QUERY_INFORMATION, 0, process.pid)
  if (isNullPtr(processHandle)) throwLastError(api, 'OpenProcess', `pid ${process.pid}`)
  const tokenSlot = allocPtrSlot()
  try {
    const ok = api.openProcessToken(processHandle, TOKEN_QUERY, tokenSlot)
    const openError = ok === 0 ? api.getLastError() : 0
    api.closeHandle(processHandle)
    if (ok === 0) throwWin32(api, 'OpenProcessToken', openError, `pid ${process.pid}`)
    const token = decodePtr(tokenSlot)
    if (token === null) throw new Error('无法打开当前进程令牌以配置命名管道权限')
    return token
  } finally {
    koffiMod.free(tokenSlot)
  }
}

function queryCurrentTokenSids(api: PipeSecurityBindings): {
  readonly userSid: string
  readonly logonSid?: string
} {
  const koffiMod = requireKoffi()
  const token = openCurrentProcessToken(api)
  try {
    const PVOID = koffiMod.pointer('void')
    const userBytes = readTokenInfoBytes(api, token, TOKEN_USER_CLASS)
    const userSidPtr = koffiMod.decode(userBytes, 0, PVOID) as NativePtr | null
    if (isNullPtr(userSidPtr)) throw new Error('无法读取当前进程用户 SID')
    const userSid = formatSidPointer(api, userSidPtr)
    const logonSid = extractLogonSidFromToken(api, token)
    return logonSid ? { userSid, logonSid } : { userSid }
  } finally {
    api.closeHandle(token)
  }
}

function compileSecurityDescriptor(api: PipeSecurityBindings, sddl: string): NativePtr {
  const koffiMod = requireKoffi()
  const sdSlot = allocPtrSlot()
  try {
    if (api.convertStringSd(sddl, SDDL_REVISION_1, sdSlot, null) === 0) {
      throwLastError(api, 'ConvertStringSecurityDescriptorToSecurityDescriptorW')
    }
    const sd = decodePtr(sdSlot)
    if (sd === null) throw new Error('无法构建 Windows 命名管道安全描述符')
    return sd
  } finally {
    koffiMod.free(sdSlot)
  }
}

function applyDescriptorToNamedPipe(input: {
  readonly api: PipeSecurityBindings
  readonly koffiMod: KoffiModule
  readonly pipePath: string
  readonly sd: NativePtr
}): void {
  const { api, koffiMod, pipePath, sd } = input
  const daclPresent = koffiMod.alloc('int', 1) as NativePtr
  const daclSlot = allocPtrSlot()
  const daclDefaulted = koffiMod.alloc('int', 1) as NativePtr
  const saclPresent = koffiMod.alloc('int', 1) as NativePtr
  const saclSlot = allocPtrSlot()
  const saclDefaulted = koffiMod.alloc('int', 1) as NativePtr
  let pipeHandle: NativePtr | null = null
  try {
    const gotDacl = api.getSdDacl(sd, daclPresent, daclSlot, daclDefaulted) !== 0
    const gotSacl = api.getSdSacl(sd, saclPresent, saclSlot, saclDefaulted) !== 0
    if (!gotDacl || !gotSacl) {
      throwLastError(api, 'GetSecurityDescriptorDacl/Sacl')
    }
    // SetNamedSecurityInfoW 对 NPFS 管道写入 LABEL_SECURITY_INFORMATION 会返回 ERROR_INVALID_PARAMETER(87)，
    // 必须打开 WRITE_DAC|WRITE_OWNER 句柄后调用 SetSecurityInfo(SE_KERNEL_OBJECT) 原子设置。
    pipeHandle = api.createFileW(pipePath, WRITE_DAC | WRITE_OWNER, 0, null, OPEN_EXISTING, 0, null)
    if (isInvalidWinHandle(pipeHandle)) {
      pipeHandle = null
      throwLastError(api, 'CreateFileW', pipePath)
    }
    const status = api.setSecurityInfo(
      pipeHandle,
      SE_KERNEL_OBJECT,
      DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
      null,
      null,
      decodePtr(daclSlot),
      decodePtr(saclSlot),
    )
    if (status !== 0) {
      throwWin32(api, 'SetSecurityInfo', status, pipePath)
    }
  } finally {
    if (pipeHandle !== null) api.closeHandle(pipeHandle)
    koffiMod.free(daclPresent)
    koffiMod.free(daclSlot)
    koffiMod.free(daclDefaulted)
    koffiMod.free(saclPresent)
    koffiMod.free(saclSlot)
    koffiMod.free(saclDefaulted)
  }
}

/**
 * 组装 Windows 命名管道的受保护 SDDL 安全描述符字符串。
 * 拒绝 SID 注入字符，仅授予 SYSTEM、当前用户 SID、可选当前登录会话 Logon SID（仅读写）与 Low Mandatory Label。
 * @throws SID 格式不合法时抛出中文错误。
 */
export function buildWindowsPipeSddl(userSid: string, logonSid?: string): string {
  if (!VALID_SID_RE.test(userSid)) {
    throw new Error(`无效的 Windows 用户 SID："${userSid}"`)
  }
  if (logonSid !== undefined && !VALID_SID_RE.test(logonSid)) {
    throw new Error(`无效的 Windows 登录会话 SID："${logonSid}"`)
  }
  const logonEntry = logonSid ? `(A;;GRGW;;;${logonSid})` : ''
  // D:P 阻断继承；Logon SID 仅授 GRGW 读写权限；S:(ML;;NW;;;LW) 放行当前用户的 Low-IL 受限沙箱子进程。
  return `D:P(A;;GA;;;SY)(A;;GA;;;${userSid})${logonEntry}S:(ML;;NW;;;LW)`
}

/**
 * 为已监听的 Windows Named Pipe 应用当前用户受保护 DACL 与 Low Mandatory Label。
 * 非 Windows 平台为空操作；设置失败时抛出中文错误以阻止未加固管道继续监听。
 */
export function hardenWindowsNamedPipe(pipePath: string): void {
  if (process.platform !== 'win32') return
  const api = loadPipeSecurityBindings()
  const koffiMod = requireKoffi()
  const { userSid, logonSid } = queryCurrentTokenSids(api)
  const sddl = buildWindowsPipeSddl(userSid, logonSid)
  const sd = compileSecurityDescriptor(api, sddl)
  try {
    applyDescriptorToNamedPipe({ api, koffiMod, pipePath, sd })
  } finally {
    api.localFree(sd)
  }
}
