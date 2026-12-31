/**
 * SSH 只读巡检命令白名单判定器：运行在后台 Runtime，负责验证单个命令段是否严格属于纯只读巡检操作。
 * 纯函数模块，不持有状态；对含参数逃逸风险（如 rg --pre、find -exec、kubectl get secret）的命令一律拒绝放行。
 */
import { extractCommandName, stripLeadingEnvAssignments } from './shell-lexer.ts'

type ReadonlyArgsValidator = (args: readonly string[]) => boolean

const PURE_READONLY_COMMANDS = new Set([
  'ls',
  'll',
  'dir',
  'pwd',
  'stat',
  'file',
  'wc',
  'du',
  'tree',
  'readlink',
  'realpath',
  'basename',
  'dirname',
  'md5sum',
  'sha1sum',
  'sha256sum',
  'sha512sum',
  'cksum',
  'cat',
  'tac',
  'nl',
  'head',
  'grep',
  'egrep',
  'fgrep',
  'cut',
  'uniq',
  'tr',
  'diff',
  'cmp',
  'comm',
  'column',
  'jq',
  'uname',
  'hostname',
  'uptime',
  'date',
  'whoami',
  'id',
  'groups',
  'w',
  'who',
  'last',
  'df',
  'free',
  'vmstat',
  'iostat',
  'mpstat',
  'lscpu',
  'lsblk',
  'lsmem',
  'lsusb',
  'lspci',
  'ps',
  'pgrep',
  'ss',
  'netstat',
  'dig',
  'nslookup',
  'host',
  'lsof',
  'dmesg',
  'which',
  'type',
  'true',
  'false',
  'echo',
  'printf',
])

const VERSION_ONLY_BINARIES = new Set([
  'node',
  'npm',
  'pnpm',
  'yarn',
  'python',
  'python3',
  'go',
  'rustc',
  'cargo',
  'java',
  'php',
  'ruby',
  'docker-compose',
])

const VERSION_FLAGS = new Set(['-v', '-V', '--version', 'version'])
const NGINX_SAFE_FLAGS = new Set(['-v', '-V', '-t', '-T'])

const FIND_UNSAFE_ACTIONS = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
])

const IP_READONLY_OBJECTS = new Set([
  'addr',
  'a',
  'address',
  'route',
  'r',
  'link',
  'l',
  'neigh',
  'n',
])
const IP_MUTATING_VERBS = new Set(['add', 'del', 'delete', 'set', 'replace', 'change', 'flush'])

const GIT_READONLY_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'describe',
  'ls-files',
  'ls-tree',
  'blame',
  'shortlog',
])
const GIT_BRANCH_MUTATION_FLAGS = new Set([
  '-d',
  '-D',
  '-m',
  '-M',
  '-c',
  '-C',
  '--delete',
  '--move',
  '--copy',
])

const SYSTEMCTL_READONLY_SUBCOMMANDS = new Set([
  'status',
  'is-active',
  'is-enabled',
  'is-failed',
  'list-units',
  'list-unit-files',
  'list-timers',
  'cat',
  'show',
])

const CONTAINER_READONLY_SUBCOMMANDS = new Set([
  'ps',
  'images',
  'inspect',
  'top',
  'port',
  'version',
  'info',
])

const PM2_READONLY_SUBCOMMANDS = new Set([
  'list',
  'ls',
  'status',
  'jlist',
  'info',
  'show',
  'describe',
])

function isReadonlyRipgrep(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') break
    // ripgrep 的预处理器与 hostname-bin 选项允许派生任意子进程，禁止归入免审批只读。
    const invokesExternal =
      arg === '--pre' ||
      arg.startsWith('--pre=') ||
      arg === '--pre-glob' ||
      arg.startsWith('--pre-glob=') ||
      arg === '--hostname-bin' ||
      arg.startsWith('--hostname-bin=')
    if (invokesExternal) return false
  }
  return true
}

function isReadonlyGit(args: readonly string[]): boolean {
  let cursor = 0
  while (cursor < args.length) {
    const arg = args[cursor]!
    if (arg === '-C' || arg === '--git-dir' || arg === '--work-tree') {
      cursor += 2
      continue
    }
    if (arg === '--no-pager' || arg === '-P') {
      cursor += 1
      continue
    }
    break
  }
  const subcommand = args[cursor]
  if (!subcommand) return false
  const rest = args.slice(cursor + 1)
  if (GIT_READONLY_SUBCOMMANDS.has(subcommand)) return true
  if (subcommand === 'branch') {
    return !rest.some(arg => GIT_BRANCH_MUTATION_FLAGS.has(arg) || !arg.startsWith('-'))
  }
  if (subcommand === 'tag') {
    return rest.every(arg => arg === '-l' || arg === '--list')
  }
  if (subcommand === 'remote') {
    return rest.length === 0 || rest[0] === '-v' || rest[0] === 'show'
  }
  if (subcommand === 'stash') return rest[0] === 'list'
  if (subcommand === 'config') {
    return rest.some(arg => arg === '--get' || arg === '--list' || arg === '-l')
  }
  return false
}

