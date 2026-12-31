/**
 * SSH 命令风险分级器：运行在后台 Runtime，组合词法分段、毁灭命令硬拦截、高危风险识别与只读白名单。
 * 纯函数模块，不建立连接或执行命令；任何无法被确认为纯只读的命令都会进入审批或硬拦截分支。
 */
import type { SshAgentAccessMode } from '../types.d.ts'
import { isReadonlyCommandSegment } from './command-readonly.ts'
import {
  extractCommandName,
  tokenizeShellCommand,
  unwrapPrivilegeWrapper,
  type ParsedShellCommand,
} from './shell-lexer.ts'

/** 静态分析产出的 SSH 命令分类、权限档位与风险提示结果。 */
export interface ClassifiedSshCommand {
  readonly category: 'readonly' | 'mutation' | 'high-risk' | 'forbidden'
  readonly usesSudo: boolean
  readonly requiresPerCallApproval: boolean
  readonly requiredMode: SshAgentAccessMode
  readonly risks: readonly string[]
  readonly forbiddenReason?: string
}

const MAX_COMMAND_BYTES = 16 * 1024

const SCRIPT_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'python',
  'python3',
  'perl',
  'ruby',
  'node',
])

const DISK_FORMAT_COMMANDS = new Set(['wipefs', 'fdisk', 'parted', 'sfdisk', 'gdisk'])

const SYSTEM_ROOT_TARGETS = new Set([
  '/',
  '/*',
  '~',
  '~/*',
  '$HOME',
  '$HOME/*',
  '${HOME}',
  '${HOME}/*',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/var',
  '/boot',
  '/sys',
  '/proc',
  '/dev',
  '/root',
])

const PROTECTED_CREDENTIAL_FILES = ['/etc/shadow', '/etc/gshadow', '/etc/sudoers'] as const

const DELETE_COMMANDS = new Set(['rm', 'rmdir', 'unlink', 'shred'])
const POWER_COMMANDS = new Set(['reboot', 'shutdown', 'poweroff', 'halt', 'init'])
const SIGNAL_COMMANDS = new Set(['kill', 'killall', 'pkill'])
const PERMISSION_COMMANDS = new Set(['chmod', 'chown', 'chgrp'])
const ACCOUNT_COMMANDS = new Set(['useradd', 'userdel', 'usermod', 'groupdel', 'passwd'])
const FIREWALL_COMMANDS = new Set(['iptables', 'ip6tables', 'nft', 'ufw', 'firewall-cmd'])

const FORK_BOMB_PATTERN = /:\s*\(\s*\)\s*\{[\s\S]*:\s*\|[\s\S]*:\s*&[\s\S]*\}\s*;?\s*:/u
const REVERSE_SHELL_PATTERNS = [
  /\/dev\/(?:tcp|udp)\//u,
  /\b(?:nc|ncat|netcat)\b[^\n;|&]*(?:\s-e\b|\s-c\b|\s--sh-exec\b)/u,
  /\bbash\s+-i\s+>&/u,
  /\bsocat\b[^\n;|&]*\bexec:/iu,
]

function isRecursiveRm(args: readonly string[]): boolean {
  return args.some(
    arg =>
      arg === '--recursive' ||
      arg === '--no-preserve-root' ||
      (/^-[A-Za-z]+$/u.test(arg) && (arg.includes('r') || arg.includes('R'))),
  )
}

function isCatastrophicDelete(effective: readonly string[]): boolean {
  if (extractCommandName(effective[0]) !== 'rm') return false
  const args = effective.slice(1)
  if (args.includes('--no-preserve-root')) return true
  if (!isRecursiveRm(args)) return false
  const targets = args.filter(arg => !arg.startsWith('-'))
  return targets.some(target => {
    const trimmed = target.length > 1 && target.endsWith('/') ? target.slice(0, -1) : target
    return SYSTEM_ROOT_TARGETS.has(trimmed) || trimmed === '/*'
  })
}

