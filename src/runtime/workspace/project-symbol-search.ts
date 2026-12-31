/**
 * 轻量零依赖跨文件符号定义检索：借助随包固定 `ripgrep` 在项目目录内匹配多语言符号声明
 * （TS/JS/Python/Go/Rust/Java/C/C++），供代码编辑器的 `F12` 与 `Ctrl/Cmd+点击` 跳转定义使用。
 * 运行在后台 Runtime 进程；拥有短超时、输出上限与子进程终止清理，不依赖外部 LSP。
 */
import { spawn } from 'node:child_process'
import { dirname, isAbsolute } from 'node:path'
import type {
  WorkspaceContentMatch,
  WorkspaceContentSearchResult,
} from './workspace-index-service.ts'

const SYMBOL_IDENTIFIER = /^[\p{L}_$][\p{L}\p{N}_$]{0,127}$/u
const SYMBOL_SEARCH_TIMEOUT_MS = 5_000
const MAX_SYMBOL_MATCHES = 60
const MAX_SYMBOL_OUTPUT_BYTES = 2 * 1024 * 1024
const MAX_PREVIEW_CHARS = 240
const SYMBOL_RG_BASE_ARGS = [
  '--json',
  '--line-number',
  '--column',
  '--hidden',
  '--no-require-git',
  '--max-columns',
  '600',
  '--max-columns-preview',
  '--glob',
  '!.git',
  '--glob',
  '!**/.git/**',
  '--glob',
  '!node_modules',
  '--glob',
  '!**/node_modules/**',
  '--glob',
  '!dist/**',
  '--glob',
  '!out/**',
] as const

function terminateSilently(child: ReturnType<typeof spawn>): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill('SIGTERM')
  } catch {
    /* 子进程已结束时忽略终止错误。 */
  }
}

