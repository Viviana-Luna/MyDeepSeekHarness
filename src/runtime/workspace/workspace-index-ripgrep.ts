/**
 * 工作区 Ripgrep 索引与全文检索执行器：运行在后台 Runtime 进程，供 `WorkspaceIndexService` 复用。
 * 负责相对路径安全清洗、文件名模糊打分、Ripgrep JSON 匹配解析以及有界超时/输出上限的子进程封装；
 * 每次调用的 `ChildProcess` 与定时器均由调用方及进程 `close`/`error` 回调负责清理。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { basename, isAbsolute } from 'node:path'
import { asRecord } from '../../shared/validation.ts'

const MAX_QUERY_LENGTH = 256
const MAX_PATH_LENGTH = 4_096
const MAX_STDERR_BYTES = 64 * 1024
const MAX_INDEX_OUTPUT_BYTES = 32 * 1024 * 1024
const MAX_CONTENT_OUTPUT_BYTES = 8 * 1024 * 1024
const MAX_CONTENT_PREVIEW_CHARS = 600
const INDEX_TIMEOUT_MS = 30_000
const CONTENT_SEARCH_TIMEOUT_MS = 15_000

const SHARED_RG_EXCLUDES = [
  '--hidden',
  '--no-require-git',
  '--glob',
  '!.git',
  '--glob',
  '!**/.git/**',
  '--glob',
  '!node_modules',
  '--glob',
  '!**/node_modules/**',
] as const

/** 单条文件内容检索命中记录。 */
export interface WorkspaceContentMatch {
  relativePath: string
  line: number
  column: number
  preview: string
}

/** 项目内容搜索结果集合。 */
export interface WorkspaceContentSearchResult {
  items: WorkspaceContentMatch[]
  hasMore: boolean
}

/** Ripgrep 文件列表索引执行结果。 */
export interface RipgrepFileIndexResult {
  readonly paths: string[]
  readonly partial: boolean
  readonly message?: string
}

/** Ripgrep 文件列表索引子进程参数。 */
export interface FileIndexProcessOptions {
  readonly ripgrepExecutable: string
  readonly cwd: string
  readonly maxFiles: number
  readonly onSpawn: (child: ChildProcess) => void
}

/** Ripgrep 内容搜索子进程参数。 */
export interface ContentSearchProcessOptions {
  readonly ripgrepExecutable: string
  readonly cwd: string
  readonly query: string
  readonly caseSensitive: boolean
  readonly resultLimit: number
  readonly isCancelled: () => boolean
  readonly onSpawn: (child: ChildProcess) => void
}

/** 校验并将搜索词归一化为单空格分隔的有限字符串。 */
export function validateWorkspaceQuery(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new Error('文件搜索词无效')
  const normalized = value.trim().replace(/\s+/gu, ' ')
  if (normalized.length > MAX_QUERY_LENGTH) throw new Error('文件搜索词超过 256 个字符')
  return normalized
}

