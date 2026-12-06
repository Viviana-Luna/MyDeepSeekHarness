/**
 * Markdown 预览纯函数辅助：解析 YAML Frontmatter、相对项目路径、GitHub 提示块与标题锚点。
 * 运行在 renderer；无 DOM、React 或 IPC 副作用。
 */
import { parentDirectory } from '../project-workspace/workspace-project.ts'

/** Frontmatter 键值条目。 */
export interface MarkdownFrontmatterEntry {
  readonly key: string
  readonly value: string
}

/** GitHub 风格提示块类型标识。 */
export type MarkdownCalloutKind = 'note' | 'tip' | 'important' | 'warning' | 'caution'

/** 解析后的 GitHub 提示块元数据。 */
export interface MarkdownCalloutMeta {
  readonly kind: MarkdownCalloutKind
  readonly label: string
  readonly remainder: string
}

const CALLOUT_LABELS: Readonly<Record<MarkdownCalloutKind, string>> = Object.freeze({
  note: '说明',
  tip: '提示',
  important: '重要',
  warning: '注意',
  caution: '警告',
})

const FRONTMATTER_BLOCK = /^---\r?\n([\s\S]{1,4000}?)\r?\n---(?:\r?\n|$)/u
const CALLOUT_HEADER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n)?([\s\S]*)$/iu

/** 提取文档开头的简单 YAML Frontmatter 键值对；结构不符合键值形式时原样保留正文。 */
export function extractMarkdownFrontmatter(source: string): {
  readonly entries: readonly MarkdownFrontmatterEntry[]
  readonly body: string
} {
  const match = FRONTMATTER_BLOCK.exec(source)
  if (match === null) return { entries: [], body: source }
  const rawBlock = match[1] ?? ''
  const lines = rawBlock.split(/\r?\n/u).filter(line => line.trim() !== '')
  if (lines.length === 0 || lines.length > 30) return { entries: [], body: source }
  const entries: MarkdownFrontmatterEntry[] = []
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon <= 0) return { entries: [], body: source }
    const key = line.slice(0, colon).trim()
    const value = line
      .slice(colon + 1)
      .trim()
      .replace(/^["']|["']$/gu, '')
    if (!/^[\w.-]+$/u.test(key)) return { entries: [], body: source }
    entries.push({ key, value })
  }
  return { entries, body: source.slice(match[0].length) }
}

/** 识别引用块首段的 GitHub 提示块标记（如 `[!NOTE]`、`[!WARNING]`）。 */
export function parseMarkdownCalloutHeader(text: string): MarkdownCalloutMeta | null {
  const match = CALLOUT_HEADER.exec(text.trimStart())
  if (match === null) return null
  const kind = match[1]!.toLowerCase() as MarkdownCalloutKind
  return {
    kind,
    label: CALLOUT_LABELS[kind],
    remainder: match[2] ?? '',
  }
}

/** 将标题文本转换为稳定的文档内锚点标识（兼容中文与英文标题）。 */
export function slugifyMarkdownHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-|-$/gu, '')
}

/**
 * 将 Markdown 中相对当前文档的路径解析为项目内规范相对路径，并可选提取 `#L行号`。
 * 越出项目根目录或属于外部协议 / 纯锚点时返回 `null`。
 */
export function resolveMarkdownRelativePath(
  currentFilePath: string,
  rawHref: string,
): { readonly path: string; readonly line?: number } | null {
  const trimmed = rawHref.trim()
  if (trimmed === '' || trimmed.startsWith('#') || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(trimmed)) {
    return null
  }
  const hashIndex = trimmed.indexOf('#')
  const rawPathPart = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed
  const hashPart = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : ''
  const queryIndex = rawPathPart.indexOf('?')
  const cleanRawPath = queryIndex >= 0 ? rawPathPart.slice(0, queryIndex) : rawPathPart
  let decoded: string
  try {
    decoded = decodeURIComponent(cleanRawPath)
  } catch {
    decoded = cleanRawPath
  }
  if (decoded === '' || decoded.includes('\0') || decoded.includes('\\')) return null
  const baseSegments = decoded.startsWith('/')
    ? []
    : parentDirectory(currentFilePath).split('/').filter(Boolean)
  const resolved: string[] = [...baseSegments]
  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (resolved.length === 0) return null
      resolved.pop()
      continue
    }
    resolved.push(segment)
  }
  if (resolved.length === 0) return null
  const lineMatch = /^L(\d+)(?:-L\d+)?$/iu.exec(hashPart)
  const lineNumber = lineMatch === null ? undefined : Number(lineMatch[1])
  const validLine =
    lineNumber !== undefined && Number.isSafeInteger(lineNumber) && lineNumber > 0
      ? lineNumber
      : undefined
  return validLine === undefined
    ? { path: resolved.join('/') }
    : { path: resolved.join('/'), line: validLine }
}