function sortSymbolMatches(
  items: readonly WorkspaceContentMatch[],
  currentRelativePath: string | undefined,
): WorkspaceContentMatch[] {
  return items.toSorted(
    (left, right) =>
      scoreMatch(right, currentRelativePath) - scoreMatch(left, currentRelativePath) ||
      left.relativePath.localeCompare(right.relativePath) ||
      left.line - right.line,
  )
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function safeRelativePath(raw: string): string | null {
  const normalized = raw.replaceAll('\\', '/').replace(/^\.\//u, '')
  if (
    normalized === '' ||
    normalized.includes('\0') ||
    normalized.startsWith('/') ||
    isAbsolute(normalized) ||
    normalized.split('/').includes('..')
  ) {
    return null
  }
  return normalized
}

/** 构造面向主流编程语言的符号声明匹配正则，降低普通引用噪音。 */
export function buildSymbolDefinitionPattern(symbol: string): string {
  const escaped = escapeRegex(symbol)
  const declarationKeywords =
    '(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?' +
    '(?:function\\*?|class|interface|type|enum|const|let|var|def|fn|struct|trait|func|record|namespace|module)'
  return (
    `(?:^\\s*${declarationKeywords}\\s+${escaped}\\b` +
    `|^\\s*pub(?:\\([^)]*\\))?\\s+(?:async\\s+)?(?:fn|struct|enum|trait|type|const|mod)\\s+${escaped}\\b` +
    `|^\\s*func\\s*\\([^)]*\\)\\s*${escaped}\\b` +
    `|^\\s*(?:public|private|protected|static|readonly|override|async|get|set|\\s)*${escaped}\\s*(?:<[^>]*>)?\\s*\\([^;]*\\)\\s*(?::[^{;]+)?\\{)`
  )
}

function scoreMatch(match: WorkspaceContentMatch, currentRelativePath: string | undefined): number {
  let score = 0
  if (currentRelativePath !== undefined) {
    if (match.relativePath === currentRelativePath) score += 200
    else if (dirname(match.relativePath) === dirname(currentRelativePath)) score += 100
  }
  if (/^\s*export\b/u.test(match.preview)) score += 40
  if (/\b(?:class|interface|type|enum|function|struct|trait|def|fn|func)\b/u.test(match.preview)) {
    score += 20
  }
  if (/(?:^|\/)(?:tests?|__tests__|spec)\//iu.test(match.relativePath)) score -= 30
  return score
}

function parseRipgrepMatchLine(line: string): WorkspaceContentMatch | null {
  if (line === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const event = parsed as Record<string, unknown>
  if (event.type !== 'match' || typeof event.data !== 'object' || event.data === null) return null
  const data = event.data as Record<string, unknown>
  const pathObj =
    typeof data.path === 'object' && data.path !== null
      ? (data.path as Record<string, unknown>)
      : null
  const linesObj =
    typeof data.lines === 'object' && data.lines !== null
      ? (data.lines as Record<string, unknown>)
      : null
  const submatches = Array.isArray(data.submatches) ? data.submatches : []
  const firstSub =
    typeof submatches[0] === 'object' && submatches[0] !== null
      ? (submatches[0] as Record<string, unknown>)
      : null
  const relativePath = typeof pathObj?.text === 'string' ? safeRelativePath(pathObj.text) : null
  const lineNumber = Number(data.line_number)
  const start = Number(firstSub?.start)
  if (
    relativePath === null ||
    !Number.isSafeInteger(lineNumber) ||
    lineNumber <= 0 ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    typeof linesObj?.text !== 'string'
  ) {
    return null
  }
  const preview = linesObj.text
    .replace(/[\r\n]+$/gu, '')
    .trim()
    .slice(0, MAX_PREVIEW_CHARS)
  return { relativePath, line: lineNumber, column: start + 1, preview }
}

/** 在指定项目目录内用 `ripgrep` 检索跨文件符号定义位置并按相关度排序返回。 */
export function findProjectSymbolDefinitions(
  ripgrepPath: string,
  cwd: string,
  rawSymbol: unknown,
  rawCurrentRelativePath?: unknown,
): Promise<WorkspaceContentSearchResult> {
  if (typeof rawSymbol !== 'string' || !SYMBOL_IDENTIFIER.test(rawSymbol.trim())) {
    throw new Error('待跳转的符号名称无效')
  }
  const symbol = rawSymbol.trim()
  const currentRelativePath =
    typeof rawCurrentRelativePath === 'string' && rawCurrentRelativePath.trim() !== ''
      ? rawCurrentRelativePath.trim().replaceAll('\\', '/')
      : undefined
  const pattern = buildSymbolDefinitionPattern(symbol)
  return runSymbolSearchProcess(ripgrepPath, cwd, pattern, currentRelativePath)
}

function runSymbolSearchProcess(
  ripgrepPath: string,
  cwd: string,
  pattern: string,
  currentRelativePath: string | undefined,
): Promise<WorkspaceContentSearchResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(ripgrepPath, [...SYMBOL_RG_BASE_ARGS, '-e', pattern, '.'], {
      cwd,
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    child.stdout?.setEncoding('utf8')
    const items: WorkspaceContentMatch[] = []
    let pending = ''
    let outputBytes = 0
    let hasMore = false
    let settled = false
    const consumeLine = (line: string): void => {
      if (items.length >= MAX_SYMBOL_MATCHES) return
      const match = parseRipgrepMatchLine(line)
      if (match === null) return
      items.push(match)
      if (items.length >= MAX_SYMBOL_MATCHES) {
        hasMore = true
        terminateSilently(child)
      }
    }
    const timer = setTimeout(() => {
      terminateSilently(child)
    }, SYMBOL_SEARCH_TIMEOUT_MS)
    timer.unref?.()
    child.stdout?.on('data', (chunk: string) => {
      outputBytes += Buffer.byteLength(chunk)
      if (outputBytes > MAX_SYMBOL_OUTPUT_BYTES) {
        hasMore = true
        terminateSilently(child)
        return
      }
      pending += chunk
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        consumeLine(line)
        if (hasMore) break
      }
    })
    child.once('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectPromise(new Error('符号检索工具不可用'))
    })
    child.once('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (pending !== '' && !hasMore) consumeLine(pending)
      if (hasMore || code === 0 || code === 1) {
        resolvePromise({ items: sortSymbolMatches(items, currentRelativePath), hasMore })
        return
      }
      resolvePromise({ items: [], hasMore: false })
    })
  })
}