function touchesProtectedCredentialFile(command: string, parsed: ParsedShellCommand): boolean {
  return PROTECTED_CREDENTIAL_FILES.some(
    file =>
      command.includes(file) ||
      parsed.segments.some(segment =>
        segment.some(token => token.replace(/\/+/gu, '/').includes(file)),
      ),
  )
}

function detectForbiddenReason(command: string, parsed: ParsedShellCommand): string | undefined {
  if (FORK_BOMB_PATTERN.test(command)) return '检测到 Fork 炸弹模式，已硬拦截'
  if (REVERSE_SHELL_PATTERNS.some(pattern => pattern.test(command))) {
    return '检测到反弹 Shell 模式，已硬拦截'
  }
  for (const segment of parsed.segments) {
    const { effective } = unwrapPrivilegeWrapper(segment)
    const cmd = extractCommandName(effective[0])
    if (isCatastrophicDelete(effective)) {
      return '禁止对根目录、系统目录或家目录执行递归删除'
    }
    if (cmd === 'mkfs' || cmd.startsWith('mkfs.') || DISK_FORMAT_COMMANDS.has(cmd)) {
      return `禁止执行磁盘分区或格式化命令（${cmd}）`
    }
    const overwritesBlockDevice =
      cmd === 'dd' &&
      effective.slice(1).some(arg => /^of=\/dev\/(?!null$|zero$|stdout$|stderr$)/u.test(arg))
    if (overwritesBlockDevice) return '禁止使用 dd 直接覆写块设备'
  }
  if (touchesProtectedCredentialFile(command, parsed)) {
    return '禁止通过 SSH 工具直接访问或修改系统凭据敏感文件（shadow / sudoers）'
  }
  return undefined
}

function isServiceDisruption(cmd: string, args: readonly string[]): boolean {
  if (SIGNAL_COMMANDS.has(cmd)) return true
  if (cmd === 'systemctl') {
    return ['stop', 'restart', 'reload', 'disable', 'mask', 'daemon-reload'].includes(args[0] ?? '')
  }
  if (cmd === 'service') return ['stop', 'restart', 'reload'].includes(args[1] ?? '')
  if (cmd === 'pm2') return ['stop', 'restart', 'delete', 'kill'].includes(args[0] ?? '')
  return false
}

function isDestructiveGitOrContainer(cmd: string, args: readonly string[]): string | undefined {
  if (cmd === 'git') {
    const isHardReset = args[0] === 'reset' && args.includes('--hard')
    const isForcePush =
      args[0] === 'push' &&
      args.some(arg => arg === '-f' || arg === '--force' || arg === '--force-with-lease')
    if (isHardReset || args[0] === 'clean' || isForcePush) {
      return '包含不可逆的 Git 历史或工作区变更'
    }
  }
  if (cmd === 'docker' || cmd === 'podman') {
    const removesResources =
      args[0] === 'rm' ||
      args[0] === 'rmi' ||
      (args[0] === 'system' && args[1] === 'prune') ||
      (args[0] === 'volume' && args[1] === 'rm') ||
      (args[0] === 'compose' && args[1] === 'down')
    if (removesResources) return '删除容器、镜像或数据卷'
  }
  return undefined
}

function inspectSegmentRisks(effective: readonly string[], risks: Set<string>): boolean {
  const cmd = extractCommandName(effective[0])
  const args = effective.slice(1)
  let requiresFull = false
  if (DELETE_COMMANDS.has(cmd) || (cmd === 'find' && args.includes('-delete'))) {
    risks.add('包含文件或目录删除操作')
  }
  if (POWER_COMMANDS.has(cmd)) {
    risks.add('会重启或关闭远端主机')
    requiresFull = true
  }
  if (isServiceDisruption(cmd, args)) risks.add('影响运行中的服务或进程')
  if (PERMISSION_COMMANDS.has(cmd)) risks.add('修改文件或目录权限/归属')
  if (ACCOUNT_COMMANDS.has(cmd)) {
    risks.add('修改系统账号或密码配置')
    requiresFull = true
  }
  if (FIREWALL_COMMANDS.has(cmd)) {
    risks.add('修改主机防火墙或网络策略')
    requiresFull = true
  }
  const destructiveHint = isDestructiveGitOrContainer(cmd, args)
  if (destructiveHint) risks.add(destructiveHint)
  if (cmd === 'kubectl' && ['delete', 'apply', 'patch', 'replace'].includes(args[0] ?? '')) {
    risks.add('变更 Kubernetes 集群资源')
  }
  return requiresFull
}