function isReadonlyContainer(args: readonly string[]): boolean {
  const subcommand = args[0]
  if (!subcommand) return false
  if (CONTAINER_READONLY_SUBCOMMANDS.has(subcommand)) return true
  if (subcommand === 'logs') return !args.includes('-f') && !args.includes('--follow')
  if (subcommand === 'stats') return args.includes('--no-stream')
  if (subcommand === 'network' || subcommand === 'volume') {
    return ['ls', 'list', 'inspect'].includes(args[1] ?? '')
  }
  if (subcommand === 'compose') {
    const composeAction = args[1]
    if (composeAction === 'ps' || composeAction === 'config') return true
    if (composeAction === 'logs') return !args.includes('-f') && !args.includes('--follow')
  }
  return false
}

function isReadonlyKubectl(args: readonly string[]): boolean {
  const subcommand = args[0] ?? ''
  const rest = args.slice(1)
  if (subcommand === 'logs') return !rest.includes('-f') && !rest.includes('--follow')
  if (subcommand === 'top' || subcommand === 'version' || subcommand === 'cluster-info') {
    return true
  }
  if (subcommand !== 'get' && subcommand !== 'describe') return false
  // `--raw` 可直接请求 /api/v1/secrets 端点绕过资源名检查，必须拒绝免审批只读。
  if (rest.some(arg => arg === '--raw' || arg.startsWith('--raw='))) return false
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!
    if (arg === '-n' || arg === '--namespace' || arg === '--context') {
      index += 1
      continue
    }
    if (arg.startsWith('-')) continue
    const resourceNames = arg.split(',').flatMap(part => part.split('/'))
    if (resourceNames.some(part => /^secrets?$/iu.test(part))) return false
  }
  return true
}

const READONLY_VALIDATORS = new Map<string, ReadonlyArgsValidator>([
  ['rg', isReadonlyRipgrep],
  ['tail', args => !args.some(arg => arg === '-f' || arg === '-F' || arg === '--follow')],
  ['sort', args => !args.some(arg => arg === '-o' || arg.startsWith('--output'))],
  ['find', args => !args.some(arg => FIND_UNSAFE_ACTIONS.has(arg))],
  [
    'journalctl',
    args =>
      !args.some(
        arg =>
          arg === '-f' ||
          arg === '--follow' ||
          arg.startsWith('--vacuum') ||
          arg === '--rotate' ||
          arg === '--flush',
      ),
  ],
  [
    'sysctl',
    args =>
      !args.some(arg => arg === '-w' || arg === '--write' || arg === '-p' || arg.includes('=')),
  ],
  ['crontab', args => args.length === 1 && args[0] === '-l'],
  [
    'ip',
    args => IP_READONLY_OBJECTS.has(args[0] ?? '') && !args.some(arg => IP_MUTATING_VERBS.has(arg)),
  ],
  ['ping', args => args.includes('-c')],
  ['nginx', args => args.length === 1 && NGINX_SAFE_FLAGS.has(args[0]!)],
  ['git', isReadonlyGit],
  ['systemctl', args => SYSTEMCTL_READONLY_SUBCOMMANDS.has(args[0] ?? '')],
  ['service', args => args[0] === '--status-all' || args[1] === 'status'],
  ['docker', isReadonlyContainer],
  ['podman', isReadonlyContainer],
  ['kubectl', isReadonlyKubectl],
  [
    'pm2',
    args => {
      const action = args[0] ?? ''
      return (
        PM2_READONLY_SUBCOMMANDS.has(action) || (action === 'logs' && args.includes('--nostream'))
      )
    },
  ],
  ['supervisorctl', args => args[0] === 'status'],
])

/** 判断单个已完成词法分段的命令是否严格属于免审批纯只读巡检操作。 */
export function isReadonlyCommandSegment(tokens: readonly string[]): boolean {
  const clean = stripLeadingEnvAssignments(tokens)
  if (clean.length === 0) return false
  const cmd = extractCommandName(clean[0])
  const args = clean.slice(1)
  if (PURE_READONLY_COMMANDS.has(cmd)) return true
  if (VERSION_ONLY_BINARIES.has(cmd)) {
    return args.length === 1 && VERSION_FLAGS.has(args[0]!)
  }
  const validator = READONLY_VALIDATORS.get(cmd)
  return validator ? validator(args) : false
}
