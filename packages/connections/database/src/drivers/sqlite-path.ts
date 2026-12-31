/**
 * SQLite 本地文件路径安全守卫：校验路径格式、拒绝 URI/内存库/UNC 路径与 WAL/SHM/Journal 临时文件，
 * 并通过规范化与 `realpath` 解析阻止直达或经符号链接逃逸至 MyDSH 私有配置、会话及凭据目录。
 * 运行在后台 Runtime，无持久状态或句柄保留。
 */
import { constants } from 'node:fs'
import { access, lstat, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const MAX_SQLITE_PATH_LENGTH = 4096
const TEMP_SUFFIX_RE = /(?:-wal|-shm|-journal)$/iu
const UNC_PREFIX_RE = /^(?:\\\\|\/\/)/u

function hasAsciiControlChar(value: string): boolean {
  for (let idx = 0; idx < value.length; idx += 1) {
    if (value.charCodeAt(idx) <= 0x1f) return true
  }
  return false
}

function normalizeCase(targetPath: string): string {
  // macOS APFS/HFS+ 与 Windows NTFS 默认大小写不敏感，必须统一小写后再做目录包含比对。
  return process.platform === 'win32' || process.platform === 'darwin'
    ? targetPath.toLowerCase()
    : targetPath
}

function isInsideRoot(rootDir: string, candidatePath: string): boolean {
  const rel = relative(normalizeCase(rootDir), normalizeCase(candidatePath))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

async function collectProtectedRoots(): Promise<string[]> {
  const candidates = [
    process.env.MYDSH_HOME,
    join(homedir(), '.mydsh'),
    process.env.MYDSH_CONNECTION_SECRETS_DIR,
    process.env.MYDSH_USER_DATA_DIR,
  ].filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)

  const roots = new Set<string>()
  const resolved = await Promise.all(
    candidates.map(async entry => {
      const abs = resolve(entry)
      const real = await realpath(abs).catch(() => undefined)
      return real ? [abs, real] : [abs]
    }),
  )
  for (const pair of resolved) {
    for (const item of pair) roots.add(item)
  }
  return [...roots]
}

function assertRawSqlitePathSyntax(rawPath: unknown): asserts rawPath is string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('请选择有效的 SQLite 数据库文件')
  }
  if (rawPath.length > MAX_SQLITE_PATH_LENGTH || hasAsciiControlChar(rawPath)) {
    throw new Error('SQLite 文件路径包含无效控制字符或超过长度限制')
  }
  if (/^file:/iu.test(rawPath) || rawPath.trim() === ':memory:') {
    throw new Error('SQLite 仅支持本地磁盘文件路径，不支持 URI 或内存数据库')
  }
  if (process.platform === 'win32' && UNC_PREFIX_RE.test(rawPath)) {
    throw new Error('SQLite 仅支持本地磁盘文件路径，不支持网络 UNC 路径')
  }
  if (!isAbsolute(rawPath)) {
    throw new Error('SQLite 数据库路径必须是绝对路径')
  }
  if (TEMP_SUFFIX_RE.test(rawPath)) {
    throw new Error('请选择 SQLite 主数据库文件，不能选择 -wal、-shm 或 -journal 临时文件')
  }
}

/**
 * 校验本地 SQLite 主数据库文件路径并返回经 `realpath` 规范化的真实路径。
 * @throws 路径格式非法、落入 MyDSH 私有目录（含软链逃逸）、不是普通文件或权限不足时抛出。
 */
export async function validateSqliteFilePath(
  rawPath: unknown,
  options: { writable?: boolean } = {},
): Promise<string> {
  assertRawSqlitePathSyntax(rawPath)
  const normalized = resolve(rawPath)
  const protectedRoots = await collectProtectedRoots()
  if (protectedRoots.some(root => isInsideRoot(root, normalized))) {
    throw new Error('禁止访问 MyDSH 内部数据或配置目录中的数据库文件')
  }

  let linkMeta
  try {
    linkMeta = await lstat(normalized)
  } catch {
    throw new Error('指定的 SQLite 数据库文件不存在或无法访问')
  }

  const canonical = await realpath(normalized)
  if (protectedRoots.some(root => isInsideRoot(root, canonical))) {
    throw new Error('禁止通过符号链接访问 MyDSH 内部数据或配置目录')
  }
  if (TEMP_SUFFIX_RE.test(canonical)) {
    throw new Error('请选择 SQLite 主数据库文件，不能指向临时日志文件')
  }

  const targetMeta = linkMeta.isSymbolicLink() ? await stat(canonical) : linkMeta
  if (!targetMeta.isFile()) {
    throw new Error('SQLite 路径必须指向普通文件，不能是目录或设备文件')
  }

  try {
    const mode = options.writable ? constants.R_OK | constants.W_OK : constants.R_OK
    await access(canonical, mode)
    if (options.writable) await access(dirname(canonical), constants.W_OK)
  } catch {
    throw new Error(
      options.writable
        ? '没有该 SQLite 文件或其所在目录的读写权限'
        : '没有读取该 SQLite 文件的权限',
    )
  }
  return canonical
}