function hasRemoteScriptExecutionPipe(segments: readonly (readonly string[])[]): boolean {
  for (let index = 0; index + 1 < segments.length; index++) {
    const upstream = extractCommandName(unwrapPrivilegeWrapper(segments[index]!).effective[0])
    const downstream = extractCommandName(unwrapPrivilegeWrapper(segments[index + 1]!).effective[0])
    if ((upstream === 'curl' || upstream === 'wget') && SCRIPT_INTERPRETERS.has(downstream)) {
      return true
    }
  }
  return false
}

/**
 * 静态评估待执行 SSH 命令的类别、所需权限档位、sudo 依赖与风险提示。
 * @throws 命令为空、超过 16 KiB 或存在未闭合引号时抛出。
 */
export function classifySshCommand(rawCommand: string): ClassifiedSshCommand {
  const command = rawCommand.trim()
  if (!command) throw new Error('command 参数不能为空')
  if (Buffer.byteLength(command, 'utf8') > MAX_COMMAND_BYTES) {
    throw new Error('command 超过 16 KiB 长度上限')
  }
  const parsed = tokenizeShellCommand(command)
  if (parsed.hasUnclosedQuote) {
    throw new Error('command 包含未闭合的引号，请检查 Shell 语法后重试')
  }
  const forbiddenReason = detectForbiddenReason(command, parsed)
  if (forbiddenReason) {
    return {
      category: 'forbidden',
      usesSudo: false,
      requiresPerCallApproval: true,
      requiredMode: 'full',
      risks: [forbiddenReason],
      forbiddenReason,
    }
  }
  let usesSudo = false
  let requiresFull = false
  const risks = new Set<string>()
  for (const segment of parsed.segments) {
    const unwrapped = unwrapPrivilegeWrapper(segment)
    if (unwrapped.usesSudo) usesSudo = true
    if (inspectSegmentRisks(unwrapped.effective, risks)) requiresFull = true
  }
  if (usesSudo) risks.add('包含 sudo / 提权执行，将强制单次确认')
  if (hasRemoteScriptExecutionPipe(parsed.segments)) {
    risks.add('从网络下载脚本并直接通过解释器执行')
    requiresFull = true
  }
  const hasShellHazard =
    parsed.hasCommandSubstitution ||
    parsed.hasProcessSubstitution ||
    parsed.hasOutputRedirection ||
    parsed.hasHereDoc ||
    parsed.hasBackground
  const isReadonly =
    !usesSudo &&
    !hasShellHazard &&
    risks.size === 0 &&
    parsed.segments.length > 0 &&
    parsed.segments.every(isReadonlyCommandSegment)
  if (isReadonly) {
    return {
      category: 'readonly',
      usesSudo: false,
      requiresPerCallApproval: false,
      requiredMode: 'readonly',
      risks: [],
    }
  }
  if (command.includes('authorized_keys')) risks.add('涉及 SSH 信任密钥配置')
  if (parsed.hasCommandSubstitution || parsed.hasProcessSubstitution) {
    risks.add('包含命令或进程替换语法，请核对展开内容')
  }
  if (parsed.hasBackground) risks.add('包含后台运行操作符 (&)')
  const isHighRisk = usesSudo || requiresFull || risks.size > 0
  return {
    category: isHighRisk ? 'high-risk' : 'mutation',
    usesSudo,
    requiresPerCallApproval: isHighRisk,
    requiredMode: requiresFull ? 'full' : 'standard',
    risks: [...risks],
  }
}
