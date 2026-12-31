/**
 * 桌面终端默认 Shell 探测、环境变量构造与边界参数校验工具。
 * 运行在后台 Runtime 进程；全部函数均为纯同步探测或输入解析，不持有进程或定时器资源。
 */

import { accessSync, constants, lstatSync } from 'node:fs'
import { isAbsolute, win32 } from 'node:path'
import {
  DESKTOP_TERMINAL_LIMITS,
  type DesktopTerminalCreateRequest,
} from '../../shared/terminal.ts'
import { asRecord } from '../../shared/validation.ts'

/** 一条交互终端的默认 Shell 启动规格，可执行文件与交互参数必须按目标平台成对确定。 */
export interface TerminalShellSpec {
  readonly executable: string
  readonly args: readonly string[]
}

const TERMINAL_ID_MAX_LENGTH = 128
const PROJECT_ID_MAX_LENGTH = 512
const TASK_ID_PATTERN = /^[a-f0-9-]{36}$/u
const WINDOWS_POWERSHELL_SUBPATH = [
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
] as const
// 免配置交互参数，与 packages/terminal/terminal-bash 的 pwsh 方言默认值保持一致。
const POWERSHELL_LAUNCH_ARGS = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass'] as const

/** 校验并返回受控长度的终端标识。 */
export function parseTerminalId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > TERMINAL_ID_MAX_LENGTH) {
    throw new Error('终端标识无效')
  }
  return value
}

/** 校验整数参数位于 `[minimum, maximum]` 闭区间内。 */
export function parseBoundedInteger(
  value: unknown,
  label: string,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new Error(`${label}必须是 ${String(minimum)} 到 ${String(maximum)} 之间的整数`)
  }
  return value as number
}

function parseTaskId(value: unknown): string {
  if (typeof value !== 'string' || !TASK_ID_PATTERN.test(value)) {
    throw new Error('终端项目任务标识无效')
  }
  return value
}

/** 解析并校验来自 IPC/Remote 边界的终端创建参数。 */
export function parseCreateRequest(value: unknown): DesktopTerminalCreateRequest {
  const input = asRecord(value)
  if (input === null) throw new Error('终端创建参数无效')
  if (
    typeof input.projectId !== 'string' ||
    input.projectId.length === 0 ||
    input.projectId.length > PROJECT_ID_MAX_LENGTH
  ) {
    throw new Error('终端项目标识无效')
  }
  return {
    projectId: input.projectId,
    ...(input.taskId === undefined ? {} : { taskId: parseTaskId(input.taskId) }),
    columns: parseBoundedInteger(
      input.columns,
      '终端列数',
      DESKTOP_TERMINAL_LIMITS.minColumns,
      DESKTOP_TERMINAL_LIMITS.maxColumns,
    ),
    rows: parseBoundedInteger(
      input.rows,
      '终端行数',
      DESKTOP_TERMINAL_LIMITS.minRows,
      DESKTOP_TERMINAL_LIMITS.maxRows,
    ),
  }
}

/** 校验写入终端的字符串载荷不超过单次 256 KiB 上限。 */
export function parseTerminalInput(value: unknown): string {
  if (typeof value !== 'string') throw new Error('终端输入必须是字符串')
  if (Buffer.byteLength(value, 'utf8') > DESKTOP_TERMINAL_LIMITS.maxInputBytes) {
    throw new Error('单次终端输入不能超过 256 KiB')
  }
  return value
}

function isWindowsShellCandidate(candidatePath: string): boolean {
  try {
    // Microsoft Store 的 pwsh 是应用执行别名（重解析点）；lstat 不跟随目标，避免撞上目标 ACL 报 EACCES。
    const stats = lstatSync(candidatePath)
    return stats.isFile() || stats.isSymbolicLink()
  } catch {
    return false
  }
}

function isPosixShellCandidate(candidatePath: string): boolean {
  if (!isAbsolute(candidatePath) || candidatePath.includes('\0')) return false
  try {
    accessSync(candidatePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function buildWindowsShellCandidates(env: NodeJS.ProcessEnv): readonly string[] {
  const pathSegments = (env.PATH ?? '')
    .split(';')
    .map(entry => entry.trim().replace(/^"|"$/g, ''))
    .filter(entry => entry.length > 0)
    .map(entry => win32.join(entry, 'pwsh.exe'))

  // 按目标平台规则拼接路径，确保跨平台单测同样遵循 Windows 分隔符语义。
  return [
    win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    ...pathSegments,
    win32.join(env.SystemRoot ?? 'C:\\Windows', ...WINDOWS_POWERSHELL_SUBPATH),
  ]
}

/**
 * 解析当前平台默认的交互登录 Shell 及其配套启动参数。
 * POSIX 优先读取可执行且为绝对路径的 `$SHELL`，否则回退 `/bin/zsh`；
 * Windows 优先采用随包 `MYDSH_PWSH_EXECUTABLE`，否则按 PowerShell 7、PATH（含 Store 别名）与系统 Windows PowerShell 5.1 顺序探测。
 * @throws Windows 指定了 `MYDSH_PWSH_EXECUTABLE` 但不可用时抛出中文错误。
 */
export function resolveLoginShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  runnable: (path: string) => boolean = platform === 'win32'
    ? isWindowsShellCandidate
    : isPosixShellCandidate,
): TerminalShellSpec {
  if (platform !== 'win32') {
    const configured = env.SHELL
    if (configured !== undefined && runnable(configured)) {
      return { executable: configured, args: ['-l'] }
    }
    return { executable: '/bin/zsh', args: ['-l'] }
  }

  if (env.MYDSH_PWSH_EXECUTABLE) {
    if (!runnable(env.MYDSH_PWSH_EXECUTABLE)) {
      throw new Error('随包 PowerShell 不可用，请修复核心安装')
    }
    return { executable: env.MYDSH_PWSH_EXECUTABLE, args: POWERSHELL_LAUNCH_ARGS }
  }

  for (const candidate of buildWindowsShellCandidates(env)) {
    if (runnable(candidate)) {
      return { executable: candidate, args: POWERSHELL_LAUNCH_ARGS }
    }
  }
  return { executable: 'pwsh', args: POWERSHELL_LAUNCH_ARGS }
}

/** 构造注入终端进程的环境变量表，固定覆盖真彩与终端程序标识。 */
export function buildTerminalEnvironment(
  overrides: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
  return {
    ...inherited,
    ...overrides,
    // 终端能力标识放在覆盖之后，防止任务配置误写无效 TERM 导致真彩或交互控制序列异常。
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'MyDSH',
  }
}
