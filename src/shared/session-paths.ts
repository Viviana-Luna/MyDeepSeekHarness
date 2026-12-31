/**
 * 会话日志在本地数据目录中的物理路径编码规则。
 *
 * 在后台会话存储、导入导出与主进程诊断工具间共享，保持与 DSH JSONL 目录布局严格一致：
 * 会话目录名对会话标识做逐字符可逆转义，项目目录名基于工作目录折叠并截断，避免破坏父子会话索引。
 * 本模块仅包含纯函数与正则常量，不持有任何文件系统句柄。
 */

/** 会话主日志文件命名模式：匹配 `session.jsonl`、`session.vN.jsonl` 及其 `.zstd` 压缩后缀。 */
export const SESSION_LOG_GENERATION = /^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$/u

const SAFE_SEGMENT_CHAR = /^[A-Za-z0-9._-]$/u
const MAX_PROJECT_KEY_LENGTH = 251

function encodePathSegmentCharacters(raw: string): string {
  let encoded = ''
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index]!
    if (SAFE_SEGMENT_CHAR.test(ch)) {
      encoded += ch
    } else {
      encoded += `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`
    }
  }
  return encoded
}

/**
 * 将会话标识编码为 `sessions/<项目>/<会话>` 布局中的安全目录段名，保留原始会话标识不变。
 * @throws 当会话标识为空字符串时抛出中文错误。
 */
export function sessionDirectorySegment(raw: string): string {
  if (raw.length === 0) {
    throw new Error('会话标识不能为空。')
  }
  // 单独转义 `.` 与 `..`，防止在文件系统上被解析为当前目录或上级目录引用。
  if (raw === '.' || raw === '..') {
    return raw.replaceAll('.', '~002E')
  }
  return encodePathSegmentCharacters(raw)
}

/**
 * 将会话工作目录（cwd）编码为 `sessions/<项目>/<会话>` 中的项目目录键。
 * 缺失 cwd 的会话统一归入 `_no-cwd`；路径分隔符与盘符冒号折叠为连字符并截断至 251 字符。
 */
export function sessionProjectDirectoryKey(cwd?: string): string {
  if (cwd === undefined) return '_no-cwd'
  const collapsed = encodePathSegmentCharacters(cwd.replace(/[/\\:]+/gu, '-'))
  const trimmed = collapsed.replace(/^-+/u, '')
  const body = (trimmed.length > 0 ? trimmed : 'root').slice(0, MAX_PROJECT_KEY_LENGTH)
  return `--${body}--`
}
