/**
 * 代码跳转与路径校验纯函数：运行在 renderer。
 * 提供文件新建/重命名的即时路径校验、光标处相对导入与标识符提取、候选导入路径推导，
 * 以及当前文档内轻量符号声明扫描，不依赖外部 LSP 或 Node API。
 */

const MAX_PATH_LENGTH = 4_096
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu
const ILLEGAL_SEGMENT_CHARS = /[<>:"|?*]/u
const IDENTIFIER_CHAR = /[\p{L}\p{N}_$]/u
const IDENTIFIER_START = /^[\p{L}_$]/u

const IGNORED_KEYWORDS = new Set([
  'abstract',
  'as',
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'declare',
  'default',
  'def',
  'delete',
  'do',
  'elif',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'fn',
  'for',
  'from',
  'func',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'match',
  'new',
  'none',
  'null',
  'of',
  'package',
  'pass',
  'private',
  'protected',
  'pub',
  'public',
  'readonly',
  'return',
  'self',
  'static',
  'struct',
  'super',
  'switch',
  'this',
  'throw',
  'trait',
  'true',
  'try',
  'type',
  'typeof',
  'undefined',
  'use',
  'var',
  'void',
  'while',
  'with',
  'yield',
])

const EXTENSION_CANDIDATES = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.css',
  '.scss',
  '.md',
  '.py',
  '.go',
  '.rs',
  '.h',
  '.hpp',
  '.c',
  '.cpp',
] as const

const INDEX_CANDIDATES = [
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.js',
  '/index.jsx',
  '/index.mjs',
  '/index.cjs',
  '/index.css',
] as const

const JS_TO_TS_EXTENSION_MAP: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '.js': ['.ts', '.tsx', '.js', '.jsx'],
  '.jsx': ['.tsx', '.ts', '.jsx', '.js'],
  '.mjs': ['.mts', '.ts', '.mjs'],
  '.cjs': ['.cts', '.ts', '.cjs'],
})

/** 当前文档内命中的局部符号声明位置。 */
export interface LocalSymbolMatch {
  readonly line: number
  readonly column: number
  readonly preview: string
}

/** 将用户输入的相对路径归一化为正斜杠形式并去掉首尾空白与末尾斜杠。 */
export function normalizeProjectRelativePathInput(raw: string): string {
  return raw.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
}

/** 即时校验用户在文件树弹窗中输入的项目相对路径，合法时返回 null。 */
export function validateProjectRelativePathInput(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return '请输入路径名称'
  if (trimmed.length > MAX_PATH_LENGTH) return '路径长度超过上限'
  if (trimmed.includes('\0')) return '路径包含非法空字符'
  if (/^[A-Za-z]:/u.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    return '请输入相对于当前项目根目录的路径'
  }
  const normalized = normalizeProjectRelativePathInput(trimmed)
  if (normalized === '') return '请输入有效路径'
  const segments = normalized.split('/')
  for (const segment of segments) {
    if (segment === '') return '路径不能包含连续斜杠或空白目录段'
    if (segment === '.' || segment === '..') return '路径不能包含 . 或 ..'
    if (segment.toLowerCase() === '.git') return '不支持直接修改 .git 目录'
    if (ILLEGAL_SEGMENT_CHARS.test(segment) || WINDOWS_RESERVED_NAME.test(segment)) {
      return `路径包含不受支持的字符或系统保留名：${segment}`
    }
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      return `名称不能以点号或空格结尾：${segment}`
    }
  }
  return null
}

function isRelativeImportSpecifier(specifier: string, allowBareInclude: boolean): boolean {
  if (specifier.startsWith('./') || specifier.startsWith('../')) return true
  if (allowBareInclude && !specifier.startsWith('/') && !/^[A-Za-z]:/u.test(specifier)) {
    return specifier.length > 0 && !specifier.includes('://')
  }
  return false
}

/**
 * 提取光标所在位置处的相对导入路径（如 ES import/export、require、动态 import、CSS @import、#include）。
 * 仅当光标落在引号字面量区间内时命中，避免干扰对导入符号本身的跳转定义。
 */
export function extractImportSpecifierAt(lineText: string, column: number): string | null {
  if (column <= 0 || lineText.trim() === '') return null
  const patterns: readonly { readonly regex: RegExp; readonly allowBareInclude: boolean }[] = [
    {
      regex:
        /\b(?:from|import)\s+(['"])([^'"]+)\1|\b(?:require|import)\s*\(\s*(['"])([^'"]+)\3\s*\)|@import\s+(?:url\(\s*)?(['"])([^'"]+)\5/gu,
      allowBareInclude: false,
    },
    {
      regex: /^\s*#include\s*"([^"]+)"/gu,
      allowBareInclude: true,
    },
  ]
  for (const { regex, allowBareInclude } of patterns) {
    for (const match of lineText.matchAll(regex)) {
      const full = match[0]
      const specifier = match[2] ?? match[4] ?? match[6] ?? match[1]
      if (!specifier || !isRelativeImportSpecifier(specifier, allowBareInclude)) continue
      const innerOffset = full.indexOf(specifier)
      if (innerOffset < 0) continue
      const startCol = (match.index ?? 0) + innerOffset
      const endCol = startCol + specifier.length + 2
      if (column >= startCol && column <= endCol) {
        return specifier
      }
    }
  }
  return null
}

