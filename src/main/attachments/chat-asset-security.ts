/**
 * 主进程聊天资产路径安全守卫与有界文件夹扫描器：校验敏感路径黑名单、阻断 UNC/设备路径与符号链接绕过、
 * 解析受控 ACP 附件与本机图片路径，并为拖入或选中的文件夹生成深度与条目数严格受限的目录树摘要。
 * 运行在 Electron 主进程；仅执行只读文件系统元数据与目录枚举，不持有持久句柄。
 */
import { createHash } from 'node:crypto'
import { realpath as fsRealpath, realpathSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import {
  DESKTOP_FOLDER_TREE_MAX_CHARS,
  DESKTOP_FOLDER_TREE_MAX_DEPTH,
  DESKTOP_FOLDER_TREE_MAX_ENTRIES,
  type DesktopAcpAssetRef,
  type DesktopFolderAttachment,
} from '../../shared/chat-assets.ts'

const realpath = promisify(fsRealpath.native)
const SHA256_ATTACHMENT_ID = /^sha256:([a-f0-9]{64})$/u
const TRUNCATED_FOOTER = '…（已按深度与条目上限截断）'
const WINDOWS_FORBIDDEN_LEAF_CHARS = /[<>:"|?*]/u
const WINDOWS_RESERVED_LEAF_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu

const SKIP_DIR_NAMES = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  'dist',
  'build',
  '.build',
  'out',
  '.next',
  '.nuxt',
  '.turbo',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  '.idea',
  '.vscode',
  'coverage',
  '.gradle',
  '.parcel-cache',
])

const SKIP_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])

/** 判断路径是否属于 Windows UNC 共享或设备/扩展长度路径，防止提前发起 SMB 连接或绕过前缀黑名单。 */
export function isUncOrDevicePath(value: string): boolean {
  return /^(?:\\\\|\/\/)/u.test(value)
}

