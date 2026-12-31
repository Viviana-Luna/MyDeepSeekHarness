/**
 * 文件与目录图标语义注册表：运行在 renderer。
 * 根据目录条目的类型、语义目录名、特殊文件名或扩展名返回统一的图标标识、色调、无障碍标签与短字标。
 * 本模块仅包含只读查找表与纯函数，不持有运行时资源。
 */
import type { DirectoryEntry } from '../project-workspace/project-types.ts'

/** 文件树支持的图标逻辑标识。 */
export type FileIconName =
  | 'archive'
  | 'code'
  | 'config'
  | 'container'
  | 'data'
  | 'file'
  | 'folder'
  | 'folder-archive'
  | 'folder-assets'
  | 'folder-build'
  | 'folder-config'
  | 'folder-docs'
  | 'folder-source'
  | 'folder-test'
  | 'folder-sensitive'
  | 'image'
  | 'lock'
  | 'markdown'
  | 'react'
  | 'symlink'
  | 'terminal'
  | 'text'

/** 图标对应的语义视觉色调分组。 */
export type FileIconTone =
  | 'archive'
  | 'assets'
  | 'build'
  | 'config'
  | 'data'
  | 'docs'
  | 'language'
  | 'muted'
  | 'sensitive'
  | 'source'
  | 'test'

/** 单个文件树条目的图标呈现描述。 */
export interface FileIconDescriptor {
  icon: FileIconName
  tone: FileIconTone
  label: string
  glyph?: string
}

interface DirectoryRule {
  readonly descriptor: FileIconDescriptor
  readonly names: readonly string[]
}

const DEFAULT_FOLDER_DESCRIPTOR: FileIconDescriptor = Object.freeze({
  icon: 'folder',
  tone: 'muted',
  label: '文件夹',
})

const DEFAULT_FILE_DESCRIPTOR: FileIconDescriptor = Object.freeze({
  icon: 'file',
  tone: 'muted',
  label: '文件',
})

const SYMLINK_DESCRIPTOR: FileIconDescriptor = Object.freeze({
  icon: 'symlink',
  tone: 'muted',
  label: '符号链接',
})

const DIRECTORY_RULES: readonly DirectoryRule[] = [
  {
    descriptor: { icon: 'folder-source', tone: 'source', label: '源代码文件夹' },
    names: ['app', 'apps', 'lib', 'libs', 'source', 'sources', 'src'],
  },
  {
    descriptor: { icon: 'folder-test', tone: 'test', label: '测试文件夹' },
    names: [
      '__tests__',
      'e2e',
      'integration-test',
      'integration-tests',
      'spec',
      'specs',
      'test',
      'tests',
    ],
  },
  {
    descriptor: { icon: 'folder-docs', tone: 'docs', label: '文档文件夹' },
    names: ['doc', 'docs', 'documentation'],
  },
  {
    descriptor: { icon: 'folder-config', tone: 'config', label: '配置文件夹' },
    names: ['.config', 'config', 'configs', 'configuration'],
  },
  {
    descriptor: { icon: 'folder-assets', tone: 'assets', label: '资源文件夹' },
    names: ['asset', 'assets', 'image', 'images', 'public', 'resource', 'resources', 'static'],
  },
  {
    descriptor: { icon: 'folder-build', tone: 'build', label: '构建产物文件夹' },
    names: ['.next', '.output', 'build', 'coverage', 'dist', 'miniapp-dist', 'out', 'target'],
  },
  {
    descriptor: { icon: 'folder-archive', tone: 'archive', label: '归档文件夹' },
    names: ['archive', 'archives', 'backup', 'backups'],
  },
  {
    descriptor: { icon: 'folder-sensitive', tone: 'sensitive', label: '敏感文件夹' },
    names: ['.ssh', 'credential', 'credentials', 'key', 'keys', 'private', 'secret', 'secrets'],
  },
]

const DIRECTORY_DESCRIPTOR_INDEX: ReadonlyMap<string, FileIconDescriptor> = (() => {
  const index = new Map<string, FileIconDescriptor>()
  for (const rule of DIRECTORY_RULES) {
    for (const dirName of rule.names) index.set(dirName, rule.descriptor)
  }
  return index
})()

interface FilenamePatternRule {
  readonly match: (lowerName: string) => boolean
  readonly descriptor: FileIconDescriptor
}

const LOCKFILE_NAMES: ReadonlySet<string> = new Set([
  'cargo.lock',
  'composer.lock',
  'go.sum',
  'package-lock.json',
  'pnpm-lock.yaml',
  'poetry.lock',
  'yarn.lock',
])

const ARCHIVE_EXTENSION_PATTERN = /\.(?:7z|bz2|gz|rar|tar|tgz|xz|zip)$/iu

const SPECIAL_FILENAME_RULES: readonly FilenamePatternRule[] = [
  {
    match: name => LOCKFILE_NAMES.has(name),
    descriptor: { icon: 'lock', tone: 'config', label: '依赖锁文件' },
  },
  {
    match: name => name === '.env' || name.startsWith('.env.'),
    descriptor: { icon: 'lock', tone: 'sensitive', label: '环境配置文件', glyph: 'ENV' },
  },
  {
    match: name => name === 'dockerfile' || name.startsWith('dockerfile.'),
    descriptor: { icon: 'container', tone: 'build', label: '容器构建文件' },
  },
  {
    match: name => name.startsWith('readme.'),
    descriptor: { icon: 'markdown', tone: 'docs', label: '项目说明文件', glyph: 'MD' },
  },
  {
    match: name => ARCHIVE_EXTENSION_PATTERN.test(name),
    descriptor: { icon: 'archive', tone: 'archive', label: '压缩归档文件' },
  },
]