function resolveRelativeBasePath(fromRelativePath: string, specifier: string): string | null {
  const cleanSpecifier = specifier.split(/[?#]/u, 1)[0] ?? ''
  if (cleanSpecifier === '') return null
  const parentSegments = fromRelativePath.replaceAll('\\', '/').split('/').slice(0, -1)
  const resolved = [...parentSegments]
  for (const part of cleanSpecifier.replaceAll('\\', '/').split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (resolved.length === 0) return null
      resolved.pop()
      continue
    }
    resolved.push(part)
  }
  return resolved.length === 0 ? null : resolved.join('/')
}

/** 基于来源文件与相对导入说明符推导按优先级排序的候选项目内文件路径。 */
export function candidateImportPaths(
  fromRelativePath: string,
  specifier: string,
): readonly string[] {
  const base = resolveRelativeBasePath(fromRelativePath, specifier)
  if (base === null) return []
  const candidates: string[] = []
  const pushUnique = (path: string) => {
    if (!candidates.includes(path)) candidates.push(path)
  }
  const lastSegment = base.split('/').at(-1) ?? ''
  const dotIndex = lastSegment.lastIndexOf('.')
  const extension = dotIndex > 0 ? lastSegment.slice(dotIndex).toLowerCase() : ''
  const mappedExtensions = extension !== '' ? JS_TO_TS_EXTENSION_MAP[extension] : undefined
  if (mappedExtensions !== undefined) {
    const stem = base.slice(0, -extension.length)
    for (const ext of mappedExtensions) pushUnique(`${stem}${ext}`)
    return candidates
  }
  if (extension !== '') {
    pushUnique(base)
    return candidates
  }
  for (const ext of EXTENSION_CANDIDATES) pushUnique(`${base}${ext}`)
  for (const indexSuffix of INDEX_CANDIDATES) pushUnique(`${base}${indexSuffix}`)
  pushUnique(base)
  return candidates
}

/** 提取光标所在行列对应的代码标识符；忽略语言关键字与非标识符字符。 */
export function extractIdentifierAt(lineText: string, column: number): string | null {
  if (lineText === '' || column <= 0) return null
  let index = Math.min(Math.max(column - 1, 0), lineText.length - 1)
  if (!IDENTIFIER_CHAR.test(lineText[index] ?? '')) {
    if (index > 0 && IDENTIFIER_CHAR.test(lineText[index - 1] ?? '')) {
      index -= 1
    } else {
      return null
    }
  }
  let start = index
  while (start > 0 && IDENTIFIER_CHAR.test(lineText[start - 1] ?? '')) start -= 1
  let end = index + 1
  while (end < lineText.length && IDENTIFIER_CHAR.test(lineText[end] ?? '')) end += 1
  const identifier = lineText.slice(start, end)
  if (identifier === '' || identifier.length > 128 || !IDENTIFIER_START.test(identifier)) {
    return null
  }
  return IGNORED_KEYWORDS.has(identifier) ? null : identifier
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** 在当前文本内容中查找指定符号的声明位置（支持主流前后端语言语法）。 */
export function findLocalSymbolDefinitions(
  content: string,
  symbol: string,
): readonly LocalSymbolMatch[] {
  if (symbol === '' || !IDENTIFIER_START.test(symbol)) return []
  const escaped = escapeRegex(symbol)
  const declarationKeywords =
    '(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?' +
    '(?:function\\*?|class|interface|type|enum|const|let|var|def|fn|struct|trait|func|record|namespace|module)'
  const matcher = new RegExp(
    `(?:^\\s*${declarationKeywords}\\s+(${escaped})\\b` +
      `|^\\s*pub(?:\\([^)]*\\))?\\s+(?:async\\s+)?(?:fn|struct|enum|trait|type|const|mod)\\s+(${escaped})\\b` +
      `|^\\s*func\\s*\\([^)]*\\)\\s*(${escaped})\\b` +
      `|^\\s*(?:public|private|protected|static|readonly|override|async|get|set|\\s)*(${escaped})\\s*(?:<[^>]*>)?\\s*\\([^;]*\\)\\s*(?::[^{;]+)?\\{)`,
    'u',
  )
  const lines = content.split(/\r?\n/u)
  const matches: LocalSymbolMatch[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (!line.includes(symbol)) continue
    const hit = matcher.exec(line)
    if (hit === null) continue
    const symbolOffset = line.indexOf(symbol)
    matches.push({
      line: index + 1,
      column: symbolOffset >= 0 ? symbolOffset + 1 : 1,
      preview: line.trim().slice(0, 200),
    })
  }
  return matches
}
