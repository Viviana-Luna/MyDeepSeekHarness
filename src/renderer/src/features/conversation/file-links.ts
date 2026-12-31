/**
 * 对话消息文件链接与路径解析工具：安全解析 Markdown 相对路径、`file://` 本地 URI、
 * 项目内相对路径规范化以及会话已知外部资产文件的唯一简称匹配。
 * 运行在 renderer；纯函数模块，不执行文件系统 I/O，实际权限与符号链接仍由主进程复核。
 */

/** 解析后的对话文件跳转目标（路径与可选起始行号）。 */
export interface ConversationFileTarget {
  readonly path: string
  readonly line?: number
}

const MAX_FILE_PATH_LENGTH = 4_096
const URI_SCHEME_PATTERN = /^[a-z][a-z\d+.-]*:/iu
const UNC_PREFIX_PATTERN = /^[\\/]{2}/u
const FILE_URI_PREFIX_PATTERN = /^file:\/\//iu
const WINDOWS_URI_DRIVE_PATTERN = /^\/[a-z]:\//iu
const LINE_ANCHOR_PATTERN = /^L([1-9]\d*)(?:-L([1-9]\d*))?$/u

function containsControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

function safeDecodeUri(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}

function parseLineRangeFragment(fragment: string): number | undefined {
  const match = LINE_ANCHOR_PATTERN.exec(fragment)
  if (match === null) return undefined
  const startLine = Number(match[1])
  const endLine = Number(match[2] ?? match[1])
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || endLine < startLine) {
    return undefined
  }
  return startLine
}

function attachOptionalLineAnchor(
  path: string,
  fullValue: string,
  hashIndex: number,
): ConversationFileTarget | undefined {
  if (hashIndex < 0) return { path }
  const line = parseLineRangeFragment(fullValue.slice(hashIndex + 1))
  return line === undefined ? undefined : { path, line }
}

function normalizeAssetPath(raw: string): string {
  return raw.replaceAll('\\', '/').replace(/^\/+([a-z]:\/)/iu, '$1')
}

function extractFileBasename(path: string): string {
  const normalized = normalizeAssetPath(path)
  return normalized.slice(normalized.lastIndexOf('/') + 1)
}

/**
 * 解析 Markdown 消息中的本地文件链接及可选 `#L10` / `#L10-L20` 行号锚点。
 * 拒绝带查询参数、控制字符、UNC 前缀或协议头的链接，不按扩展名限制文件类型。
 */
export function parseFileLink(value: string): ConversationFileTarget | undefined {
  const hashIndex = value.indexOf('#')
  const rawDestination = hashIndex < 0 ? value : value.slice(0, hashIndex)
  if (rawDestination.includes('?')) return undefined

  const decodedPath = safeDecodeUri(rawDestination)
  if (
    decodedPath === undefined ||
    decodedPath === '' ||
    containsControlChar(decodedPath) ||
    UNC_PREFIX_PATTERN.test(decodedPath) ||
    URI_SCHEME_PATTERN.test(decodedPath)
  ) {
    return undefined
  }
  return attachOptionalLineAnchor(decodedPath, value, hashIndex)
}

/**
 * 将路径规范化为项目接口接受的 POSIX 相对路径；越出根目录或含反斜杠/协议头时返回 `undefined`。
 * 实际访问权限与符号链接越界仍由主进程复核。
 */
export function projectRelativeFilePath(path: string, cwd?: string): string | undefined {
  if (
    path === '' ||
    path.length > MAX_FILE_PATH_LENGTH ||
    containsControlChar(path) ||
    path.includes('\\') ||
    URI_SCHEME_PATTERN.test(path) ||
    path.startsWith('//')
  ) {
    return undefined
  }

  let candidate = path
  const normalizedRoot = cwd?.replace(/\/+$/u, '')
  if (candidate.startsWith('/')) {
    if (normalizedRoot === undefined || !candidate.startsWith(`${normalizedRoot}/`)) {
      return undefined
    }
    candidate = candidate.slice(normalizedRoot.length + 1)
  }

  const stack: string[] = []
  for (const segment of candidate.split('/')) {
    if (segment === '..') {
      if (stack.length === 0) return undefined
      stack.pop()
      continue
    }
    if (segment !== '' && segment !== '.') {
      stack.push(segment)
    }
  }
  return stack.length > 0 ? stack.join('/') : undefined
}

/**
 * 解析本机 `file://` URI（兼容 macOS `/Users/...` 与 Windows `file:///C:/...`）及可选行号锚点。
 * 拒绝指向非本机主机的 UNC/远端 `file://` 地址。
 */
export function parseFileUri(value: string): ConversationFileTarget | undefined {
  if (!FILE_URI_PREFIX_PATTERN.test(value)) return undefined
  const hashIndex = value.indexOf('#')
  const rawDestination = hashIndex < 0 ? value : value.slice(0, hashIndex)
  if (rawDestination.includes('?')) return undefined

  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawDestination)
  } catch {
    return undefined
  }
  if (parsedUrl.protocol !== 'file:') return undefined
  // 拒绝指向非本机主机的远端/UNC file:// 路径。
  if (parsedUrl.hostname !== '' && parsedUrl.hostname.toLowerCase() !== 'localhost') {
    return undefined
  }

  let decodedPath = safeDecodeUri(parsedUrl.pathname)
  if (decodedPath === undefined) return undefined
  if (WINDOWS_URI_DRIVE_PATTERN.test(decodedPath)) {
    decodedPath = decodedPath.slice(1)
  }
  if (
    decodedPath === '' ||
    decodedPath.length > MAX_FILE_PATH_LENGTH ||
    containsControlChar(decodedPath)
  ) {
    return undefined
  }
  return attachOptionalLineAnchor(decodedPath, value, hashIndex)
}

/**
 * 在项目已知文件集合中解析文件提及或文件名简称。
 * 简称仅在全局唯一命中时返回规范相对路径，避免歧义被项目过滤掩盖。
 */
export function resolveFileMention(
  value: string,
  files: readonly string[],
  cwd?: string,
): string | undefined {
  const uniquePaths = [...new Set(files.map(file => projectRelativeFilePath(file, cwd) ?? file))]
  const exactRelative = projectRelativeFilePath(value, cwd)
  if (exactRelative !== undefined && uniquePaths.includes(exactRelative)) {
    return exactRelative
  }
  const byName = uniquePaths.filter(path => path.slice(path.lastIndexOf('/') + 1) === value)
  if (byName.length !== 1) return undefined
  return projectRelativeFilePath(byName[0]!, cwd)
}

/**
 * 在会话已知的项目外资产路径中解析绝对路径或唯一文件名简称（如代理生成的图片产物）。
 * 若可归属项目内文件或存在同名歧义则返回 `undefined`。
 */
export function resolveExternalAssetMention(
  value: string,
  files: readonly string[],
  cwd?: string,
): string | undefined {
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MAX_FILE_PATH_LENGTH || containsControlChar(trimmed)) {
    return undefined
  }
  if (resolveFileMention(trimmed, files, cwd) !== undefined) return undefined

  const externalCandidates = [
    ...new Set(
      files
        .map(path => normalizeAssetPath(path.trim()))
        .filter(path => path.length > 0 && projectRelativeFilePath(path, cwd) === undefined),
    ),
  ]
  if (externalCandidates.length === 0) return undefined

  const normalizedQuery = normalizeAssetPath(trimmed)
  if (externalCandidates.includes(normalizedQuery)) return normalizedQuery

  const byBasename = externalCandidates.filter(path => extractFileBasename(path) === trimmed)
  return byBasename.length === 1 ? byBasename[0] : undefined
}