function canonicalizeSyncBestEffort(value: string): string {
  const resolved = resolve(value)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

async function canonicalizeAsyncBestEffort(value: string): Promise<string> {
  const resolved = resolve(value)
  try {
    return await realpath(resolved)
  } catch {
    return resolved
  }
}

function comparablePath(value: string): string {
  const normalized = resolve(value)
  return process.platform === 'win32' || process.platform === 'darwin'
    ? normalized.toLowerCase()
    : normalized
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  const target = comparablePath(candidate)
  const root = comparablePath(ancestor)
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

function expandWithCanonical(paths: readonly string[]): string[] {
  const out = new Set<string>()
  for (const item of paths) {
    if (!item || item.trim() === '') continue
    const resolved = resolve(item)
    out.add(resolved)
    const canonical = canonicalizeSyncBestEffort(resolved)
    out.add(canonical)
  }
  return [...out]
}

function resolveSensitiveRoots(
  mydshHome: string,
  connectionSecretsDir?: string,
): {
  readonly homeRoots: readonly string[]
  readonly mydshRoots: readonly string[]
  readonly blockedAlways: readonly string[]
  readonly blockedFoldersOnly: readonly string[]
} {
  const home = homedir()
  const secretsDir = connectionSecretsDir ?? process.env.MYDSH_CONNECTION_SECRETS_DIR
  const rawBlockedAlways = [
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.gnupg'),
    join(home, '.kube'),
    join(mydshHome, 'config'),
    join(mydshHome, 'config', 'credentials.yaml'),
    join(mydshHome, 'data', 'credentials.yaml'),
    join(mydshHome, 'cache', 'updates'),
    ...(secretsDir ? [secretsDir] : []),
  ]
  if (process.platform === 'win32') {
    rawBlockedAlways.push(
      process.env.SystemRoot ?? 'C:\\Windows',
      process.env.ProgramData ?? 'C:\\ProgramData',
    )
  } else {
    rawBlockedAlways.push('/etc', '/private/etc', '/System', '/proc', '/dev', '/var/root')
  }
  const rawBlockedFoldersOnly = [
    home,
    mydshHome,
    join(mydshHome, 'data'),
    join(mydshHome, 'config'),
    ...(process.platform === 'win32'
      ? [
          process.env.ProgramFiles ?? 'C:\\Program Files',
          process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
        ]
      : [
          '/usr',
          '/bin',
          '/sbin',
          '/Library',
          '/private/var/db',
          '/private/var/root',
          '/private/var/audit',
          '/private/var/log',
        ]),
  ]
  return {
    homeRoots: expandWithCanonical([home]),
    mydshRoots: expandWithCanonical([mydshHome]),
    blockedAlways: expandWithCanonical(rawBlockedAlways),
    blockedFoldersOnly: expandWithCanonical(rawBlockedFoldersOnly),
  }
}

function isFilesystemRoot(canonicalPath: string): boolean {
  return parse(canonicalPath).root === canonicalPath
}

/** 校验资产文件路径未落入密钥或系统敏感目录；允许读取受管 ACP 附件目录内的真实图片。 */
export function assertSafeChatAssetPath(
  canonicalPath: string,
  mydshHome: string,
  acpDataRoot: string,
  options?: { readonly blockPrivateFolders?: boolean; readonly connectionSecretsDir?: string },
): void {
  if (isUncOrDevicePath(canonicalPath)) {
    throw new Error('出于安全限制，不允许访问网络共享或设备路径')
  }
  const acpAttachmentsRoots = expandWithCanonical([join(acpDataRoot, 'attachments')])
  if (acpAttachmentsRoots.some(root => isSameOrInside(canonicalPath, root))) return
  const { blockedAlways, blockedFoldersOnly, homeRoots } = resolveSensitiveRoots(
    mydshHome,
    options?.connectionSecretsDir,
  )
  for (const blocked of blockedAlways) {
    if (isSameOrInside(canonicalPath, blocked)) {
      throw new Error('出于安全限制，不允许访问系统目录或凭据敏感路径')
    }
  }
  if (options?.blockPrivateFolders) {
    for (const blocked of blockedFoldersOnly) {
      if (homeRoots.some(homeRoot => comparablePath(blocked) === comparablePath(homeRoot))) continue
      if (isSameOrInside(canonicalPath, blocked)) {
        throw new Error('出于安全限制，不允许定位系统目录或 MyDSH 私有数据目录')
      }
    }
  }
}

/** 校验待附加到聊天输入框的本机目录不属于根目录、用户主目录根、敏感目录或其包含敏感目录的上级目录。 */
export function assertSafeAttachedFolderPath(
  canonicalPath: string,
  mydshHome: string,
  connectionSecretsDir?: string,
): void {
  if (isUncOrDevicePath(canonicalPath)) {
    throw new Error('不支持附加网络共享或设备路径')
  }
  if (isFilesystemRoot(canonicalPath)) {
    throw new Error('不支持附加磁盘根目录')
  }
  const { homeRoots, mydshRoots, blockedAlways, blockedFoldersOnly } = resolveSensitiveRoots(
    mydshHome,
    connectionSecretsDir,
  )
  if (homeRoots.some(home => comparablePath(canonicalPath) === comparablePath(home))) {
    throw new Error('不支持直接附加用户主目录，请选择具体的子文件夹')
  }
  for (const blocked of [...blockedAlways, ...blockedFoldersOnly]) {
    if (homeRoots.some(home => comparablePath(blocked) === comparablePath(home))) continue
    if (isSameOrInside(canonicalPath, blocked)) {
      throw new Error('不支持附加系统目录、凭据目录或 MyDSH 私有数据目录')
    }
  }
  // 禁止附加会包裹系统/凭据目录或 `~/.mydsh` 的宽泛上级目录（如 `/Users`、`C:\Users`、`/private`、`/var`）。
  for (const sensitive of [...blockedAlways, ...mydshRoots]) {
    if (isSameOrInside(sensitive, canonicalPath)) {
      throw new Error('不支持附加包含系统目录、凭据目录或 MyDSH 私有目录的上级路径')
    }
  }
}

/** 清洗并校验单层安全文件名，阻断路径分隔符、控制字符与 Windows 保留设备名。 */
export function assertSafeLeafName(rawName: string): string {
  const name = rawName.trim()
  if (
    !name ||
    name === '.' ||
    name === '..' ||
    name.length > 255 ||
    name.includes('/') ||
    name.includes('\\') ||
    WINDOWS_FORBIDDEN_LEAF_CHARS.test(name) ||
    WINDOWS_RESERVED_LEAF_NAME.test(name)
  ) {
    throw new Error('附件文件名无效')
  }
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) throw new Error('附件文件名包含非法控制字符')
  }
  return name
}

/** 按内容寻址规则解析受管 ACP 附件目录内的真实文件路径，防止路径穿越与软链根不匹配。 */
export async function resolveAcpStoredAssetPath(
  acpDataRoot: string,
  ref: DesktopAcpAssetRef,
): Promise<string> {
  const match = SHA256_ATTACHMENT_ID.exec(ref.attachmentId)
  if (!match?.[1]) throw new Error('ACP 附件标识格式无效')
  const safeName = assertSafeLeafName(ref.name)
  const attachmentsRoot = await canonicalizeAsyncBestEffort(join(acpDataRoot, 'attachments'))
  const target = join(attachmentsRoot, match[1].slice(0, 2), match[1], safeName)
  const canonical = await realpath(target).catch(() => {
    throw new Error(`附件「${safeName}」已不存在或已被清理`)
  })
  if (isUncOrDevicePath(canonical) || !isSameOrInside(canonical, attachmentsRoot)) {
    throw new Error('ACP 附件路径越界')
  }
  return canonical
}