/** 将 Ripgrep 输出的路径规范化为安全的项目内相对路径；不合法时返回 `null`。 */
export function sanitizeWorkspaceRelativePath(rawPath: string): string | null {
  const slashPath = rawPath.replaceAll('\\', '/')
  if (
    slashPath === '' ||
    slashPath.length > MAX_PATH_LENGTH ||
    slashPath.includes('\0') ||
    slashPath.startsWith('/') ||
    isAbsolute(slashPath) ||
    slashPath.split('/').includes('..')
  ) {
    return null
  }
  return slashPath.replace(/^\.\//u, '')
}

function scoreSequentialSubsequence(haystack: string, needle: string): number | null {
  let needleIndex = 0
  let score = 0
  let lastMatchedIndex = -2
  for (let index = 0; index < haystack.length && needleIndex < needle.length; index += 1) {
    if (haystack[index] !== needle[needleIndex]) continue
    score += index === lastMatchedIndex + 1 ? 8 : 2
    const previousChar = index === 0 ? '' : haystack[index - 1]
    if (index === 0 || previousChar === '/' || previousChar === '-' || previousChar === '_') {
      score += 5
    }
    lastMatchedIndex = index
    needleIndex += 1
  }
  if (needleIndex !== needle.length) return null
  return score - Math.max(0, haystack.length - needle.length) * 0.02
}

/** 计算候选相对路径相对于查询词的匹配分值；任意词项未命中时返回 `null`。 */
export function scoreWorkspacePath(relativePath: string, query: string): number | null {
  if (query === '') return 0
  const lowerPath = relativePath.toLocaleLowerCase()
  const lowerName = basename(relativePath).toLocaleLowerCase()
  const terms = query.toLocaleLowerCase().split(' ')
  let totalScore = 0
  for (const term of terms) {
    if (lowerName === term) {
      totalScore += 12_000
      continue
    }
    if (lowerName.startsWith(term)) {
      totalScore += 9_000 - lowerName.length
      continue
    }
    const namePos = lowerName.indexOf(term)
    if (namePos >= 0) {
      totalScore += 7_000 - namePos * 12 - lowerName.length
      continue
    }
    const pathPos = lowerPath.indexOf(term)
    if (pathPos >= 0) {
      totalScore += 4_000 - pathPos * 3 - lowerPath.length * 0.02
      continue
    }
    const fuzzy = scoreSequentialSubsequence(lowerPath, term)
    if (fuzzy === null) return null
    totalScore += 1_000 + fuzzy
  }
  return totalScore
}

/** 解析单行 Ripgrep `--json` 输出；非匹配事件或字段异常时返回 `null`。 */
export function parseRipgrepContentMatchLine(line: string): WorkspaceContentMatch | null {
  if (line === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  const event = asRecord(parsed)
  if (event === null || event.type !== 'match') return null
  const data = asRecord(event.data)
  if (data === null) return null
  const pathObj = asRecord(data.path)
  const linesObj = asRecord(data.lines)
  const submatches = Array.isArray(data.submatches) ? data.submatches : []
  const firstSubmatch = asRecord(submatches[0])

  const relativePath =
    typeof pathObj?.text === 'string' ? sanitizeWorkspaceRelativePath(pathObj.text) : null
  const lineNumber = Number(data.line_number)
  const columnStart = Number(firstSubmatch?.start)
  if (
    relativePath === null ||
    !Number.isSafeInteger(lineNumber) ||
    lineNumber <= 0 ||
    !Number.isSafeInteger(columnStart) ||
    columnStart < 0 ||
    typeof linesObj?.text !== 'string'
  ) {
    return null
  }
  const preview = linesObj.text
    .replace(/[\r\n]+$/gu, '')
    .replaceAll('\0', '\uFFFD')
    .slice(0, MAX_CONTENT_PREVIEW_CHARS)
  return { relativePath, line: lineNumber, column: columnStart + 1, preview }
}

function appendBoundedStderr(current: string, chunk: string): string {
  if (Buffer.byteLength(current) >= MAX_STDERR_BYTES) return current
  const combined = current + chunk
  if (Buffer.byteLength(combined) <= MAX_STDERR_BYTES) return combined
  return Buffer.from(combined).subarray(0, MAX_STDERR_BYTES).toString('utf8')
}

function terminateChildIfAlive(child: ChildProcess): void {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
}

function finalizeFileIndexResult(options: {
  paths: ReadonlySet<string>
  exitCode: number | null
  stderrText: string
  timedOut: boolean
  limited: boolean
  maxFiles: number
}): RipgrepFileIndexResult {
  const { paths, exitCode, stderrText, timedOut, limited, maxFiles } = options
  const sorted = [...paths].toSorted((left, right) => left.localeCompare(right))
  const diagnostic = stderrText.trim()
  if (timedOut) {
    return { paths: sorted, partial: true, message: '文件索引超过 30 秒，当前只显示已完成部分。' }
  }
  if (limited) {
    return {
      paths: sorted,
      partial: true,
      message: `文件索引达到 ${String(maxFiles)} 条上限，请补充排除规则。`,
    }
  }
  // ripgrep 在空目录或全部被忽略时以退出码 1 且无 stderr 结束，退出码 2 才是权限或读取错误。
  if ((exitCode === 0 || (exitCode === 1 && sorted.length === 0)) && diagnostic === '') {
    return { paths: sorted, partial: false }
  }
  if (sorted.length > 0) {
    if (diagnostic !== '') console.warn('项目文件索引只完成了一部分：', diagnostic)
    const message =
      diagnostic === '' ? '文件索引只完成了一部分。' : '部分项目目录无法读取，当前显示可用文件。'
    return { paths: sorted, partial: true, message }
  }
  if (diagnostic !== '') console.warn('项目文件索引没有返回可用文件：', diagnostic)
  throw new Error(
    exitCode === null ? '文件索引进程被中断' : `文件索引进程异常退出（${String(exitCode)}）`,
  )
}

interface BoundedRipgrepStreamOptions<T> {
  readonly executable: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly delimiter: string
  readonly timeoutMs: number
  readonly maxOutputBytes: number
  readonly spawnErrorLog: string
  readonly spawnErrorMessage: string
  readonly onSpawn: (child: ChildProcess) => void
  readonly onRecord: (record: string) => boolean
  readonly onClose: (result: {
    readonly exitCode: number | null
    readonly stderrText: string
    readonly timedOut: boolean
    readonly outputExceeded: boolean
  }) => T
}

function runBoundedRipgrepStream<T>(options: BoundedRipgrepStreamOptions<T>): Promise<T> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(options.executable, [...options.args], {
      cwd: options.cwd,
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    options.onSpawn(child)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')

    let pending = ''
    let stderrText = ''
    let outputBytes = 0
    let stoppedEarly = false
    let outputExceeded = false
    let timedOut = false
    let settled = false

    const timer = setTimeout(() => {
      timedOut = true
      terminateChildIfAlive(child)
    }, options.timeoutMs)
    timer.unref()

    child.stdout?.on('data', (chunk: string) => {
      outputBytes += Buffer.byteLength(chunk)
      if (outputBytes > options.maxOutputBytes) {
        outputExceeded = true
        stoppedEarly = true
        terminateChildIfAlive(child)
        return
      }
      pending += chunk
      const records = pending.split(options.delimiter)
      pending = records.pop() ?? ''
      for (const record of records) {
        if (options.onRecord(record)) {
          stoppedEarly = true
          terminateChildIfAlive(child)
          break
        }
      }
    })
    child.stderr?.on('data', (chunk: string) => {
      stderrText = appendBoundedStderr(stderrText, chunk)
    })
    child.once('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      console.warn(options.spawnErrorLog, error)
      rejectPromise(new Error(options.spawnErrorMessage))
    })
    child.once('close', exitCode => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (pending !== '' && !stoppedEarly) options.onRecord(pending)
      try {
        resolvePromise(options.onClose({ exitCode, stderrText, timedOut, outputExceeded }))
      } catch (error) {
        rejectPromise(error)
      }
    })
  })
}