const EXTENSION_DESCRIPTORS: Readonly<Record<string, FileIconDescriptor>> = Object.freeze({
  '.bash': { icon: 'terminal', tone: 'language', label: 'Shell 脚本', glyph: 'SH' },
  '.cjs': { icon: 'code', tone: 'language', label: 'JavaScript 文件', glyph: 'JS' },
  '.css': { icon: 'code', tone: 'language', label: 'CSS 文件', glyph: 'CSS' },
  '.fish': { icon: 'terminal', tone: 'language', label: 'Shell 脚本', glyph: 'SH' },
  '.gif': { icon: 'image', tone: 'assets', label: '图像文件' },
  '.go': { icon: 'code', tone: 'language', label: 'Go 文件', glyph: 'GO' },
  '.htm': { icon: 'code', tone: 'language', label: 'HTML 文件', glyph: 'HT' },
  '.html': { icon: 'code', tone: 'language', label: 'HTML 文件', glyph: 'HT' },
  '.java': { icon: 'code', tone: 'language', label: 'Java 文件', glyph: 'J' },
  '.jpeg': { icon: 'image', tone: 'assets', label: '图像文件' },
  '.jpg': { icon: 'image', tone: 'assets', label: '图像文件' },
  '.js': { icon: 'code', tone: 'language', label: 'JavaScript 文件', glyph: 'JS' },
  '.json': { icon: 'data', tone: 'data', label: 'JSON 文件', glyph: '{}' },
  '.jsonc': { icon: 'data', tone: 'data', label: 'JSON 文件', glyph: '{}' },
  '.jsx': { icon: 'react', tone: 'language', label: 'React 文件' },
  '.kt': { icon: 'code', tone: 'language', label: 'Kotlin 文件', glyph: 'KT' },
  '.kts': { icon: 'code', tone: 'language', label: 'Kotlin 文件', glyph: 'KT' },
  '.less': { icon: 'code', tone: 'language', label: 'Less 文件', glyph: 'CSS' },
  '.log': { icon: 'text', tone: 'muted', label: '日志文件' },
  '.md': { icon: 'markdown', tone: 'docs', label: 'Markdown 文件', glyph: 'MD' },
  '.mdx': { icon: 'markdown', tone: 'docs', label: 'MDX 文件', glyph: 'MDX' },
  '.mjs': { icon: 'code', tone: 'language', label: 'JavaScript 文件', glyph: 'JS' },
  '.mts': { icon: 'code', tone: 'language', label: 'TypeScript 文件', glyph: 'TS' },
  '.png': { icon: 'image', tone: 'assets', label: '图像文件' },
  '.py': { icon: 'code', tone: 'language', label: 'Python 文件', glyph: 'PY' },
  '.rs': { icon: 'code', tone: 'language', label: 'Rust 文件', glyph: 'RS' },
  '.sass': { icon: 'code', tone: 'language', label: 'Sass 文件', glyph: 'CSS' },
  '.scss': { icon: 'code', tone: 'language', label: 'SCSS 文件', glyph: 'CSS' },
  '.sh': { icon: 'terminal', tone: 'language', label: 'Shell 脚本', glyph: 'SH' },
  '.sql': { icon: 'data', tone: 'data', label: 'SQL 文件', glyph: 'SQL' },
  '.svg': { icon: 'image', tone: 'assets', label: 'SVG 图像文件' },
  '.toml': { icon: 'config', tone: 'config', label: 'TOML 配置文件', glyph: 'TM' },
  '.ts': { icon: 'code', tone: 'language', label: 'TypeScript 文件', glyph: 'TS' },
  '.tsx': { icon: 'react', tone: 'language', label: 'React TypeScript 文件' },
  '.txt': { icon: 'text', tone: 'muted', label: '文本文件' },
  '.vue': { icon: 'code', tone: 'language', label: 'Vue 文件', glyph: 'VUE' },
  '.webp': { icon: 'image', tone: 'assets', label: '图像文件' },
  '.yaml': { icon: 'config', tone: 'config', label: 'YAML 配置文件', glyph: 'YML' },
  '.yml': { icon: 'config', tone: 'config', label: 'YAML 配置文件', glyph: 'YML' },
  '.zsh': { icon: 'terminal', tone: 'language', label: 'Shell 脚本', glyph: 'SH' },
})

function extractLowerExtension(lowerName: string): string {
  const dotIndex = lowerName.lastIndexOf('.')
  return dotIndex > 0 ? lowerName.slice(dotIndex) : ''
}

/**
 * 根据目录条目的种类与名称解析对应的图标描述。
 * 未命中任何特殊规则时回退为默认文件夹或默认文件图标。
 */
export function describeFileIcon(entry: DirectoryEntry): FileIconDescriptor {
  if (entry.kind === 'symlink') return SYMLINK_DESCRIPTOR
  const lowerName = entry.name.toLowerCase()
  if (entry.kind === 'directory') {
    return DIRECTORY_DESCRIPTOR_INDEX.get(lowerName) ?? DEFAULT_FOLDER_DESCRIPTOR
  }
  for (const rule of SPECIAL_FILENAME_RULES) {
    if (rule.match(lowerName)) return rule.descriptor
  }
  return EXTENSION_DESCRIPTORS[extractLowerExtension(lowerName)] ?? DEFAULT_FILE_DESCRIPTOR
}