/** 将本机绝对路径或相对 `projectCwd` 的路径规范化为真实路径并完成敏感目录校验。 */
export async function resolveSafeLocalAssetPath(input: {
  readonly filePath: string
  readonly projectCwd?: string | undefined
  readonly mydshHome: string
  readonly acpDataRoot: string
  readonly blockPrivateFolders?: boolean
  readonly connectionSecretsDir?: string
}): Promise<string> {
  const trimmed = input.filePath.trim()
  if (!trimmed || trimmed.length > 4_096 || trimmed.includes('\0') || isUncOrDevicePath(trimmed)) {
    throw new Error('资产文件路径无效')
  }
  let candidate = trimmed
  let canonicalProjectRoot: string | undefined
  if (!isAbsolute(candidate)) {
    if (
      !input.projectCwd ||
      !isAbsolute(input.projectCwd) ||
      input.projectCwd.includes('\0') ||
      isUncOrDevicePath(input.projectCwd)
    ) {
      throw new Error('相对路径资产缺少有效的项目根目录')
    }
    canonicalProjectRoot = await canonicalizeAsyncBestEffort(input.projectCwd)
    candidate = resolve(canonicalProjectRoot, candidate)
  }
  const canonical = await realpath(candidate).catch(() => {
    throw new Error('目标文件已不存在或无法访问')
  })
  if (canonicalProjectRoot && !isSameOrInside(canonical, canonicalProjectRoot)) {
    throw new Error('相对路径资产不允许越出当前项目目录')
  }
  assertSafeChatAssetPath(canonical, input.mydshHome, input.acpDataRoot, {
    ...(input.blockPrivateFolders ? { blockPrivateFolders: true } : {}),
    ...(input.connectionSecretsDir ? { connectionSecretsDir: input.connectionSecretsDir } : {}),
  })
  return canonical
}

interface TreeScanState {
  lines: string[]
  entryCount: number
  truncated: boolean
  chars: number
}

async function scanDirectoryLevel(
  dirPath: string,
  depth: number,
  state: TreeScanState,
  blockedAlways: readonly string[],
): Promise<void> {
  if (depth > DESKTOP_FOLDER_TREE_MAX_DEPTH || state.truncated) return
  let rawEntries
  try {
    rawEntries = await readdir(dirPath, { withFileTypes: true })
  } catch {
    return
  }
  const entries = rawEntries
    .filter(entry => !SKIP_FILE_NAMES.has(entry.name))
    .toSorted((left, right) => {
      const leftDir = left.isDirectory() ? 0 : 1
      const rightDir = right.isDirectory() ? 0 : 1
      if (leftDir !== rightDir) return leftDir - rightDir
      return left.name.localeCompare(right.name)
    })
  const indent = '  '.repeat(depth - 1)
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const isDir = entry.isDirectory()
    if (isDir && SKIP_DIR_NAMES.has(entry.name)) continue
    const childPath = join(dirPath, entry.name)
    if (blockedAlways.some(blocked => isSameOrInside(childPath, blocked))) continue
    const line = `${indent}${entry.name}${isDir ? '/' : ''}`
    if (
      state.entryCount >= DESKTOP_FOLDER_TREE_MAX_ENTRIES ||
      state.chars + line.length + 1 > DESKTOP_FOLDER_TREE_MAX_CHARS
    ) {
      state.truncated = true
      return
    }
    state.lines.push(line)
    state.entryCount += 1
    state.chars += line.length + 1
    if (isDir && depth < DESKTOP_FOLDER_TREE_MAX_DEPTH) {
      // oxlint-disable-next-line no-await-in-loop -- 深度优先严格维护有界条目顺序与截断上限。
      await scanDirectoryLevel(childPath, depth + 1, state, blockedAlways)
    }
  }
}

/** 校验并扫描单个本机目录，返回带唯一标识与有界目录树摘要的文件夹附件对象。 */
export async function buildBoundedFolderAttachment(
  rawPath: string,
  mydshHome: string,
  connectionSecretsDir?: string,
): Promise<DesktopFolderAttachment> {
  if (
    !rawPath ||
    rawPath.length > 4_096 ||
    rawPath.includes('\0') ||
    isUncOrDevicePath(rawPath) ||
    !isAbsolute(rawPath)
  ) {
    throw new Error('文件夹路径必须是有效的本机绝对路径')
  }
  const canonical = await realpath(rawPath).catch(() => {
    throw new Error('无法解析文件夹真实路径')
  })
  const targetStat = await stat(canonical).catch(() => {
    throw new Error('无法读取所选文件夹')
  })
  if (!targetStat.isDirectory()) {
    throw new Error('所选路径不是有效文件夹')
  }
  assertSafeAttachedFolderPath(canonical, mydshHome, connectionSecretsDir)
  const { blockedAlways } = resolveSensitiveRoots(mydshHome, connectionSecretsDir)
  const state: TreeScanState = { lines: [], entryCount: 0, truncated: false, chars: 0 }
  await scanDirectoryLevel(canonical, 1, state, blockedAlways)
  const name = basename(canonical) || basename(dirname(canonical)) || canonical
  const id = `folder:${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`
  const summaryLines = state.truncated ? [...state.lines, TRUNCATED_FOOTER] : state.lines
  return {
    id,
    name,
    path: canonical,
    fileUri: pathToFileURL(canonical).href,
    entryCount: state.entryCount,
    truncated: state.truncated,
    treeSummary: summaryLines.join('\n'),
  }
}