/** 派生 Ripgrep 遍历项目可见文件列表，施加文件数、输出体积与超时上限。 */
export function runFileIndexProcess(
  options: FileIndexProcessOptions,
): Promise<RipgrepFileIndexResult> {
  const paths = new Set<string>()
  let reachedFileLimit = false
  return runBoundedRipgrepStream({
    executable: options.ripgrepExecutable,
    args: ['--files', '--null', ...SHARED_RG_EXCLUDES],
    cwd: options.cwd,
    delimiter: '\0',
    timeoutMs: INDEX_TIMEOUT_MS,
    maxOutputBytes: MAX_INDEX_OUTPUT_BYTES,
    spawnErrorLog: '无法启动固定项目文件索引程序：',
    spawnErrorMessage: '固定项目文件索引程序不可用',
    onSpawn: options.onSpawn,
    onRecord: raw => {
      if (paths.size >= options.maxFiles) {
        reachedFileLimit = true
        return true
      }
      const cleanPath = sanitizeWorkspaceRelativePath(raw)
      if (cleanPath !== null) paths.add(cleanPath)
      return false
    },
    onClose: ({ exitCode, stderrText, timedOut, outputExceeded }) =>
      finalizeFileIndexResult({
        paths,
        exitCode,
        stderrText,
        timedOut,
        limited: reachedFileLimit || outputExceeded,
        maxFiles: options.maxFiles,
      }),
  })
}

/** 派生 Ripgrep 执行固定字符串全文检索，支持命中上限、输出上限、超时与代次取消。 */
export function runContentSearchProcess(
  options: ContentSearchProcessOptions,
): Promise<WorkspaceContentSearchResult> {
  const items: WorkspaceContentMatch[] = []
  let reachedMatchLimit = false
  const args = [
    '--json',
    '--line-number',
    '--column',
    ...SHARED_RG_EXCLUDES,
    '--fixed-strings',
    '--max-columns',
    '1000',
    '--max-columns-preview',
    ...(options.caseSensitive ? [] : ['--ignore-case']),
    '--',
    options.query,
    '.',
  ]
  return runBoundedRipgrepStream({
    executable: options.ripgrepExecutable,
    args,
    cwd: options.cwd,
    delimiter: '\n',
    timeoutMs: CONTENT_SEARCH_TIMEOUT_MS,
    maxOutputBytes: MAX_CONTENT_OUTPUT_BYTES,
    spawnErrorLog: '无法启动固定项目内容搜索程序：',
    spawnErrorMessage: '固定项目内容搜索程序不可用',
    onSpawn: options.onSpawn,
    onRecord: line => {
      if (items.length >= options.resultLimit) return true
      const match = parseRipgrepContentMatchLine(line)
      if (match === null) return false
      items.push(match)
      if (items.length >= options.resultLimit) {
        reachedMatchLimit = true
        return true
      }
      return false
    },
    onClose: ({ exitCode, stderrText, timedOut, outputExceeded }) => {
      if (options.isCancelled()) throw new Error('项目内容搜索已取消')
      if (timedOut) throw new Error('项目内容搜索超过 15 秒，已停止搜索')
      const hasMore = reachedMatchLimit || outputExceeded
      if (hasMore || exitCode === 0 || exitCode === 1) return { items, hasMore }
      if (stderrText.trim() !== '') console.warn('项目内容搜索失败：', stderrText.trim())
      throw new Error('无法搜索项目内容，请检查项目目录权限后重试')
    },
  })
}
